/**
 * ClickUp Scheduled Doc Diff Sync & In-Place Append-Only Revisioning
 * (doc 06 §9.1, §9.5; ADR-0003 D1, D7).
 *
 * Chunks ClickUp Docs by Markdown heading, hashes each section with SHA-256
 * (`content_hash`), and upserts changed sections in place via
 * `(tenant_id, external_ref_id)` without creating duplicate active nodes or
 * severing established `memory_edges`.
 *
 * Per ADR-0003 D1 (`axiom:raw_note_immutability`), content is never mutated in
 * place: a changed section supersedes the prior active row, inserts the new
 * active revision with the same `external_ref_id`, links them via
 * `superseded_by`, and carries forward all active tags and graph edges in one
 * transaction.
 */
import { createHash } from "node:crypto";
import type { MemoryRing } from "@zgres/core";
import { type Embedder, toVectorLiteral } from "@zgres/llm";
import type { Db, TxContext, TxRunner } from "@zgres/store";
import type { ClickUpAdapter } from "./adapters/clickup.ts";
import { normalizeExplicitPriority } from "./contracts.ts";

export interface DocHeadingSection {
  sectionSlug: string;
  heading: string;
  content: string;
  contentHash: string;
  externalRefId: string;
}

export interface ClickUpDocPageInput {
  docId: string;
  pageId: string;
  docName: string;
  pageName?: string;
  listOrFolder?: string;
  markdown: string;
  dateUpdatedMs?: number;
  priority?: string | null;
  severity?: string | null;
}

export interface DocSectionSyncChange {
  external_ref_id: string;
  action: "inserted" | "updated" | "unchanged";
  note_id: string;
  prior_note_id?: string;
  content_hash: string;
}

export interface DocSyncResult {
  doc_id: string;
  page_id: string;
  inserted: number;
  updated: number;
  unchanged: number;
  sections: DocSectionSyncChange[];
}

export interface ClickUpDocPollResult {
  workspace_id: string;
  docs_checked: number;
  pages_synced: number;
  inserted: number;
  updated: number;
  unchanged: number;
  watermark_ms: number;
}

function slugifyHeading(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "section";
}

/** Computes a deterministic SHA-256 hex content hash for a normalized Doc section. */
export function computeSectionContentHash(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Chunks a Markdown ClickUp Doc page by ATX headings (`#` .. `######`) into
 * deterministic, hash-addressed sections.
 */
export function chunkMarkdownByHeading(
  docId: string,
  pageId: string,
  pageTitle: string,
  markdown: string,
): DocHeadingSection[] {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const headingRe = /^(#{1,6})\s+(.+?)\s*#*$/;

  const rawSections: { heading: string; lines: string[] }[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  for (const line of lines) {
    const match = headingRe.exec(line);
    if (match) {
      if (currentLines.join("\n").trim().length > 0) {
        rawSections.push({
          heading: currentHeading ?? pageTitle,
          lines: currentLines,
        });
      }
      currentHeading = (match[2] ?? pageTitle).trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.join("\n").trim().length > 0) {
    rawSections.push({
      heading: currentHeading ?? pageTitle,
      lines: currentLines,
    });
  }

  const slugCounts = new Map<string, number>();
  return rawSections.map((sec) => {
    const baseSlug = slugifyHeading(sec.heading);
    const seen = (slugCounts.get(baseSlug) ?? 0) + 1;
    slugCounts.set(baseSlug, seen);
    const sectionSlug = seen === 1 ? baseSlug : `${baseSlug}-${seen}`;
    const content = sec.lines.join("\n").trim();
    const contentHash = computeSectionContentHash(content);
    return {
      sectionSlug,
      heading: sec.heading,
      content,
      contentHash,
      externalRefId: `clickup:doc:${docId}:${pageId}#${sectionSlug}`,
    };
  });
}

function sanitizeTagValue(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

async function attachTags(db: Db, noteId: string, tags: readonly string[]): Promise<void> {
  for (const rawName of tags) {
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO tags (name, criticality_tier)
       VALUES ($1, 2)
       ON CONFLICT (tenant_id, name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [name],
    );
    const tagId = rows[0]?.id;
    if (!tagId) continue;
    await db.query(
      `INSERT INTO note_tags (note_id, tag_id)
       VALUES ($1::uuid, $2::uuid)
       ON CONFLICT DO NOTHING`,
      [noteId, tagId],
    );
  }
}

/**
 * Syncs a single ClickUp Doc page into `atomic_notes` (ring = `connective` / active)
 * with append-only revisioning and full edge preservation.
 */
export async function syncClickUpDocPage(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  page: ClickUpDocPageInput,
): Promise<DocSyncResult> {
  const pageTitle = page.pageName?.trim() || page.docName.trim() || "ClickUp Doc";
  const sections = chunkMarkdownByHeading(page.docId, page.pageId, pageTitle, page.markdown);

  if (sections.length === 0) {
    return {
      doc_id: page.docId,
      page_id: page.pageId,
      inserted: 0,
      updated: 0,
      unchanged: 0,
      sections: [],
    };
  }

  // 1. Inspect existing active rows for these external_ref_ids.
  const refIds = sections.map((s) => s.externalRefId);
  const existingByRef = await deps.tx(ctx, async (db) => {
    const { rows } = await db.query<{
      id: string;
      external_ref_id: string;
      content_hash: string | null;
      ring: MemoryRing;
      mention_count: number;
      touch_count: number;
      explicit_priority: number | null;
    }>(
      `SELECT id, external_ref_id, content_hash, ring, mention_count, touch_count, explicit_priority
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND external_ref_id = ANY($1::text[])`,
      [refIds],
    );
    return new Map(rows.map((r) => [r.external_ref_id, r]));
  });

  // 2. Embed only new or changed sections outside the write transaction.
  const toWrite = sections.filter((sec) => {
    const existing = existingByRef.get(sec.externalRefId);
    return !existing || existing.content_hash !== sec.contentHash;
  });

  const embeddingsByRef = new Map<string, string>();
  if (toWrite.length > 0) {
    const vectors = await deps.embedder.embed(toWrite.map((s) => s.content));
    for (let i = 0; i < toWrite.length; i++) {
      const sec = toWrite[i];
      const vec = vectors[i];
      if (sec && vec) {
        embeddingsByRef.set(sec.externalRefId, toVectorLiteral(vec));
      }
    }
  }

  const explicitPriority = normalizeExplicitPriority(
    page.priority || page.severity
      ? {
          artifact_type: "doc",
          external_id: page.docId,
          list_or_folder: page.listOrFolder ?? page.docName,
          priority: page.priority ?? null,
          severity: page.severity ?? null,
        }
      : null,
  );

  const baseTags = ["platform:clickup", "artifact:doc"];
  const folderSlug = sanitizeTagValue(page.listOrFolder ?? page.docName);
  if (folderSlug) baseTags.push(`folder:${folderSlug}`);
  const docSlug = sanitizeTagValue(page.docName);
  if (docSlug) baseTags.push(docSlug);

  // 3. Apply inserts and append-only in-place supersedes atomically.
  return deps.tx(ctx, async (db) => {
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    const changes: DocSectionSyncChange[] = [];

    for (const sec of sections) {
      const existing = existingByRef.get(sec.externalRefId);
      if (existing && existing.content_hash === sec.contentHash) {
        unchanged++;
        changes.push({
          external_ref_id: sec.externalRefId,
          action: "unchanged",
          note_id: existing.id,
          content_hash: sec.contentHash,
        });
        continue;
      }

      const embeddingLiteral = embeddingsByRef.get(sec.externalRefId) ?? null;
      const sourceUri = `clickup://doc/${page.docId}/${page.pageId}#${sec.sectionSlug}`;
      const metadata = {
        clickup_doc_id: page.docId,
        clickup_page_id: page.pageId,
        clickup_doc_name: page.docName,
        clickup_page_name: pageTitle,
        list_or_folder: page.listOrFolder ?? page.docName,
        date_updated_ms: page.dateUpdatedMs ?? null,
        embedding_model: deps.embedder.model,
      };

      if (!existing) {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO atomic_notes (
             content, summary, title, ring, embedding, source_uri,
             external_ref_id, content_hash, artifact_type, created_by_role,
             explicit_priority, metadata
           ) VALUES (
             $1, $2, $3, 'connective', $4::vector, $5,
             $6, $7, 'doc', 'admin', $8, $9::jsonb
           )
           RETURNING id`,
          [
            sec.content,
            sec.heading,
            sec.heading,
            embeddingLiteral,
            sourceUri,
            sec.externalRefId,
            sec.contentHash,
            explicitPriority,
            JSON.stringify(metadata),
          ],
        );
        const newId = rows[0]?.id;
        if (!newId) throw new Error(`Failed to insert ClickUp Doc section ${sec.externalRefId}`);
        await attachTags(db, newId, baseTags);
        inserted++;
        changes.push({
          external_ref_id: sec.externalRefId,
          action: "inserted",
          note_id: newId,
          content_hash: sec.contentHash,
        });
        continue;
      }

      // Append-only in-place update: supersede prior active row, insert new active
      // revision with same external_ref_id, link via superseded_by, and carry
      // forward all tags and active edges in the same transaction.
      const supersedeRes = await db.query(
        `UPDATE atomic_notes
            SET status = 'superseded',
                last_consolidated_at = clock_timestamp()
          WHERE id = $1::uuid
            AND status = 'active'
            AND effective_tier = 2
            AND human_verified = false`,
        [existing.id],
      );
      if ((supersedeRes.rowCount ?? 0) === 0) {
        // Prior note is Tier 0/1 or human-verified; do not silently overwrite.
        unchanged++;
        changes.push({
          external_ref_id: sec.externalRefId,
          action: "unchanged",
          note_id: existing.id,
          content_hash: existing.content_hash ?? sec.contentHash,
        });
        continue;
      }

      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO atomic_notes (
           content, summary, title, ring, embedding, source_uri,
           external_ref_id, content_hash, artifact_type, created_by_role,
           mention_count, touch_count, explicit_priority, metadata
         ) VALUES (
           $1, $2, $3, $4::memory_ring, $5::vector, $6,
           $7, $8, 'doc', 'admin', $9, $10, $11, $12::jsonb
         )
         RETURNING id`,
        [
          sec.content,
          sec.heading,
          sec.heading,
          existing.ring,
          embeddingLiteral,
          sourceUri,
          sec.externalRefId,
          sec.contentHash,
          existing.mention_count,
          existing.touch_count,
          explicitPriority ?? existing.explicit_priority,
          JSON.stringify(metadata),
        ],
      );
      const newId = rows[0]?.id;
      if (!newId)
        throw new Error(`Failed to insert revised ClickUp Doc section ${sec.externalRefId}`);

      // Link prior -> new with superseded_by edge
      await db.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1::uuid, $2::uuid, 'superseded_by', 1.0)
         ON CONFLICT DO NOTHING`,
        [existing.id, newId],
      );

      // Carry forward all tags from prior revision + base tags
      await db.query(
        `INSERT INTO note_tags (note_id, tag_id)
         SELECT $1::uuid, nt.tag_id
           FROM note_tags nt
          WHERE nt.note_id = $2::uuid
         ON CONFLICT DO NOTHING`,
        [newId, existing.id],
      );
      await attachTags(db, newId, baseTags);

      // Carry forward all outgoing edges (preserving hebbian_weight and telemetry)
      await db.query(
        `INSERT INTO memory_edges (
           source_note_id, target_note_id, relation_type, hebbian_weight,
           touch_count, cited_count, created_by, last_touched_at
         )
         SELECT $1::uuid, e.target_note_id, e.relation_type, e.hebbian_weight,
                e.touch_count, e.cited_count, e.created_by, e.last_touched_at
           FROM memory_edges e
          WHERE e.source_note_id = $2::uuid
            AND e.target_note_id <> $1::uuid
            AND e.relation_type NOT IN ('superseded_by', 'duplicate_of')
         ON CONFLICT DO NOTHING`,
        [newId, existing.id],
      );

      // Carry forward all incoming edges
      await db.query(
        `INSERT INTO memory_edges (
           source_note_id, target_note_id, relation_type, hebbian_weight,
           touch_count, cited_count, created_by, last_touched_at
         )
         SELECT e.source_note_id, $1::uuid, e.relation_type, e.hebbian_weight,
                e.touch_count, e.cited_count, e.created_by, e.last_touched_at
           FROM memory_edges e
          WHERE e.target_note_id = $2::uuid
            AND e.source_note_id <> $1::uuid
            AND e.relation_type NOT IN ('superseded_by', 'duplicate_of')
         ON CONFLICT DO NOTHING`,
        [newId, existing.id],
      );

      updated++;
      changes.push({
        external_ref_id: sec.externalRefId,
        action: "updated",
        note_id: newId,
        prior_note_id: existing.id,
        content_hash: sec.contentHash,
      });
    }

    return {
      doc_id: page.docId,
      page_id: page.pageId,
      inserted,
      updated,
      unchanged,
      sections: changes,
    };
  });
}

/**
 * Polls ClickUp Docs API for documents updated since the stored watermark,
 * syncs all changed sections in place, and advances `sme_doc_sync_state`.
 */
export async function pollClickUpDocs(
  deps: { tx: TxRunner; embedder: Embedder; adapter: ClickUpAdapter },
  ctx: TxContext,
  opts: { workspaceId: string },
): Promise<ClickUpDocPollResult> {
  const watermark = await deps.tx(ctx, async (db) => {
    const { rows } = await db.query<{ last_date_updated_ms: string }>(
      `SELECT last_date_updated_ms::text AS last_date_updated_ms
         FROM sme_doc_sync_state
        WHERE tenant_id = zg_current_tenant()
          AND platform = 'clickup'
          AND workspace_id = $1`,
      [opts.workspaceId],
    );
    return Number(rows[0]?.last_date_updated_ms ?? 0);
  });

  const docs = await deps.adapter.listUpdatedDocs(opts.workspaceId, watermark);
  let maxUpdated = watermark;
  let pagesSynced = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;

  for (const doc of docs) {
    if (doc.date_updated > maxUpdated) maxUpdated = doc.date_updated;
    const pages = await deps.adapter.getDocPages(doc.id, opts.workspaceId);
    for (const page of pages) {
      if (page.date_updated > maxUpdated) maxUpdated = page.date_updated;
      const res = await syncClickUpDocPage(deps, ctx, {
        docId: doc.id,
        pageId: page.id,
        docName: doc.name,
        pageName: page.name,
        listOrFolder: doc.parent?.name ?? doc.name,
        markdown: page.content,
        dateUpdatedMs: page.date_updated,
      });
      pagesSynced++;
      inserted += res.inserted;
      updated += res.updated;
      unchanged += res.unchanged;
    }
  }

  await deps.tx(ctx, async (db) => {
    await db.query(
      `INSERT INTO sme_doc_sync_state (platform, workspace_id, last_date_updated_ms, last_synced_at)
       VALUES ('clickup', $1, $2, clock_timestamp())
       ON CONFLICT (tenant_id, platform, workspace_id) DO UPDATE
         SET last_date_updated_ms = GREATEST(sme_doc_sync_state.last_date_updated_ms, EXCLUDED.last_date_updated_ms),
             last_synced_at = clock_timestamp()`,
      [opts.workspaceId, maxUpdated],
    );
  });

  return {
    workspace_id: opts.workspaceId,
    docs_checked: docs.length,
    pages_synced: pagesSynced,
    inserted,
    updated,
    unchanged,
    watermark_ms: maxUpdated,
  };
}
