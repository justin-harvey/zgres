/**
 * Capture-first ingest (doc 03, doc 04 §1.1, ADR-0001 D14).
 *
 * 1. Persist: one transaction inserts the raw note and its ingest_jobs row and
 *    commits before anything can fail on a model. Tags and ingest-scope rules
 *    run in savepoints after the insert, so they can flag or quarantine the
 *    note but never undo it (axiom:capture_first_no_premute).
 * 2. Enrich: embed, run the 33% likeness gate, assign the ring, add
 *    provisional topical_association edges from kNN. If embedding fails the
 *    job stays open with backoff and the worker retries it.
 */
import {
  assignRing,
  DEFAULT_CORE_LIKENESS_THRESHOLD,
  type IngestAction,
  type MemoryRing,
  provisionalEdgeWeight,
  reinforceCited,
} from "@zgres/core";
import { type Embedder, toVectorLiteral } from "@zgres/llm";
import { attempt, type Db, type TxContext, type TxRunner } from "./tx.ts";

/** Characters sent to the embedder; the stored note is never truncated. */
export const EMBED_INPUT_MAX_CHARS = 16_000;
/** An open job is leased this long while the API embeds inline, so the worker skips it. */
export const INLINE_LEASE_SECONDS = 60;

export interface IngestInput {
  content: string;
  /** Optional caller-supplied summary for low-fidelity recall (ADR-0006 D1). */
  summary?: string | undefined;
  source_uri?: string | undefined;
  initial_tags?: readonly string[] | undefined;
  tier_hint?: 0 | 1 | 2 | undefined;
  ring_hint?: MemoryRing | undefined;
}

export interface EdgeCreated {
  target_id: string;
  edge_type: "topical_association";
  initial_weight: number;
  similarity_score: number;
}

export interface IngestResult {
  status: "persisted";
  action_taken: IngestAction;
  note_id: string;
  assigned_ring: MemoryRing;
  /** null until the embedding exists. */
  max_core_likeness: number | null;
  created_at: string;
  edges_created: EdgeCreated[];
  /** Set when the likeness gate diverted the note: the core card it reinforced. */
  reinforced_note_id?: string;
  tags_linked: string[];
  /** Tags that could not be linked (e.g. an existing Tier 0/1 tag of that name). */
  tags_skipped: string[];
  governance: { quarantined: boolean; flags: string[] };
  /** "queued" when the embedding step failed and the worker will retry. */
  enrichment: "complete" | "queued";
}

export interface IngestDeps {
  tx: TxRunner;
  embedder: Embedder;
}

interface Persisted {
  noteId: string;
  createdAt: string;
  tagsLinked: string[];
  tagsSkipped: string[];
  quarantined: boolean;
  flags: string[];
}

export async function ingestNote(
  deps: IngestDeps,
  ctx: TxContext,
  input: IngestInput,
): Promise<IngestResult> {
  const p = await deps.tx(ctx, (db) => persistRaw(db, input));
  const base = {
    status: "persisted" as const,
    note_id: p.noteId,
    created_at: p.createdAt,
    tags_linked: p.tagsLinked,
    tags_skipped: p.tagsSkipped,
    governance: { quarantined: p.quarantined, flags: p.flags },
  };

  // The note is committed. From here on nothing may turn into an error for the
  // caller (a retry would duplicate the note): any failure queues the job.
  try {
    const vector = await embedOne(deps.embedder, input.content);
    const e = await deps.tx(ctx, (db) =>
      enrichInTx(db, p.noteId, input.ring_hint, vector, deps.embedder.model),
    );
    if (e === null) {
      // The worker finished the job first; report what is stored.
      const r = await deps.tx(ctx, (db) => currentState(db, p.noteId));
      return { ...base, ...r, edges_created: [], enrichment: "complete" };
    }
    return { ...base, ...e, enrichment: "complete" };
  } catch (err) {
    // If even this fails, the lease on the job expires and the worker retries.
    await deps.tx(ctx, (db) => recordEmbedFailure(db, p.noteId, err)).catch(() => {});
    const pending = assignRing(input.ring_hint, null);
    return {
      ...base,
      action_taken: pending.action,
      assigned_ring: pending.ring,
      max_core_likeness: null,
      edges_created: [],
      enrichment: "queued",
    };
  }
}

async function embedOne(embedder: Embedder, content: string): Promise<number[]> {
  const [v] = await embedder.embed([content.slice(0, EMBED_INPUT_MAX_CHARS)]);
  if (!v) throw new Error("embedder returned no vector");
  return v;
}

// ---------------------------------------------------------------------------
// Step 1: persist
// ---------------------------------------------------------------------------

async function persistRaw(db: Db, input: IngestInput): Promise<Persisted> {
  const meta: Record<string, unknown> = { ingest: { ring_hint: input.ring_hint ?? null } };
  if (input.tier_hint !== undefined)
    (meta.ingest as Record<string, unknown>).tier_hint = input.tier_hint;
  if (input.content.length > EMBED_INPUT_MAX_CHARS) {
    (meta.ingest as Record<string, unknown>).embedding_input_truncated = true;
  }
  // Raw insert first and alone: nothing before it inspects or alters content.
  const { rows } = await db.query<{ id: string; created_at: Date }>(
    `INSERT INTO atomic_notes (content, summary, source_uri, ring, metadata)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
    [
      input.content,
      input.summary?.trim() || null,
      input.source_uri ?? null,
      assignRing(input.ring_hint, null).ring,
      JSON.stringify(meta),
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("insert returned no row");
  await db.query(
    `INSERT INTO ingest_jobs (note_id, ring_hint, next_attempt_at)
     VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3))`,
    [row.id, input.ring_hint ?? null, INLINE_LEASE_SECONDS],
  );

  const tagsLinked: string[] = [];
  const tagsSkipped: string[] = [];
  let i = 0;
  const link = async (name: string) => {
    const r = await db.query(
      `INSERT INTO note_tags (note_id, tag_id, validated_by)
       SELECT $1, id, 'ingest:initial_tags' FROM tags
       WHERE tenant_id = zg_current_tenant() AND name = $2`,
      [row.id, name],
    );
    if (r.rowCount !== 1) throw new Error(`tag ${name} not found`);
  };
  for (const name of input.initial_tags ?? []) {
    // NOT EXISTS, not ON CONFLICT: tags is a guarded table (ADR-0001 D13).
    let r = await attempt(db, `zg_tag_${i++}`, async () => {
      await db.query(
        `INSERT INTO tags (name) SELECT $1
         WHERE NOT EXISTS (SELECT 1 FROM tags WHERE tenant_id = zg_current_tenant() AND name = $1)`,
        [name],
      );
      await link(name);
    });
    // A concurrent ingest created the same tag first: link to theirs.
    if (r instanceof Error && (r as { code?: string }).code === "23505") {
      r = await attempt(db, `zg_tag_${i++}`, () => link(name));
    }
    (r instanceof Error ? tagsSkipped : tagsLinked).push(name);
  }

  const gov = await runIngestRules(db, row.id, input.content);
  return {
    noteId: row.id,
    createdAt: row.created_at.toISOString(),
    tagsLinked,
    tagsSkipped,
    ...gov,
  };
}

/**
 * Ingest-scope regex_deny rules from every visible tag (the tenant's and the
 * constitution's). A veto quarantines, friction queues a friction_flag; both
 * are audited. Neither removes the row. sql_invariant / structural_check
 * ingest rules are enforced by construction (unfiltered_raw_ingest: the raw
 * insert above; enforce_core_likeness_ceiling: the gate in enrichInTx).
 */
async function runIngestRules(
  db: Db,
  noteId: string,
  content: string,
): Promise<{ quarantined: boolean; flags: string[] }> {
  const { rows: rules } = await db.query<{
    name: string;
    severity: "veto" | "friction";
    pattern: string;
    fallback: string;
  }>(
    `SELECT name, rule_expression ->> 'severity' AS severity,
            rule_expression ->> 'pattern' AS pattern,
            rule_expression ->> 'fallback_instruction' AS fallback
     FROM tags
     WHERE rule_expression ->> 'scope' = 'ingest'
       AND rule_expression ->> 'check_type' = 'regex_deny'
     ORDER BY criticality_tier, name`,
  );
  let quarantined = false;
  const flags: string[] = [];
  let i = 0;
  for (const rule of rules) {
    const hit = await attempt(db, `zg_rule_${i++}`, async () => {
      const { rows } = await db.query<{ hit: boolean }>("SELECT $1 ~ $2 AS hit", [
        content,
        rule.pattern,
      ]);
      return rows[0]?.hit === true;
    });
    if (hit instanceof Error) {
      // A broken pattern must not block capture; surface it for an operator.
      flags.push(`${rule.name}:rule_error`);
      await db.query(
        `INSERT INTO system_event_log (event_type, severity, payload)
         VALUES ('ingest_rule_error', 'error', $1)`,
        [JSON.stringify({ rule: rule.name, note_id: noteId, error: hit.message })],
      );
      continue;
    }
    if (!hit) continue;
    flags.push(rule.name);
    if (rule.severity === "veto" && !quarantined) {
      await db.query("UPDATE atomic_notes SET status = 'quarantined' WHERE id = $1", [noteId]);
      quarantined = true;
    } else if (rule.severity === "friction") {
      await db.query(
        `INSERT INTO reconsolidation_queue (event_type, note_id, payload)
         VALUES ('friction_flag', $1, $2)`,
        [noteId, JSON.stringify({ rule: rule.name, scope: "ingest" })],
      );
    }
    await db.query(
      `INSERT INTO governance_audit_log (action, target_table, target_id, new_state, reason, requires_review)
       VALUES ($1, 'atomic_notes', $2, $3, $4, true)`,
      [
        rule.severity === "veto" ? "ingest_rule:quarantine" : "ingest_rule:friction_flag",
        noteId,
        JSON.stringify({ rule: rule.name, severity: rule.severity }),
        rule.fallback,
      ],
    );
  }
  return { quarantined, flags };
}

// ---------------------------------------------------------------------------
// Step 2: enrich (also run by the worker on retry)
// ---------------------------------------------------------------------------

interface Enriched {
  action_taken: IngestAction;
  assigned_ring: MemoryRing;
  max_core_likeness: number;
  edges_created: EdgeCreated[];
  reinforced_note_id?: string;
}

async function config(db: Db): Promise<Map<string, number>> {
  const { rows } = await db.query<{ key: string; value_numeric: string | null }>(
    "SELECT key, value_numeric FROM system_config WHERE key = ANY ($1)",
    [["core_likeness_threshold", "ingest_knn_k", "ingest_edge_min_similarity"]],
  );
  return new Map(rows.map((r) => [r.key, Number(r.value_numeric)]));
}

/**
 * Returns null if the job is already complete (another runner won). Locks the
 * job row, so the API and the worker never enrich the same note twice.
 */
export async function enrichInTx(
  db: Db,
  noteId: string,
  ringHint: MemoryRing | undefined,
  vector: readonly number[],
  model: string,
): Promise<Enriched | null> {
  const { rows: jobs } = await db.query(
    "SELECT id FROM ingest_jobs WHERE note_id = $1 AND completed_at IS NULL FOR UPDATE",
    [noteId],
  );
  if (jobs.length === 0) return null;
  const { rows: notes } = await db.query<{
    content: string;
    status: string;
    effective_tier: number;
  }>("SELECT content, status, effective_tier FROM atomic_notes WHERE id = $1", [noteId]);
  const note = notes[0];
  if (!note) throw new Error(`note ${noteId} not visible`);

  const cfg = await config(db);
  const threshold = cfg.get("core_likeness_threshold") ?? DEFAULT_CORE_LIKENESS_THRESHOLD;
  const k = cfg.get("ingest_knn_k") ?? 5;
  const minSim = cfg.get("ingest_edge_min_similarity") ?? 0.48;
  const vec = toVectorLiteral(vector);
  await db.query("SET LOCAL hnsw.iterative_scan = relaxed_order");

  // Doc 02 Query D against this tenant's active core cards (ADR D14: the
  // constitution is governance, not memory, so it is not a dedupe target).
  // The HNSW top 50 pre-filter is safe: below 0.50 cosine the semantic term is
  // 0 and lexical alone cannot pass 0.30 < 0.33.
  const { rows: gateRows } = await db.query<{
    id: string;
    raw_cosine: number;
    likeness: string;
  }>(
    `WITH near AS (
       SELECT id, search_tsv, 1 - (embedding <=> $1::vector) AS raw_cosine
       FROM atomic_notes
       WHERE tenant_id = zg_current_tenant() AND status = 'active' AND ring = 'core'
         AND embedding IS NOT NULL AND id <> $3
       ORDER BY embedding <=> $1::vector
       LIMIT 50)
     SELECT id, raw_cosine,
            zg_calibrated_likeness(raw_cosine,
              zg_lexical_coverage(to_tsvector('english', $2), search_tsv)) AS likeness
     FROM near
     ORDER BY likeness DESC, raw_cosine DESC
     LIMIT 1`,
    [vec, note.content, noteId],
  );
  const top = gateRows[0];
  const maxCoreLikeness = top ? Number(top.likeness) : 0;
  const quarantined = note.status === "quarantined";
  const placed = assignRing(ringHint, { maxCoreLikeness, threshold });
  // A quarantined note keeps its provisional ring and gets no edges.
  const ring = quarantined ? assignRing(ringHint, null).ring : placed.ring;
  const action = quarantined ? "persisted_new" : placed.action;

  if (note.effective_tier === 0) {
    // ADR D13: a Tier 0 note may only have a missing embedding filled.
    await db.query("UPDATE atomic_notes SET embedding = $2::vector WHERE id = $1", [noteId, vec]);
  } else {
    await db.query(
      `UPDATE atomic_notes
       SET embedding = $2::vector, ring = $3, novelty_delta = $4,
           metadata = metadata || jsonb_build_object('embedding_model', $5::text)
       WHERE id = $1`,
      [noteId, vec, ring, (1 - maxCoreLikeness).toFixed(3), model],
    );
  }

  const edges: EdgeCreated[] = [];
  let reinforced: string | undefined;
  if (!quarantined && action === "hebbian_reinforce_existing" && top) {
    reinforced = top.id;
    const w = reinforceCited(provisionalEdgeWeight(top.raw_cosine));
    await db.query(
      `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight,
                                 touch_count, last_touched_at, created_by)
       VALUES ($1, $2, 'topical_association', $3, 1, clock_timestamp(), 'ingest:likeness_gate')
       ON CONFLICT (source_note_id, target_note_id, relation_type) DO UPDATE
       SET hebbian_weight = least(1, memory_edges.hebbian_weight + 0.05 * (1 - memory_edges.hebbian_weight)),
           touch_count = memory_edges.touch_count + 1,
           last_touched_at = clock_timestamp()`,
      [noteId, top.id, w.toFixed(4)],
    );
    await db.query(
      `UPDATE atomic_notes SET touch_count = touch_count + 1, last_touched_at = clock_timestamp()
       WHERE id = $1`,
      [top.id],
    );
    await db.query(
      `INSERT INTO reconsolidation_queue (event_type, note_id, related_note_id, payload)
       VALUES ('suspected_duplicate', $1, $2, $3)`,
      [
        noteId,
        top.id,
        JSON.stringify({
          likeness: maxCoreLikeness,
          threshold,
          raw_cosine: Number(top.raw_cosine.toFixed(4)),
          source: "ingest:likeness_gate",
        }),
      ],
    );
    edges.push({
      target_id: top.id,
      edge_type: "topical_association",
      initial_weight: Number(w.toFixed(4)),
      similarity_score: Number(top.raw_cosine.toFixed(4)),
    });
  }

  if (!quarantined) {
    const { rows: nn } = await db.query<{ id: string; sim: number }>(
      `SELECT id, 1 - (embedding <=> $1::vector) AS sim
       FROM atomic_notes
       WHERE tenant_id = zg_current_tenant() AND status = 'active'
         AND embedding IS NOT NULL AND id <> $2
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      [vec, noteId, k],
    );
    for (const n of nn) {
      if (n.sim < minSim || n.id === reinforced) continue;
      const w = provisionalEdgeWeight(n.sim);
      const { rowCount } = await db.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
         VALUES ($1, $2, 'topical_association', $3, 'ingest:knn')
         ON CONFLICT (source_note_id, target_note_id, relation_type) DO NOTHING`,
        [noteId, n.id, w.toFixed(4)],
      );
      if (rowCount) {
        edges.push({
          target_id: n.id,
          edge_type: "topical_association",
          initial_weight: w,
          similarity_score: Number(n.sim.toFixed(4)),
        });
      }
    }
  }

  await db.query(
    `UPDATE ingest_jobs SET completed_at = clock_timestamp(), attempts = attempts + 1, last_error = NULL
     WHERE note_id = $1`,
    [noteId],
  );
  return {
    action_taken: action,
    assigned_ring: ring,
    max_core_likeness: maxCoreLikeness,
    edges_created: edges,
    ...(reinforced ? { reinforced_note_id: reinforced } : {}),
  };
}

/** Exponential backoff from 30 s, capped at 1 h; after the max, the job parks. */
export async function recordEmbedFailure(db: Db, noteId: string, err: unknown): Promise<void> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  const { rows } = await db.query<{ attempts: number; parked: boolean }>(
    `WITH cfg AS (
       SELECT coalesce((SELECT value_numeric FROM system_config
                        WHERE key = 'ingest_max_embed_attempts'), 8) AS max_attempts)
     UPDATE ingest_jobs j
     SET attempts = j.attempts + 1,
         last_error = $2,
         next_attempt_at = CASE WHEN j.attempts + 1 >= cfg.max_attempts THEN 'infinity'::timestamptz
           ELSE clock_timestamp() + make_interval(secs => least(3600, 30 * power(2, j.attempts))) END
     FROM cfg
     WHERE j.note_id = $1 AND j.completed_at IS NULL
     RETURNING j.attempts, j.next_attempt_at = 'infinity'::timestamptz AS parked`,
    [noteId, message],
  );
  const r = rows[0];
  await db.query(
    `INSERT INTO system_event_log (event_type, severity, payload) VALUES ($1, $2, $3)`,
    [
      r?.parked ? "ingest_embed_parked" : "ingest_embed_failed",
      r?.parked ? "error" : "warn",
      JSON.stringify({ note_id: noteId, attempts: r?.attempts ?? null, error: message }),
    ],
  );
}

async function currentState(
  db: Db,
  noteId: string,
): Promise<Pick<IngestResult, "action_taken" | "assigned_ring" | "max_core_likeness">> {
  const { rows } = await db.query<{ ring: MemoryRing; novelty_delta: string }>(
    "SELECT ring, novelty_delta FROM atomic_notes WHERE id = $1",
    [noteId],
  );
  const r = rows[0];
  if (!r) throw new Error(`note ${noteId} not visible`);
  return {
    action_taken: "persisted_new",
    assigned_ring: r.ring,
    max_core_likeness: Number((1 - Number(r.novelty_delta)).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------

export interface RetryReport {
  tenants: number;
  enriched: number;
  failed: number;
}

/**
 * Retries due ingest jobs across tenants. Each batch is leased (next_attempt_at
 * pushed out) in a short transaction, embedded with no transaction open, then
 * enriched one note per transaction.
 */
export async function retryDueIngestJobs(
  deps: IngestDeps,
  opts: { actor?: string; role?: string; batch?: number; maxTenants?: number } = {},
): Promise<RetryReport> {
  const actor = opts.actor ?? "zg-worker";
  const batch = opts.batch ?? 4;
  const report: RetryReport = { tenants: 0, enriched: 0, failed: 0 };
  const tenants = await deps.tx({ tenant: null, actor, role: opts.role }, async (db) => {
    const { rows } = await db.query<{ t: string }>(
      "SELECT t FROM zg_tenants_with_due_ingest_jobs($1) AS t",
      [opts.maxTenants ?? 100],
    );
    return rows.map((r) => r.t);
  });
  for (const tenant of tenants) {
    report.tenants++;
    const ctx: TxContext = { tenant, actor, role: opts.role };
    const jobs = await deps.tx(ctx, async (db) => {
      const { rows } = await db.query<{
        note_id: string;
        ring_hint: MemoryRing | null;
        content: string;
      }>(
        `WITH due AS (
           SELECT id FROM ingest_jobs
           WHERE completed_at IS NULL AND next_attempt_at <= clock_timestamp()
           ORDER BY next_attempt_at
           LIMIT $1
           FOR UPDATE SKIP LOCKED)
         UPDATE ingest_jobs j
         SET next_attempt_at = clock_timestamp() + make_interval(secs => $2)
         FROM due, atomic_notes n
         WHERE j.id = due.id AND n.id = j.note_id
         RETURNING j.note_id, j.ring_hint, n.content`,
        [batch, INLINE_LEASE_SECONDS],
      );
      return rows;
    });
    if (jobs.length === 0) continue;
    let vectors: number[][];
    try {
      vectors = await deps.embedder.embed(
        jobs.map((j) => j.content.slice(0, EMBED_INPUT_MAX_CHARS)),
      );
    } catch (err) {
      for (const j of jobs) await deps.tx(ctx, (db) => recordEmbedFailure(db, j.note_id, err));
      report.failed += jobs.length;
      continue;
    }
    for (const [i, j] of jobs.entries()) {
      const v = vectors[i];
      if (!v) continue;
      const done = await deps.tx(ctx, (db) =>
        enrichInTx(db, j.note_id, j.ring_hint ?? undefined, v, deps.embedder.model),
      );
      if (done) report.enriched++;
    }
  }
  return report;
}

/**
 * Fills missing embeddings for one tenant's notes without touching anything
 * else. Used for the constitution (system tenant, admin context): ADR D13 lets
 * a Tier 0 note have a NULL embedding filled once.
 */
export async function fillMissingEmbeddings(
  deps: IngestDeps,
  ctx: TxContext,
  batch = 4,
): Promise<number> {
  let total = 0;
  for (;;) {
    const notes = await deps.tx(ctx, async (db) => {
      const { rows } = await db.query<{ id: string; content: string }>(
        `SELECT id, content FROM atomic_notes
         WHERE tenant_id = zg_current_tenant() AND embedding IS NULL
         ORDER BY created_at, id LIMIT $1`,
        [batch],
      );
      return rows;
    });
    if (notes.length === 0) return total;
    const vectors = await deps.embedder.embed(
      notes.map((n) => n.content.slice(0, EMBED_INPUT_MAX_CHARS)),
    );
    const filled = await deps.tx(ctx, async (db) => {
      let n = 0;
      for (const [i, note] of notes.entries()) {
        const v = vectors[i];
        if (!v) continue;
        const r = await db.query(
          "UPDATE atomic_notes SET embedding = $2::vector WHERE id = $1 AND embedding IS NULL",
          [note.id, toVectorLiteral(v)],
        );
        n += r.rowCount ?? 0;
      }
      return n;
    });
    if (filled === 0) throw new Error("no embeddings could be written; check role and tenant");
    total += filled;
  }
}
