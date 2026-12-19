/**
 * Post-check persistence and async reinforcement (doc 03 §3, doc 02 Query C,
 * ADR-0001 D16): gate rules for a recall, the touch event the API publishes,
 * the end-of-recall write (touch finalisation, friction flags, audit row),
 * and the worker's touch consumer.
 */
import type { GateRule, Violation } from "@zgres/core";
import { attempt, type Db, type TxContext, type TxRunner, UUID_RE } from "./tx.ts";

/**
 * Output-scope rules active for a recall. Tier 0 and Tier 1 output rules
 * always apply (secret masking cannot depend on which notes were retrieved);
 * a Tier 2 output rule applies when a retrieved note carries its tag.
 */
export async function loadGateRules(db: Db, noteIds: readonly string[]): Promise<GateRule[]> {
  const { rows } = await db.query<{ name: string; tier: number; expr: GateRule["expr"] }>(
    `SELECT t.name, t.criticality_tier AS tier, t.rule_expression AS expr
     FROM tags t
     WHERE t.rule_expression ->> 'scope' = 'output'
       AND (t.criticality_tier <= 1
            OR EXISTS (SELECT 1 FROM note_tags nt
                       WHERE nt.tag_id = t.id AND nt.note_id = ANY($1::uuid[])))
     ORDER BY t.criticality_tier, t.name`,
    [noteIds],
  );
  return rows.map((r) => ({ name: r.name, tier: r.tier as GateRule["tier"], expr: r.expr }));
}

/** doc 03 §3 reconsolidation payload, stored on a touch_reinforce row. */
export interface TouchPayload {
  state: "open" | "final";
  recall_id: string;
  retrieved_node_ids: string[];
  cited_node_ids?: string[];
  cited_edge_ids?: string[];
  uncited_edge_ids?: string[];
  /**
   * Context notes on the walk path from an anchor to a cited note, the
   * anchor included and cited notes excluded (walkPathIds). The touch worker
   * counts them as path citations (atomic_notes.path_cited_count, ADR-0001 D29).
   */
  path_node_ids?: string[];
  /** Edges that reached a context note, for an open row the worker finds abandoned. */
  edge_ids: string[];
  contradiction_detected?: boolean;
}

/** The walk fields walkPathIds reads from a recall note. */
export interface WalkPathNote {
  id: string;
  parent_id?: string | null;
  system?: boolean;
}

/**
 * Notes on the walk path to each cited note (ADR-0001 D29): follow parent_id
 * from every cited note back to its anchor and keep the context notes passed
 * on the way, the anchor included. A cited note is never on the list (its
 * citation already counts), a 0-hop cited anchor adds nothing, system notes
 * are skipped (tenant sessions cannot write them), and a cycle in parent_id
 * stops the climb. Sorted, so the payload is stable.
 */
export function walkPathIds(
  notes: readonly WalkPathNote[],
  citedIds: Iterable<string>,
  contextIds: Iterable<string>,
): string[] {
  const byId = new Map(notes.map((n) => [n.id, n]));
  const cited = new Set(citedIds);
  const ctx = new Set(contextIds);
  const onPath = new Set<string>();
  for (const id of cited) {
    if (!ctx.has(id)) continue;
    const seen = new Set([id]);
    let parent = byId.get(id)?.parent_id ?? null;
    while (parent !== null && !seen.has(parent)) {
      seen.add(parent);
      const n = byId.get(parent);
      if (n && ctx.has(parent) && !cited.has(parent) && !n.system) onPath.add(parent);
      parent = n?.parent_id ?? null;
    }
  }
  return [...onPath].sort();
}

/** Inserts the touch event once the first chunk is out; returns its queue id. */
export async function openTouch(
  tx: TxRunner,
  ctx: TxContext,
  noteId: string,
  payload: TouchPayload,
): Promise<string> {
  return tx({ ...ctx, asyncCommit: true }, async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO reconsolidation_queue (event_type, note_id, payload)
       VALUES ('touch_reinforce', $1, $2) RETURNING id`,
      [noteId, JSON.stringify(payload)],
    );
    return String(rows[0]?.id);
  });
}

export interface FrictionFlag {
  note_id: string;
  related_note_id?: string | null;
  payload: Record<string, unknown>;
}

export interface RecallAudit {
  recall_id: string;
  outcome: string;
  violations: Violation[];
  model: string;
  context_note_ids: string[];
}

export interface RecallSystemEvent {
  event_type: string;
  severity?: "debug" | "info" | "warn" | "error" | "critical";
  payload: Record<string, unknown>;
}

/**
 * One transaction at the end of a recall: finalise the touch row, queue
 * friction flags, record operational system events (e.g. cascade escalation),
 * and write the audit row when the gate found anything.
 * Returns the audit id, or null when nothing needed auditing.
 */
export async function finishRecall(
  tx: TxRunner,
  ctx: TxContext,
  w: {
    touch?: { id: string; payload: TouchPayload };
    friction: FrictionFlag[];
    events?: RecallSystemEvent[];
    audit?: RecallAudit;
  },
): Promise<string | null> {
  const events = w.events ?? [];
  // Without an audit row this is telemetry only: commit asynchronously.
  return tx(
    { ...ctx, asyncCommit: !w.audit && w.friction.length === 0 && events.length === 0 },
    async (db) => {
      if (w.touch)
        await db.query(
          "UPDATE reconsolidation_queue SET payload = $2 WHERE id = $1 AND NOT processed",
          [w.touch.id, JSON.stringify(w.touch.payload)],
        );
      for (const f of w.friction)
        await db.query(
          `INSERT INTO reconsolidation_queue (event_type, note_id, related_note_id, payload)
           VALUES ('friction_flag', $1, $2, $3)`,
          [f.note_id, f.related_note_id ?? null, JSON.stringify(f.payload)],
        );
      for (const e of events)
        await db.query(
          `INSERT INTO system_event_log (event_type, severity, payload)
           VALUES ($1, $2, $3)`,
          [e.event_type, e.severity ?? "info", JSON.stringify(e.payload)],
        );
      if (!w.audit) return null;
      const a = w.audit;
      const veto = a.violations.some((v) => v.severity === "veto");
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO governance_audit_log (action, target_table, target_id, new_state, reason, requires_review)
       VALUES ($1, 'recall', $2, $3, $4, $5) RETURNING id`,
        [
          `post_check:${a.outcome}`,
          a.recall_id,
          JSON.stringify({
            outcome: a.outcome,
            model: a.model,
            context_note_ids: a.context_note_ids,
            violations: a.violations.map(({ rule, tier, check_type, severity, action, count }) => ({
              rule,
              tier,
              check_type,
              severity,
              action,
              count,
            })),
          }),
          a.violations
            .map((v) => `${v.rule} ${v.action}${v.count > 1 ? ` x${v.count}` : ""}: ${v.details}`)
            .join("; "),
          veto,
        ],
      );
      return String(rows[0]?.id);
    },
  );
}

export interface HydrateAudit {
  hydrate_id: string;
  outcome: string;
  violations: Violation[];
  note_ids: string[];
}

/**
 * Records a hash-chained governance audit row when Tier 0 masking or blocking
 * fired during on-demand hydration (ADR-0006 D1).
 */
export async function recordHydrateAudit(
  tx: TxRunner,
  ctx: TxContext,
  audit: HydrateAudit,
): Promise<string> {
  return tx(ctx, async (db) => {
    const veto = audit.violations.some((v) => v.severity === "veto");
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO governance_audit_log (action, target_table, target_id, new_state, reason, requires_review)
       VALUES ($1, 'hydrate', $2, $3, $4, $5) RETURNING id`,
      [
        `post_check:${audit.outcome}`,
        audit.hydrate_id,
        JSON.stringify({
          outcome: audit.outcome,
          note_ids: audit.note_ids,
          violations: audit.violations.map(
            ({ rule, tier, check_type, severity, action, count }) => ({
              rule,
              tier,
              check_type,
              severity,
              action,
              count,
            }),
          ),
        }),
        audit.violations
          .map((v) => `${v.rule} ${v.action}${v.count > 1 ? ` x${v.count}` : ""}: ${v.details}`)
          .join("; "),
        veto,
      ],
    );
    return String(rows[0]?.id);
  });
}

/** Open touch rows older than this are treated as abandoned (no citation data). */
export const TOUCH_ABANDON_MINUTES = 10;

export interface TouchReport {
  tenants: number;
  applied: number;
  abandoned: number;
  failed: number;
}

/**
 * Worker consumer for touch_reinforce events: doc 02 Query C, coalesced per
 * batch (applyTouchBatch).
 * Cited edges get the boost, retrieved-but-uncited edges the nudge, every
 * retrieved note a touch. Constitution notes are skipped by RLS (they are
 * read-only to tenant sessions), as the M1 backlog note expected. An open
 * row past TOUCH_ABANDON_MINUTES is applied as touches only.
 */
export async function applyPendingTouches(
  deps: { tx: TxRunner },
  opts: { actor?: string; role?: string; batch?: number; maxTenants?: number } = {},
): Promise<TouchReport> {
  const actor = opts.actor ?? "zg-worker";
  const report: TouchReport = { tenants: 0, applied: 0, abandoned: 0, failed: 0 };
  const tenants = await deps.tx({ tenant: null, actor, role: opts.role }, async (db) => {
    const { rows } = await db.query<{ t: string }>(
      "SELECT t FROM zg_tenants_with_pending_touches($1) AS t",
      [opts.maxTenants ?? 100],
    );
    return rows.map((r) => r.t);
  });
  for (const tenant of tenants) {
    report.tenants++;
    // Weights and the processed flag commit together, so a lost async commit
    // just means the rows are applied again on the next pass.
    await deps.tx({ tenant, actor, role: opts.role, asyncCommit: true }, async (db) => {
      const { rows } = await db.query<{ id: string; payload: TouchPayload }>(
        `SELECT id, payload FROM reconsolidation_queue
         WHERE NOT processed AND event_type = 'touch_reinforce'
           AND (payload ->> 'state' = 'final'
                OR created_at < clock_timestamp() - make_interval(mins => $2))
         ORDER BY id
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [opts.batch ?? 200, TOUCH_ABANDON_MINUTES],
      );
      if (rows.length === 0) return;
      const events = rows.map((row) => ({ id: row.id, ...touchEvent(row.payload) }));
      // One set-based pass for the whole batch; if it fails, fall back to
      // one event at a time so a single bad row cannot wedge the queue.
      const batch = await attempt(db, "zg_touch_batch", () => applyTouchBatch(db, events));
      if (batch instanceof Error) {
        let i = 0;
        for (const e of events) {
          const r = await attempt(db, `zg_touch_${i++}`, () => applyTouchBatch(db, [e]));
          if (r instanceof Error) {
            report.failed++;
            await db.query(
              `INSERT INTO system_event_log (event_type, severity, payload)
               VALUES ('touch_apply_error', 'error', $1)`,
              [JSON.stringify({ queue_id: e.id, error: r.message })],
            );
          } else if (e.final) report.applied++;
          else report.abandoned++;
        }
      } else {
        for (const e of events) e.final ? report.applied++ : report.abandoned++;
      }
      await db.query(
        "UPDATE reconsolidation_queue SET processed = true WHERE id = ANY($1::bigint[])",
        [rows.map((r) => r.id)],
      );
    });
  }
  return report;
}

interface TouchEvent {
  id: string;
  final: boolean;
  cited: string[];
  uncited: string[];
  notes: string[];
  /** Context notes the answer cited, 0-hop entry hits included (node utility). */
  citedNotes: string[];
  /** Context notes on the walk path to a cited note (ADR-0001 D29). */
  pathNotes: string[];
}

/** Ids from a stored payload; anything that is not a uuid is dropped. */
function touchEvent(p: TouchPayload): Omit<TouchEvent, "id"> {
  const ids = (xs: unknown) =>
    Array.isArray(xs)
      ? xs.filter((x): x is string => typeof x === "string" && UUID_RE.test(x))
      : [];
  const final = p.state === "final";
  return {
    final,
    cited: final ? ids(p.cited_edge_ids) : [],
    uncited: final ? ids(p.uncited_edge_ids) : [],
    notes: ids(p.retrieved_node_ids),
    citedNotes: final ? ids(p.cited_node_ids) : [],
    pathNotes: final ? ids(p.path_node_ids) : [],
  };
}

/**
 * Doc 02 Query C for a batch of touch events, coalesced so each edge and note
 * gets one new row version per pass. Per edge, c cites and u ignores apply as
 * c boosts then u nudges in closed form:
 *   boost^c: w -> 1 - (1 - w) * 0.95^c        (w + 0.05(1 - w), c times)
 *   nudge^u: w -> max(0.05, w * 0.985^u)      (w - 0.015w floored, u times)
 * For a single event this is exactly Query C. An edge cited in one event and
 * ignored in another within the same pass is boosted before it is nudged.
 * Every retrieved note gets one touch per event (doc 03 §3). A retrieved
 * note the answer cited also gets one citation per event and its
 * last_cited_at stamp (node utility, ADR-0001 D21): this is the only writer
 * of either, so housekeeping cannot reset the stale-core clock. Rows are locked
 * in id order first, so concurrent workers cannot deadlock, with FOR NO KEY
 * UPDATE (what a plain UPDATE takes): FOR UPDATE would also block the
 * FOR KEY SHARE that a concurrent insert's foreign-key check takes on the
 * note, stalling the API's touch and ingest writes behind the worker.
 */
export async function applyTouchBatch(db: Db, events: readonly TouchEvent[]): Promise<void> {
  const cited = new Map<string, number>();
  const ignored = new Map<string, number>();
  const touches = new Map<string, number>();
  const noteCites = new Map<string, number>();
  const pathCites = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const e of events) {
    const c = new Set(e.cited);
    for (const id of c) bump(cited, id);
    for (const id of new Set(e.uncited)) if (!c.has(id)) bump(ignored, id);
    const retrieved = new Set(e.notes);
    for (const id of retrieved) bump(touches, id);
    const citedNotes = new Set(e.citedNotes);
    for (const id of citedNotes) if (retrieved.has(id)) bump(noteCites, id);
    for (const id of new Set(e.pathNotes))
      if (retrieved.has(id) && !citedNotes.has(id)) bump(pathCites, id);
  }
  const edgeIds = [...new Set([...cited.keys(), ...ignored.keys()])].sort();
  if (edgeIds.length) {
    await db.query(
      `WITH locked AS (
         SELECT id FROM memory_edges WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE)
       UPDATE memory_edges e
       SET hebbian_weight = greatest(0.0500,
             (1 - (1 - e.hebbian_weight) * power(0.95::numeric, t.c)) * power(0.985::numeric, t.u)),
           touch_count = e.touch_count + t.c + t.u,
           cited_count = e.cited_count + t.c,
           last_touched_at = clock_timestamp()
       FROM unnest($1::uuid[], $2::int[], $3::int[]) AS t(id, c, u), locked l
       WHERE e.id = t.id AND l.id = t.id`,
      [edgeIds, edgeIds.map((id) => cited.get(id) ?? 0), edgeIds.map((id) => ignored.get(id) ?? 0)],
    );
  }
  const noteIds = [...touches.keys()].sort();
  if (noteIds.length) {
    await db.query(
      `WITH locked AS (
         SELECT id FROM atomic_notes WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE)
       UPDATE atomic_notes n
       SET touch_count = n.touch_count + t.k, last_touched_at = clock_timestamp(),
           cited_count = n.cited_count + t.c,
           last_cited_at = CASE WHEN t.c > 0 THEN clock_timestamp() ELSE n.last_cited_at END,
           path_cited_count = n.path_cited_count + t.p,
           last_path_cited_at = CASE WHEN t.p > 0 THEN clock_timestamp() ELSE n.last_path_cited_at END
       FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[]) AS t(id, k, c, p), locked l
       WHERE n.id = t.id AND l.id = t.id`,
      [
        noteIds,
        noteIds.map((id) => touches.get(id) ?? 0),
        noteIds.map((id) => noteCites.get(id) ?? 0),
        noteIds.map((id) => pathCites.get(id) ?? 0),
      ],
    );
  }
}
