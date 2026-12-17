/**
 * CC-3 document import pipeline, unified review queue, and live ground-truth
 * floor store (ADR-0005 D4, D5; ADR-0001 D20).
 */
import { chunkDocumentByHeading, computeContentHash, parseDocumentBuffer } from "@zgres/core";
import {
  type Embedder,
  type KnowledgeExtractor,
  type SuggestedEdge,
  sanitizeProposedTag,
  toVectorLiteral,
} from "@zgres/llm";
import { EMBED_INPUT_MAX_CHARS } from "./ingest.ts";
import type { Db, TxContext, TxRunner } from "./tx.ts";

export const IMPORT_SOURCE_KINDS = ["document", "interview", "platform"] as const;
export type ImportSourceKind = (typeof IMPORT_SOURCE_KINDS)[number];

export const PROPOSAL_STATUSES = [
  "pending",
  "approved",
  "edited_and_approved",
  "merged",
  "rejected",
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const PROPOSAL_DEDUPE_STATUSES = ["new", "update_existing", "near_duplicate"] as const;
export type ProposalDedupeStatus = (typeof PROPOSAL_DEDUPE_STATUSES)[number];

export interface ImportJobRecord {
  id: string;
  tenant_id: string;
  source_kind: ImportSourceKind;
  source_name: string;
  mime_type: string;
  file_hash: string;
  byte_size: number;
  extractor_model: string;
  status: "pending" | "extracting" | "ready" | "failed";
  chunk_count: number;
  proposal_count: number;
  unchanged_count: number;
  error_message: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  /** CC-5 platform backfill fields (null / 0 for documents). */
  connection_id?: string | null;
  scope?: Record<string, unknown>;
  items_scanned?: number;
  items_captured?: number;
  items_dropped?: number;
  drop_reasons?: Record<string, number>;
  progress?: Record<string, unknown>;
}

export interface ProposedNoteRecord {
  id: string;
  tenant_id: string;
  import_job_id: string | null;
  interview_session_id: string | null;
  source_kind: ImportSourceKind;
  source_name: string;
  source_section: string | null;
  source_excerpt: string;
  external_ref_id: string | null;
  content_hash: string;
  title: string | null;
  summary: string;
  content: string;
  proposed_tags: string[];
  suggested_edges: SuggestedEdge[];
  dedupe_status: ProposalDedupeStatus;
  matched_note_id: string | null;
  matched_similarity: number | null;
  status: ProposalStatus;
  suggest_lock_as_rule: boolean;
  lock_as_rule: boolean;
  published_note_id: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface GroundTruthClusterStatus {
  cluster_key: string;
  kind: "tag" | "residual";
  label: string;
  active_notes: number;
  verified_notes: number;
  ratio: number | null;
  floor: number;
  breached: boolean;
  paused: boolean;
  waived_until: string | null;
  needed_to_clear: number;
}

export interface GroundTruthLiveStatus {
  floor: number;
  min_cluster_size: number;
  active_notes: number;
  verified_notes: number;
  overall_ratio: number;
  needed_overall: number;
  any_breached: boolean;
  any_paused: boolean;
  clusters: GroundTruthClusterStatus[];
}

export interface DocumentImportDeps {
  tx: TxRunner;
  embedder: Embedder;
  extractor: KnowledgeExtractor;
}

export interface RunDocumentImportInput {
  filename: string;
  buffer: Buffer;
  mimeType?: string;
  extraTags?: readonly string[];
  sourceKind?: ImportSourceKind;
  nearDuplicateThreshold?: number;
}

export interface RunDocumentImportResult {
  job: ImportJobRecord;
  proposals: ProposedNoteRecord[];
  skipped_unchanged: number;
}

export interface DecideProposalInput {
  proposalId: string;
  action: "approve" | "edit" | "merge" | "reject";
  title?: string;
  summary?: string;
  content?: string;
  tags?: readonly string[];
  mergeTargetNoteId?: string;
  lockAsRule?: boolean;
  reviewNote?: string;
}

export interface DecideProposalResult {
  proposal_id: string;
  status: ProposalStatus;
  published_note_id: string | null;
  superseded_note_id: string | null;
  reviewed_at: string;
}

export interface BulkDecideResult {
  succeeded: DecideProposalResult[];
  failed: Array<{ proposal_id: string; error: string }>;
  floor: GroundTruthLiveStatus;
}

const DEFAULT_NEAR_DUPLICATE_THRESHOLD = 0.85;

function mapProposedRow(row: Record<string, unknown>): ProposedNoteRecord {
  return {
    ...(row as unknown as ProposedNoteRecord),
    matched_similarity:
      row.matched_similarity !== null && row.matched_similarity !== undefined
        ? Number(row.matched_similarity)
        : null,
    suggested_edges: Array.isArray(row.suggested_edges)
      ? (row.suggested_edges as SuggestedEdge[])
      : [],
    proposed_tags: Array.isArray(row.proposed_tags) ? (row.proposed_tags as string[]) : [],
    interview_session_id:
      typeof row.interview_session_id === "string" ? row.interview_session_id : null,
    suggest_lock_as_rule: Boolean(row.suggest_lock_as_rule),
  };
}

export async function getGroundTruthLiveStatus(db: Db): Promise<GroundTruthLiveStatus> {
  const { rows } = await db.query<{ status: GroundTruthLiveStatus }>(
    `SELECT zg_ground_truth_live_status() AS status`,
  );
  const status = rows[0]?.status;
  if (!status) {
    return {
      floor: 0.15,
      min_cluster_size: 10,
      active_notes: 0,
      verified_notes: 0,
      overall_ratio: 0,
      needed_overall: 0,
      any_breached: false,
      any_paused: false,
      clusters: [],
    };
  }
  return status;
}

export async function listImportJobs(db: Db, limit = 50): Promise<ImportJobRecord[]> {
  const { rows } = await db.query<ImportJobRecord>(
    `SELECT * FROM import_jobs
      WHERE tenant_id = zg_current_tenant()
      ORDER BY created_at DESC
      LIMIT $1`,
    [Math.max(1, Math.min(200, limit))],
  );
  return rows;
}

export async function listProposedNotes(
  db: Db,
  opts: {
    status?: ProposalStatus | "all";
    importJobId?: string;
    interviewSessionId?: string;
    sourceKind?: ImportSourceKind;
    limit?: number;
  } = {},
): Promise<ProposedNoteRecord[]> {
  const clauses = ["tenant_id = zg_current_tenant()"];
  const params: unknown[] = [];

  if (opts.status && opts.status !== "all") {
    params.push(opts.status);
    clauses.push(`status = $${params.length}`);
  }
  if (opts.importJobId) {
    params.push(opts.importJobId);
    clauses.push(`import_job_id = $${params.length}::uuid`);
  }
  if (opts.interviewSessionId) {
    params.push(opts.interviewSessionId);
    clauses.push(`interview_session_id = $${params.length}::uuid`);
  }
  if (opts.sourceKind) {
    params.push(opts.sourceKind);
    clauses.push(`source_kind = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(500, opts.limit ?? 200)));

  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT * FROM proposed_notes
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows.map(mapProposedRow);
}

export async function getProposedNote(
  db: Db,
  proposalId: string,
): Promise<ProposedNoteRecord | null> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT * FROM proposed_notes
      WHERE tenant_id = zg_current_tenant() AND id = $1::uuid`,
    [proposalId],
  );
  return rows[0] ? mapProposedRow(rows[0]) : null;
}

/**
 * Full CC-3 document import pipeline:
 *   parse -> chunk by heading -> extract via strict-JSON agent (untrusted input)
 *   -> dedupe against active notes (external_ref_id + cosine kNN)
 *   -> enqueue reviewable `proposed_notes`.
 */
export async function runDocumentImport(
  deps: DocumentImportDeps,
  ctx: TxContext,
  input: RunDocumentImportInput,
): Promise<RunDocumentImportResult> {
  const parsed = parseDocumentBuffer(input.buffer, input.filename, input.mimeType);
  const chunks = chunkDocumentByHeading(parsed.filename, parsed.text);
  const sourceKind: ImportSourceKind = input.sourceKind ?? "document";

  const jobId = await deps.tx(ctx, async (db) => {
    const { rows: jobRows } = await db.query<{ id: string }>(
      `INSERT INTO import_jobs (
         source_kind, source_name, mime_type, file_hash, byte_size,
         extractor_model, status, chunk_count
       ) VALUES ($1, $2, $3, $4, $5, $6, 'extracting', $7)
       RETURNING id`,
      [
        sourceKind,
        parsed.filename,
        parsed.mimeType,
        parsed.fileHash,
        parsed.byteSize,
        deps.extractor.model,
        chunks.length,
      ],
    );
    const createdId = jobRows[0]?.id;
    if (!createdId) throw new Error("failed to create import_job");
    return createdId;
  });

  return proposeFromChunks(deps, ctx, {
    jobId,
    sourceKind,
    sourceName: parsed.filename,
    chunks: chunks.map((c) => ({
      heading: c.heading,
      sectionSlug: c.sectionSlug,
      content: c.content,
      externalRefId: c.externalRefId,
    })),
    extraTags: input.extraTags,
    nearDuplicateThreshold: input.nearDuplicateThreshold,
  });
}

export interface ProposalChunk {
  heading: string;
  sectionSlug: string;
  content: string;
  /** Stable ref; a re-run over the same source updates proposals in place. */
  externalRefId: string;
  /** Extra tags for proposals from this chunk only (e.g. platform:slack). */
  tags?: readonly string[];
}

export interface ProposeFromChunksInput {
  /** An existing `import_jobs` row in status 'extracting'. */
  jobId: string;
  sourceKind: ImportSourceKind;
  sourceName: string;
  chunks: readonly ProposalChunk[];
  extraTags?: readonly string[];
  nearDuplicateThreshold?: number;
  /** Called after each chunk is extracted (progress reporting). */
  onChunkExtracted?: (done: number, total: number) => Promise<void> | void;
}

/**
 * Shared CC-3/CC-5 core: extract every chunk with the strict-JSON agent
 * (untrusted input), dedupe against active notes, and write pending
 * `proposed_notes` for the given job, finishing it as 'ready' (or 'failed').
 */
export async function proposeFromChunks(
  deps: DocumentImportDeps,
  ctx: TxContext,
  input: ProposeFromChunksInput,
): Promise<RunDocumentImportResult> {
  const { jobId, sourceKind, chunks } = input;
  const nearDupThreshold = input.nearDuplicateThreshold ?? DEFAULT_NEAR_DUPLICATE_THRESHOLD;
  const extraSafeTags = (input.extraTags ?? [])
    .map((t) => sanitizeProposedTag(t))
    .filter((t): t is string => t !== null);
  const parsed = { filename: input.sourceName };

  const { existingByRef, existingTitles } = await deps.tx(ctx, async (db) => {
    const { rows: noteRows } = await db.query<{
      id: string;
      external_ref_id: string | null;
      content_hash: string | null;
      title: string | null;
    }>(
      `SELECT id, external_ref_id, content_hash, title
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
        ORDER BY created_at DESC
        LIMIT 500`,
    );

    const byRef = new Map<string, { id: string; content_hash: string | null }>();
    const titles: string[] = [];
    for (const r of noteRows) {
      if (r.external_ref_id) {
        byRef.set(r.external_ref_id, { id: r.id, content_hash: r.content_hash });
      }
      if (r.title) titles.push(r.title);
    }
    return { existingByRef: byRef, existingTitles: titles };
  });

  // Step 2: Run extraction outside DB transaction (untrusted input -> strict JSON)
  interface PendingCandidate {
    sectionHeading: string;
    sourceExcerpt: string;
    externalRefId: string;
    contentHash: string;
    title: string;
    summary: string;
    content: string;
    tags: string[];
    suggestedEdges: SuggestedEdge[];
    dedupeStatus: ProposalDedupeStatus;
    matchedNoteId: string | null;
    matchedSimilarity: number | null;
  }

  const candidates: PendingCandidate[] = [];
  let unchangedCount = 0;

  try {
    let chunksDone = 0;
    for (const chunk of chunks) {
      const chunkSafeTags = (chunk.tags ?? [])
        .map((t) => sanitizeProposedTag(t))
        .filter((t): t is string => t !== null);
      const extracted = await deps.extractor.extract({
        filename: parsed.filename,
        sectionHeading: chunk.heading,
        sectionSlug: chunk.sectionSlug,
        content: chunk.content,
        existingTitles,
      });

      const total = extracted.notes.length;
      for (let i = 0; i < total; i++) {
        const note = extracted.notes[i]!;
        const externalRefId = total === 1 ? chunk.externalRefId : `${chunk.externalRefId}:${i + 1}`;
        const contentHash = computeContentHash(note.content);
        const mergedTags = [...new Set([...note.tags, ...chunkSafeTags, ...extraSafeTags])];

        const existing = existingByRef.get(externalRefId);
        if (existing) {
          if (existing.content_hash === contentHash) {
            unchangedCount++;
            continue;
          }
          candidates.push({
            sectionHeading: chunk.heading,
            sourceExcerpt: chunk.content.slice(0, 2000),
            externalRefId,
            contentHash,
            title: note.title,
            summary: note.summary,
            content: note.content,
            tags: mergedTags,
            suggestedEdges: note.suggested_edges,
            dedupeStatus: "update_existing",
            matchedNoteId: existing.id,
            matchedSimilarity: 1,
          });
        } else {
          candidates.push({
            sectionHeading: chunk.heading,
            sourceExcerpt: chunk.content.slice(0, 2000),
            externalRefId,
            contentHash,
            title: note.title,
            summary: note.summary,
            content: note.content,
            tags: mergedTags,
            suggestedEdges: note.suggested_edges,
            dedupeStatus: "new",
            matchedNoteId: null,
            matchedSimilarity: null,
          });
        }
      }
      chunksDone++;
      await input.onChunkExtracted?.(chunksDone, chunks.length);
    }

    // Step 3: Embed new candidates to detect semantic near-duplicates against active notes
    const newIndices: number[] = [];
    const textsToEmbed: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      if (candidates[i]!.dedupeStatus === "new") {
        newIndices.push(i);
        textsToEmbed.push(candidates[i]!.content.slice(0, EMBED_INPUT_MAX_CHARS));
      }
    }

    let vectors: number[][] = [];
    if (textsToEmbed.length > 0) {
      vectors = await deps.embedder.embed(textsToEmbed);
    }

    // Step 4: Persist proposals and finalize import_job in one transaction
    return await deps.tx(ctx, async (db) => {
      for (let k = 0; k < newIndices.length; k++) {
        const cand = candidates[newIndices[k]!]!;
        const vec = vectors[k];
        if (!vec) continue;
        const { rows: matchRows } = await db.query<{ id: string; sim: number }>(
          `SELECT id, (1 - (embedding <=> $1::vector))::float8 AS sim
             FROM atomic_notes
            WHERE tenant_id = zg_current_tenant()
              AND status = 'active'
              AND embedding IS NOT NULL
            ORDER BY embedding <=> $1::vector
            LIMIT 1`,
          [toVectorLiteral(vec)],
        );
        const top = matchRows[0];
        if (top && top.sim >= nearDupThreshold) {
          cand.dedupeStatus = "near_duplicate";
          cand.matchedNoteId = top.id;
          cand.matchedSimilarity = Math.round(top.sim * 10000) / 10000;
        }
      }

      const insertedProposals: ProposedNoteRecord[] = [];
      for (const c of candidates) {
        // Replace any stale pending proposal with the same external_ref_id
        await db.query(
          `DELETE FROM proposed_notes
            WHERE tenant_id = zg_current_tenant()
              AND external_ref_id = $1
              AND status = 'pending'`,
          [c.externalRefId],
        );

        const { rows } = await db.query<Record<string, unknown>>(
          `INSERT INTO proposed_notes (
             import_job_id, source_kind, source_name, source_section,
             source_excerpt, external_ref_id, content_hash, title, summary,
             content, proposed_tags, suggested_edges, dedupe_status,
             matched_note_id, matched_similarity
           ) VALUES (
             $1::uuid, $2, $3, $4,
             $5, $6, $7, $8, $9,
             $10, $11::text[], $12::jsonb, $13,
             $14::uuid, $15
           )
           RETURNING *`,
          [
            jobId,
            sourceKind,
            parsed.filename,
            c.sectionHeading,
            c.sourceExcerpt,
            c.externalRefId,
            c.contentHash,
            c.title,
            c.summary,
            c.content,
            c.tags,
            JSON.stringify(c.suggestedEdges),
            c.dedupeStatus,
            c.matchedNoteId,
            c.matchedSimilarity,
          ],
        );
        if (rows[0]) insertedProposals.push(mapProposedRow(rows[0]));
      }

      const { rows: finalJobRows } = await db.query<ImportJobRecord>(
        `UPDATE import_jobs
            SET status = 'ready',
                proposal_count = $2,
                unchanged_count = $3,
                updated_at = clock_timestamp()
          WHERE id = $1::uuid
          RETURNING *`,
        [jobId, insertedProposals.length, unchangedCount],
      );

      return {
        job: finalJobRows[0]!,
        proposals: insertedProposals,
        skipped_unchanged: unchangedCount,
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await deps
      .tx(ctx, async (db) => {
        await db.query(
          `UPDATE import_jobs
              SET status = 'failed',
                  error_message = $2,
                  updated_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [jobId, msg.slice(0, 1000)],
        );
      })
      .catch(() => {});
    throw err;
  }
}

export async function decideProposal(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  input: DecideProposalInput,
): Promise<DecideProposalResult> {
  if (input.action === "reject") {
    return deps.tx(ctx, async (db) => {
      const { rows } = await db.query<DecideProposalResult>(
        `SELECT * FROM zg_review_decide_proposal(
           p_proposal_id => $1::uuid,
           p_action => 'reject',
           p_review_note => $2
         )`,
        [input.proposalId, input.reviewNote ?? null],
      );
      if (!rows[0]) throw new Error("zg_review_decide_proposal returned no row");
      return rows[0];
    });
  }

  // Read proposal content first so we can embed outside the write transaction
  const existing = await deps.tx(ctx, (db) => getProposedNote(db, input.proposalId));
  if (!existing) {
    const err = new Error(`ERR-NOT-FOUND: proposal ${input.proposalId} not found`) as Error & {
      code?: string;
    };
    err.code = "P0002";
    throw err;
  }

  const finalContent = input.content?.trim() || existing.content;
  const [vec] = await deps.embedder.embed([finalContent.slice(0, EMBED_INPUT_MAX_CHARS)]);
  if (!vec) throw new Error("embedder returned no vector for proposal");

  const safeTags = input.tags
    ? input.tags.map((t) => sanitizeProposedTag(t)).filter((t): t is string => t !== null)
    : null;

  return deps.tx(ctx, async (db) => {
    const { rows } = await db.query<DecideProposalResult>(
      `SELECT * FROM zg_review_decide_proposal(
         p_proposal_id => $1::uuid,
         p_action => $2,
         p_title => $3,
         p_summary => $4,
         p_content => $5,
         p_tags => $6::text[],
         p_embedding => $7::vector,
         p_embedding_model => $8,
         p_merge_target_note_id => $9::uuid,
         p_lock_as_rule => $10,
         p_review_note => $11
       )`,
      [
        input.proposalId,
        input.action,
        input.title ?? null,
        input.summary ?? null,
        input.content ?? null,
        safeTags,
        toVectorLiteral(vec),
        deps.embedder.model,
        input.mergeTargetNoteId ?? null,
        Boolean(input.lockAsRule),
        input.reviewNote ?? null,
      ],
    );
    if (!rows[0]) throw new Error("zg_review_decide_proposal returned no row");
    return rows[0];
  });
}

export async function bulkDecideProposals(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  input: {
    proposalIds: readonly string[];
    action: "approve" | "reject";
    lockAsRule?: boolean;
    reviewNote?: string;
  },
): Promise<BulkDecideResult> {
  const succeeded: DecideProposalResult[] = [];
  const failed: Array<{ proposal_id: string; error: string }> = [];

  for (const proposalId of input.proposalIds) {
    try {
      const res = await decideProposal(deps, ctx, {
        proposalId,
        action: input.action,
        lockAsRule: input.lockAsRule,
        reviewNote: input.reviewNote,
      });
      succeeded.push(res);
    } catch (err) {
      failed.push({
        proposal_id: proposalId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const floor = await deps.tx(ctx, (db) => getGroundTruthLiveStatus(db));
  return { succeeded, failed, floor };
}
