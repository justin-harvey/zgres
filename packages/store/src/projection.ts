/**
 * LFC-3 external context-graph projection sync (ADR-0006 D3, D5; ADR-0003 D1).
 *
 * Projects a validated `zgres.process_graph.v1` export into bounded
 * `atomic_notes` cards (artifact_type 'process_card') plus typed
 * `memory_edges`, idempotently:
 *
 *   * unchanged whole-graph hash  -> no-op (only last_synced_at moves)
 *   * unchanged card hash         -> untouched
 *   * changed card                -> append-only revision: prior row
 *     superseded, new active row with the same external_ref_id, a
 *     `superseded_by` edge, tags and active edges carried forward
 *   * node gone upstream          -> card quarantined (normal grace period;
 *     restored if the same card reappears before it is pruned)
 *   * edge gone upstream          -> projected edge deleted; edges a human or
 *     the sleep cycle made are never touched
 *
 * Untrusted input (ADR-0005 D5): only Tier 2, not human_verified cards are
 * ever superseded or retired; anything locked or verified is "held" and
 * reported for review. Upstream tags are namespaced `ext:*` and attached only
 * when the tag is Tier 2, so upstream text never self-promotes.
 */
import {
  estimateTokens,
  type GraphProjection,
  type MemoryRing,
  type ProjectedCard,
  parseProcessGraph,
  projectProcessGraph,
} from "@zgres/core";
import { type Embedder, toVectorLiteral } from "@zgres/llm";
import type { Db, TxContext, TxRunner } from "./tx.ts";

/** `memory_edges.created_by` and `note_tags.validated_by` for projection writes. */
export const PROJECTION_ACTOR = "lfc:projection";

export type ProjectionCardAction =
  | "inserted"
  | "updated"
  | "unchanged"
  | "restored"
  | "retired"
  | "held";

export interface ProjectionCardChange {
  node_id: string;
  external_ref_id: string;
  action: ProjectionCardAction;
  note_id: string | null;
  prior_note_id?: string;
  reason?: string;
}

export interface ExternalGraphSyncResult {
  source_id: string;
  system: string;
  graph_id: string;
  graph_hash: string;
  /** True when the whole-graph hash matched the last sync: nothing was diffed. */
  skipped: boolean;
  cards: number;
  inserted: number;
  updated: number;
  unchanged: number;
  restored: number;
  retired: number;
  held: number;
  edges_added: number;
  edges_removed: number;
  /** Projected edges between this graph's active cards after the sync. */
  active_edges: number;
  /** Sum of estimated tokens over all cards (what a full index read costs). */
  estimated_card_tokens: number;
  /** Every card that changed or was held (unchanged cards are omitted). */
  changes: ProjectionCardChange[];
  audit_id: string | null;
}

export interface ExternalGraphSyncOptions {
  /** Registers or updates the source's https fetch URL for scheduled re-sync. */
  fetchUrl?: string | null;
  syncIntervalMin?: number;
  /** Re-diff every card even when the whole-graph hash is unchanged. */
  force?: boolean;
}

interface ExistingRow {
  id: string;
  external_ref_id: string;
  content_hash: string | null;
  status: "active" | "quarantined" | "superseded" | "pruned";
  ring: MemoryRing;
  mention_count: number;
  touch_count: number;
  effective_tier: number;
  human_verified: boolean;
  lfc_retired: boolean;
}

interface SourceRow {
  id: string;
  last_graph_hash: string | null;
  last_status: string;
}

function nodeIdFromRef(prefix: string, ref: string): string {
  return decodeURIComponent(ref.slice(prefix.length));
}

async function loadExisting(db: Db, prefix: string): Promise<ExistingRow[]> {
  const { rows } = await db.query<ExistingRow>(
    `SELECT id, external_ref_id, content_hash, status, ring, mention_count, touch_count,
            effective_tier, human_verified,
            (metadata -> 'lfc' ->> 'retired_at') IS NOT NULL AS lfc_retired
       FROM atomic_notes
      WHERE tenant_id = zg_current_tenant()
        AND starts_with(external_ref_id, $1)
      ORDER BY created_at DESC, id DESC`,
    [prefix],
  );
  return rows;
}

async function resolveTier2Tags(db: Db, names: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(names)];
  if (unique.length === 0) return new Map();
  await db.query(
    `INSERT INTO tags (name, criticality_tier)
     SELECT n, 2 FROM unnest($1::text[]) AS n
     ON CONFLICT (tenant_id, name) DO NOTHING`,
    [unique],
  );
  // A tenant may already own a same-named tag at Tier 0/1; never attach that.
  const { rows } = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM tags
      WHERE tenant_id = zg_current_tenant() AND name = ANY($1::text[]) AND criticality_tier = 2`,
    [unique],
  );
  return new Map(rows.map((r) => [r.name, r.id]));
}

async function attachTags(
  db: Db,
  noteId: string,
  card: ProjectedCard,
  tagIds: Map<string, string>,
): Promise<void> {
  const ids = card.tags.map((t) => tagIds.get(t)).filter((x): x is string => Boolean(x));
  if (ids.length === 0) return;
  await db.query(
    `INSERT INTO note_tags (note_id, tag_id, validated_by)
     SELECT $1::uuid, t, $3 FROM unnest($2::uuid[]) AS t
     ON CONFLICT DO NOTHING`,
    [noteId, ids, PROJECTION_ACTOR],
  );
}

function cardMetadata(
  projection: GraphProjection,
  sourceId: string,
  card: ProjectedCard,
  embedder: Embedder,
): string {
  return JSON.stringify({
    lfc: {
      source_id: sourceId,
      system: projection.system,
      graph_id: projection.graphId,
      node_id: card.nodeId,
      kind: card.kind,
      procedural: card.procedural,
      lossy: card.lossy,
      order: card.order,
    },
    embedding_model: embedder.model,
  });
}

async function insertCard(
  db: Db,
  card: ProjectedCard,
  opts: {
    ring: MemoryRing;
    embedding: string | null;
    metadata: string;
    mentionCount: number;
    touchCount: number;
  },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO atomic_notes (
       content, summary, title, ring, embedding, source_uri, external_ref_id,
       content_hash, artifact_type, created_by_role, mention_count, touch_count, metadata
     ) VALUES (
       $1, $2, $3, $4::memory_ring, $5::vector, $6, $7,
       $8, 'process_card', 'external', $9, $10, $11::jsonb
     ) RETURNING id`,
    [
      card.content,
      card.summary,
      card.title,
      opts.ring,
      opts.embedding,
      card.sourceUri,
      card.externalRefId,
      card.contentHash,
      opts.mentionCount,
      opts.touchCount,
      opts.metadata,
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`failed to insert projected card ${card.externalRefId}`);
  return id;
}

/** Carries tags (except projection-owned ones) and active edges from prior to next. */
async function carryForward(db: Db, priorId: string, nextId: string): Promise<void> {
  await db.query(
    `INSERT INTO note_tags (note_id, tag_id, confidence, validated_by)
     SELECT $1::uuid, nt.tag_id, nt.confidence, nt.validated_by
       FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
      WHERE nt.note_id = $2::uuid
        AND t.name NOT LIKE 'lfc:%' AND t.name NOT LIKE 'ext:%'
     ON CONFLICT DO NOTHING`,
    [nextId, priorId],
  );
  await db.query(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight,
                               touch_count, cited_count, created_by, last_touched_at)
     SELECT $1::uuid, e.target_note_id, e.relation_type, e.hebbian_weight,
            e.touch_count, e.cited_count, e.created_by, e.last_touched_at
       FROM memory_edges e JOIN atomic_notes n ON n.id = e.target_note_id
      WHERE e.source_note_id = $2::uuid AND e.target_note_id <> $1::uuid
        AND n.status = 'active'
        AND e.relation_type NOT IN ('superseded_by', 'duplicate_of')
     ON CONFLICT DO NOTHING`,
    [nextId, priorId],
  );
  await db.query(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight,
                               touch_count, cited_count, created_by, last_touched_at)
     SELECT e.source_note_id, $1::uuid, e.relation_type, e.hebbian_weight,
            e.touch_count, e.cited_count, e.created_by, e.last_touched_at
       FROM memory_edges e JOIN atomic_notes n ON n.id = e.source_note_id
      WHERE e.target_note_id = $2::uuid AND e.source_note_id <> $1::uuid
        AND n.status = 'active'
        AND e.relation_type NOT IN ('superseded_by', 'duplicate_of')
     ON CONFLICT DO NOTHING`,
    [nextId, priorId],
  );
  await db.query(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
     VALUES ($1::uuid, $2::uuid, 'superseded_by', 1.0, $3)
     ON CONFLICT DO NOTHING`,
    [priorId, nextId, PROJECTION_ACTOR],
  );
}

function emptyResult(
  sourceId: string,
  projection: GraphProjection,
  skipped: boolean,
): ExternalGraphSyncResult {
  return {
    source_id: sourceId,
    system: projection.system,
    graph_id: projection.graphId,
    graph_hash: projection.graphHash,
    skipped,
    cards: projection.cards.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    restored: 0,
    retired: 0,
    held: 0,
    edges_added: 0,
    edges_removed: 0,
    active_edges: 0,
    estimated_card_tokens: projection.cards.reduce((s, c) => s + estimateTokens(c.content), 0),
    changes: [],
    audit_id: null,
  };
}

/**
 * Validates, projects and syncs one external graph export for ctx.tenant.
 * Throws ProjectionValidationError on bad input (nothing is written).
 */
export async function syncExternalGraph(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  input: unknown,
  opts: ExternalGraphSyncOptions = {},
): Promise<ExternalGraphSyncResult> {
  const projection = projectProcessGraph(parseProcessGraph(input));
  if (opts.fetchUrl !== undefined && opts.fetchUrl !== null && !/^https:\/\//.test(opts.fetchUrl)) {
    throw new TypeError("fetch_url must be an https:// URL");
  }

  // 1. Read state outside the write transaction.
  const { source, existing } = await deps.tx(ctx, async (db) => {
    const { rows } = await db.query<SourceRow>(
      `SELECT id, last_graph_hash, last_status FROM external_graph_sources
        WHERE tenant_id = zg_current_tenant() AND system = $1 AND graph_id = $2`,
      [projection.system, projection.graphId],
    );
    return { source: rows[0] ?? null, existing: await loadExisting(db, projection.refPrefix) };
  });

  if (
    source &&
    !opts.force &&
    source.last_status === "ok" &&
    source.last_graph_hash === projection.graphHash
  ) {
    await deps.tx(ctx, (db) =>
      db.query(
        `UPDATE external_graph_sources
            SET last_synced_at = clock_timestamp(), updated_at = clock_timestamp(),
                fetch_url = coalesce($2, fetch_url),
                sync_interval_min = coalesce($3, sync_interval_min)
          WHERE id = $1::uuid`,
        [source.id, opts.fetchUrl ?? null, opts.syncIntervalMin ?? null],
      ),
    );
    return emptyResult(source.id, projection, true);
  }

  const activeByRef = new Map<string, ExistingRow>();
  const latestInactiveByRef = new Map<string, ExistingRow>();
  for (const r of existing) {
    if (r.status === "active") activeByRef.set(r.external_ref_id, r);
    else if (!latestInactiveByRef.has(r.external_ref_id))
      latestInactiveByRef.set(r.external_ref_id, r);
  }

  // 2. Embed only cards that may be written, outside the write transaction.
  const toEmbed = projection.cards.filter((c) => {
    const a = activeByRef.get(c.externalRefId);
    if (a) return a.content_hash !== c.contentHash;
    const prior = latestInactiveByRef.get(c.externalRefId);
    return !(prior && prior.content_hash === c.contentHash);
  });
  const embeddings = new Map<string, string>();
  if (toEmbed.length > 0) {
    const vectors = await deps.embedder.embed(toEmbed.map((c) => c.content));
    toEmbed.forEach((c, i) => {
      const v = vectors[i];
      if (v) embeddings.set(c.externalRefId, toVectorLiteral(v));
    });
  }

  // 3. Apply everything in one transaction.
  return deps.tx(ctx, async (db) => {
    const { rows: srcRows } = await db.query<{ id: string }>(
      `INSERT INTO external_graph_sources (system, graph_id, title, fetch_url, sync_interval_min)
       VALUES ($1, $2, $3, $4, coalesce($5, 60))
       ON CONFLICT (tenant_id, system, graph_id) DO UPDATE
          SET title = EXCLUDED.title,
              fetch_url = coalesce($4, external_graph_sources.fetch_url),
              sync_interval_min = coalesce($5, external_graph_sources.sync_interval_min),
              updated_at = clock_timestamp()
       RETURNING id`,
      [
        projection.system,
        projection.graphId,
        projection.title,
        opts.fetchUrl ?? null,
        opts.syncIntervalMin ?? null,
      ],
    );
    const sourceId = srcRows[0]?.id;
    if (!sourceId) throw new Error("failed to upsert external_graph_sources");
    const out = emptyResult(sourceId, projection, false);
    const tagIds = await resolveTier2Tags(
      db,
      projection.cards.flatMap((c) => c.tags),
    );
    const activeIdByNode = new Map<string, string>();
    const wanted = new Set(projection.cards.map((c) => c.externalRefId));
    const retiredIds: string[] = [];

    for (const card of projection.cards) {
      const active = activeByRef.get(card.externalRefId);
      const embedding = embeddings.get(card.externalRefId) ?? null;
      const metadata = cardMetadata(projection, sourceId, card, deps.embedder);

      if (active && active.content_hash === card.contentHash) {
        out.unchanged++;
        activeIdByNode.set(card.nodeId, active.id);
        continue;
      }

      if (active) {
        const sup = await db.query(
          `UPDATE atomic_notes
              SET status = 'superseded', last_consolidated_at = clock_timestamp()
            WHERE id = $1::uuid AND status = 'active'
              AND effective_tier = 2 AND human_verified = false`,
          [active.id],
        );
        if ((sup.rowCount ?? 0) === 0) {
          out.held++;
          activeIdByNode.set(card.nodeId, active.id);
          out.changes.push({
            node_id: card.nodeId,
            external_ref_id: card.externalRefId,
            action: "held",
            note_id: active.id,
            reason: "card is locked or human-verified; upstream change needs review",
          });
          continue;
        }
        const nextId = await insertCard(db, card, {
          ring: active.ring,
          embedding,
          metadata,
          mentionCount: active.mention_count,
          touchCount: active.touch_count,
        });
        await attachTags(db, nextId, card, tagIds);
        await carryForward(db, active.id, nextId);
        out.updated++;
        activeIdByNode.set(card.nodeId, nextId);
        out.changes.push({
          node_id: card.nodeId,
          external_ref_id: card.externalRefId,
          action: "updated",
          note_id: nextId,
          prior_note_id: active.id,
        });
        continue;
      }

      const prior = latestInactiveByRef.get(card.externalRefId);
      if (prior && prior.content_hash === card.contentHash) {
        if (prior.lfc_retired && prior.status === "quarantined") {
          // Reappeared upstream before its grace period ran out: release it.
          await db.query(
            `UPDATE atomic_notes
                SET status = 'active', metadata = jsonb_set(metadata, '{lfc}',
                      (coalesce(metadata -> 'lfc', '{}'::jsonb) - 'retired_at'))
              WHERE id = $1::uuid AND status = 'quarantined'`,
            [prior.id],
          );
          out.restored++;
          activeIdByNode.set(card.nodeId, prior.id);
          out.changes.push({
            node_id: card.nodeId,
            external_ref_id: card.externalRefId,
            action: "restored",
            note_id: prior.id,
          });
        } else {
          // A person (conflict card, review) or the sleep cycle removed this
          // exact card. Do not resurrect it until upstream changes it.
          out.held++;
          out.changes.push({
            node_id: card.nodeId,
            external_ref_id: card.externalRefId,
            action: "held",
            note_id: prior.id,
            reason: `card was ${prior.status} locally; re-sync skips it until upstream changes`,
          });
        }
        continue;
      }

      const newId = await insertCard(db, card, {
        ring: "connective",
        embedding,
        metadata,
        mentionCount: 0,
        touchCount: 0,
      });
      await attachTags(db, newId, card, tagIds);
      out.inserted++;
      activeIdByNode.set(card.nodeId, newId);
      out.changes.push({
        node_id: card.nodeId,
        external_ref_id: card.externalRefId,
        action: "inserted",
        note_id: newId,
      });
    }

    // Retire cards whose node left the upstream graph.
    for (const [ref, row] of activeByRef) {
      if (wanted.has(ref)) continue;
      const nodeId = nodeIdFromRef(projection.refPrefix, ref);
      const r = await db.query(
        `UPDATE atomic_notes
            SET status = 'quarantined',
                metadata = jsonb_set(metadata, '{lfc}',
                  coalesce(metadata -> 'lfc', '{}'::jsonb)
                    || jsonb_build_object('retired_at', clock_timestamp()))
          WHERE id = $1::uuid AND status = 'active'
            AND effective_tier = 2 AND human_verified = false`,
        [row.id],
      );
      if ((r.rowCount ?? 0) > 0) {
        out.retired++;
        retiredIds.push(row.id);
        out.changes.push({
          node_id: nodeId,
          external_ref_id: ref,
          action: "retired",
          note_id: row.id,
        });
      } else {
        out.held++;
        out.changes.push({
          node_id: nodeId,
          external_ref_id: ref,
          action: "held",
          note_id: row.id,
          reason: "removed upstream but locked or human-verified; left active for review",
        });
      }
    }

    // Edge diff over this graph's active cards (and the ones retired just
    // now, so their edges go with them). Only projection-made edges are ever
    // removed; a restored card gets its edges back on the same pass.
    const activeIds = [...new Set(activeIdByNode.values())];
    const desired = new Map<string, { s: string; t: string; rel: string }>();
    for (const e of projection.edges) {
      const s = activeIdByNode.get(e.sourceNodeId);
      const t = activeIdByNode.get(e.targetNodeId);
      if (!s || !t || s === t) continue;
      desired.set(`${s}|${t}|${e.relation}`, { s, t, rel: e.relation });
    }
    const { rows: have } = await db.query<{
      id: string;
      source_note_id: string;
      target_note_id: string;
      relation_type: string;
    }>(
      `SELECT id, source_note_id, target_note_id, relation_type FROM memory_edges
        WHERE created_by = $2 AND relation_type <> 'superseded_by'
          AND source_note_id = ANY($1::uuid[]) AND target_note_id = ANY($1::uuid[])`,
      [[...activeIds, ...retiredIds], PROJECTION_ACTOR],
    );
    const stale = have
      .filter((e) => !desired.has(`${e.source_note_id}|${e.target_note_id}|${e.relation_type}`))
      .map((e) => e.id);
    if (stale.length > 0) {
      const del = await db.query(`DELETE FROM memory_edges WHERE id = ANY($1::uuid[])`, [stale]);
      out.edges_removed = del.rowCount ?? 0;
    }
    const haveKeys = new Set(
      have.map((e) => `${e.source_note_id}|${e.target_note_id}|${e.relation_type}`),
    );
    const missing = [...desired.entries()].filter(([k]) => !haveKeys.has(k)).map(([, v]) => v);
    if (missing.length > 0) {
      const ins = await db.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
         SELECT s, t, r, 0.5, $4
           FROM unnest($1::uuid[], $2::uuid[], $3::text[]) AS x(s, t, r)
         ON CONFLICT DO NOTHING`,
        [
          missing.map((m) => m.s),
          missing.map((m) => m.t),
          missing.map((m) => m.rel),
          PROJECTION_ACTOR,
        ],
      );
      out.edges_added = ins.rowCount ?? 0;
    }
    const { rows: cnt } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM memory_edges
        WHERE created_by = $2 AND relation_type <> 'superseded_by'
          AND source_note_id = ANY($1::uuid[]) AND target_note_id = ANY($1::uuid[])`,
      [activeIds, PROJECTION_ACTOR],
    );
    out.active_edges = cnt[0]?.n ?? 0;

    const changed =
      out.inserted + out.updated + out.restored + out.retired + out.edges_added + out.edges_removed;
    const summary = {
      graph_hash: out.graph_hash,
      cards: out.cards,
      inserted: out.inserted,
      updated: out.updated,
      unchanged: out.unchanged,
      restored: out.restored,
      retired: out.retired,
      held: out.held,
      edges_added: out.edges_added,
      edges_removed: out.edges_removed,
      active_edges: out.active_edges,
    };
    if (changed > 0 || out.held > 0) {
      const { rows: audit } = await db.query<{ id: string }>(
        `INSERT INTO governance_audit_log (action, target_table, target_id, new_state, reason, requires_review)
         VALUES ('lfc:projection_sync', 'external_graph_sources', $1::uuid, $2::jsonb, $3, $4)
         RETURNING id`,
        [
          sourceId,
          JSON.stringify({
            ...summary,
            system: out.system,
            graph_id: out.graph_id,
            changes: out.changes
              .slice(0, 50)
              .map(({ node_id, action, note_id, prior_note_id }) => ({
                node_id,
                action,
                note_id,
                prior_note_id: prior_note_id ?? null,
              })),
          }),
          `projected ${out.system}/${out.graph_id}: +${out.inserted} ~${out.updated} -${out.retired} held ${out.held}`,
          out.held > 0,
        ],
      );
      out.audit_id = audit[0]?.id ? String(audit[0].id) : null;
    }

    await db.query(
      `UPDATE external_graph_sources
          SET last_graph_hash = $2, last_synced_at = clock_timestamp(), last_status = 'ok',
              last_error = NULL, last_result = $3::jsonb, node_count = $4,
              updated_at = clock_timestamp()
        WHERE id = $1::uuid`,
      [sourceId, out.graph_hash, JSON.stringify(summary), out.cards],
    );
    return out;
  });
}

export interface ExternalGraphSource {
  id: string;
  system: string;
  graph_id: string;
  title: string | null;
  fetch_url: string | null;
  enabled: boolean;
  sync_interval_min: number;
  node_count: number;
  last_synced_at: string | null;
  last_status: "never" | "ok" | "error";
  last_error: string | null;
  last_result: Record<string, unknown> | null;
  created_by: string;
  created_at: string;
  /** LFC-4 federation config (migration 0031); null/undefined on databases before it. */
  federation_url?: string | null;
  federation_tool?: string;
  federation_secret_name?: string | null;
  federation_timeout_ms?: number;
  federation_enabled?: boolean;
  federation_egress_consent?: boolean;
}

export async function listExternalGraphSources(db: Db): Promise<ExternalGraphSource[]> {
  const { rows } = await db.query<ExternalGraphSource>(
    `SELECT id, system, graph_id, title, fetch_url, enabled, sync_interval_min, node_count,
            last_synced_at, last_status, last_error, last_result, created_by, created_at,
            federation_url, federation_tool, federation_secret_name, federation_timeout_ms,
            federation_enabled, federation_egress_consent
       FROM external_graph_sources
      WHERE tenant_id = zg_current_tenant()
      ORDER BY system, graph_id`,
  );
  return rows;
}

/** Error raised when a scheduled fetch is refused or fails. */
export class ProjectionFetchError extends Error {
  override name = "ProjectionFetchError";
}

export const PROJECTION_MAX_FETCH_BYTES = 5 * 1024 * 1024;

/**
 * Fetches a graph export for the worker. https only, host must be on the
 * allow-list (ZG_PROJECTION_ALLOWED_HOSTS; empty = scheduled fetch disabled),
 * no redirects, bounded size and time.
 */
export async function fetchExternalGraph(
  url: string,
  opts: {
    allowedHosts: readonly string[];
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    maxBytes?: number;
    headers?: Record<string, string>;
  },
): Promise<unknown> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ProjectionFetchError("fetch_url is not a valid URL");
  }
  if (u.protocol !== "https:") throw new ProjectionFetchError("fetch_url must use https");
  if (u.username || u.password)
    throw new ProjectionFetchError("fetch_url must not carry credentials");
  const host = u.hostname.toLowerCase();
  if (!opts.allowedHosts.map((h) => h.toLowerCase()).includes(host)) {
    throw new ProjectionFetchError(`host ${host} is not on ZG_PROJECTION_ALLOWED_HOSTS`);
  }
  const maxBytes = opts.maxBytes ?? PROJECTION_MAX_FETCH_BYTES;
  const res = await (opts.fetchImpl ?? fetch)(u, {
    redirect: "error",
    headers: { accept: "application/json", ...(opts.headers ?? {}) },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  });
  if (!res.ok) throw new ProjectionFetchError(`upstream answered ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new ProjectionFetchError(`export exceeds ${maxBytes} bytes`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new ProjectionFetchError(`export exceeds ${maxBytes} bytes`);
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new ProjectionFetchError("export is not valid JSON");
  }
}

export interface ProjectionPassResult {
  synced: number;
  skipped: number;
  failed: number;
  results: Array<
    { tenant: string; source_id: string; ok: boolean; error?: string } & Partial<
      Pick<ExternalGraphSyncResult, "inserted" | "updated" | "retired" | "held" | "skipped">
    >
  >;
}

/** Worker job: re-syncs every due source that has a fetch_url. */
export async function runDueProjectionSyncs(
  deps: { tx: TxRunner; embedder: Embedder },
  opts: {
    allowedHosts: readonly string[];
    role?: string;
    limit?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<ProjectionPassResult> {
  const out: ProjectionPassResult = { synced: 0, skipped: 0, failed: 0, results: [] };
  if (opts.allowedHosts.length === 0) return out;
  const due = await deps.tx(
    { tenant: null, actor: "worker:projection", role: opts.role },
    async (db) =>
      (
        await db.query<{ tenant_id: string; source_id: string }>(
          "SELECT tenant_id, source_id FROM zg_projection_due_sources($1)",
          [opts.limit ?? 20],
        )
      ).rows,
  );
  for (const d of due) {
    const ctx: TxContext = { tenant: d.tenant_id, actor: "worker:projection", role: opts.role };
    try {
      const src = await deps.tx(ctx, async (db) => {
        const { rows } = await db.query<{
          fetch_url: string | null;
          system: string;
          graph_id: string;
        }>("SELECT fetch_url, system, graph_id FROM external_graph_sources WHERE id = $1::uuid", [
          d.source_id,
        ]);
        return rows[0] ?? null;
      });
      if (!src?.fetch_url) continue;
      const graph = parseProcessGraph(await fetchExternalGraph(src.fetch_url, opts));
      if (graph.source.system !== src.system || graph.source.graph_id !== src.graph_id) {
        throw new ProjectionFetchError(
          `export at fetch_url is for ${graph.source.system}/${graph.source.graph_id}, not ${src.system}/${src.graph_id}`,
        );
      }
      const r = await syncExternalGraph(deps, ctx, graph);
      if (r.skipped) out.skipped++;
      else out.synced++;
      out.results.push({
        tenant: d.tenant_id,
        source_id: d.source_id,
        ok: true,
        inserted: r.inserted,
        updated: r.updated,
        retired: r.retired,
        held: r.held,
        skipped: r.skipped,
      });
    } catch (err) {
      out.failed++;
      const message = (err as Error).message.slice(0, 1000);
      out.results.push({ tenant: d.tenant_id, source_id: d.source_id, ok: false, error: message });
      await deps
        .tx(ctx, (db) =>
          db.query(
            `UPDATE external_graph_sources
                SET last_status = 'error', last_error = $2, last_synced_at = clock_timestamp(),
                    updated_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [d.source_id, message],
          ),
        )
        .catch(() => {});
    }
  }
  return out;
}
