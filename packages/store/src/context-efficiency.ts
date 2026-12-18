/**
 * LFC-5 context-efficiency telemetry (ADR-0006 LFC-5, migration 0032).
 *
 * `recordContextEfficiency` writes one token-count row per recall, hydrate or
 * external hydrate (no text). `contextEfficiencySummary` aggregates a window
 * for GET /v1/metrics/context-efficiency, plus the live ring token shares and
 * the ring history the sleep cycle already keeps in sleep_runs.stats.rings.
 */
import type { Db, TxContext, TxRunner } from "./tx.ts";

export const CONTEXT_EFFICIENCY_MAX_DAYS = 90;

export type ContextEfficiencyKind = "recall" | "hydrate" | "hydrate_external";

export interface ContextEfficiencyEvent {
  kind: ContextEfficiencyKind;
  fidelity?: "index" | "summary" | "full" | null;
  finish_reason?: string | null;
  hydration_hint?: "sufficient_at_index" | "hydrate_local_notes" | "hydrate_external_source" | null;
  delivered_tokens: number;
  full_tokens: number;
  notes?: number;
  upstream_calls?: number;
}

const int = (n: number | undefined) =>
  Math.max(0, Math.round(Number.isFinite(n) ? (n as number) : 0));

/**
 * Best-effort insert in its own short transaction with async commit (telemetry
 * a crash may lose, like touch events). Callers skip it in read-only mode.
 */
export async function recordContextEfficiency(
  tx: TxRunner,
  ctx: TxContext,
  ev: ContextEfficiencyEvent,
): Promise<void> {
  await tx({ ...ctx, asyncCommit: true }, (db) =>
    db.query(
      `INSERT INTO context_efficiency_events
         (kind, fidelity, finish_reason, hydration_hint, delivered_tokens, full_tokens, notes, upstream_calls)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        ev.kind,
        ev.fidelity ?? null,
        ev.finish_reason ? ev.finish_reason.slice(0, 64) : null,
        ev.hydration_hint ?? null,
        int(ev.delivered_tokens),
        Math.max(int(ev.full_tokens), int(ev.delivered_tokens)),
        int(ev.notes),
        int(ev.upstream_calls),
      ],
    ),
  );
}

export interface TokenStats {
  count: number;
  p50: number | null;
  p95: number | null;
  mean: number | null;
  total: number;
}

export interface RingTokens {
  notes: number;
  tokens: number;
}

export interface ContextEfficiencySummary {
  days: number;
  since: string;
  until: string;
  recalls: {
    total: number;
    by_fidelity: { index: number; summary: number; full: number };
    awaiting_clarification: number;
    no_context: number;
    /** Delivered tokens per recall (what the caller's model reads). */
    input_tokens: TokenStats;
    /** Full-content context for the same notes (the local "before"). */
    full_tokens: TokenStats;
  };
  hydrate: { calls: number; input_tokens: TokenStats };
  hydrate_external: { calls: number; upstream_calls: number; input_tokens: TokenStats };
  /**
   * Index recalls whose hint asked for more than the index, and how often a
   * hydrate / external hydrate followed (rates over index recalls; null when
   * there were none).
   */
  hydration: {
    index_recalls: number;
    sufficient_at_index: number;
    hint_hydrate_local: number;
    hint_hydrate_external: number;
    hint_rate: number | null;
    hydrate_followup_rate: number | null;
    external_followup_rate: number | null;
  };
  /**
   * 1 - (every token delivered, recalls + hydrates) / (full-content tokens of
   * the recalls). Against the local full context only: the raw upstream graph
   * is not known here, `bench/token-savings.ts` measures against that.
   */
  token_reduction_vs_full: number | null;
  tokens_saved_vs_full: number;
  rings: {
    active: RingTokens;
    core: RingTokens;
    connective: RingTokens;
    exterior: RingTokens;
    /** core tokens / active tokens (estimateTokens = ceil(chars / 4)). */
    core_token_share: number | null;
    /** active tokens / core tokens: how much the core ring compresses the graph. */
    core_compression_ratio: number | null;
    history: {
      run_id: string;
      finished_at: string;
      active: number | null;
      core: number | null;
      core_pct: number | null;
    }[];
  };
}

function tokenStats(row: Record<string, unknown>, prefix: string): TokenStats {
  const n = (k: string) => {
    const v = row[`${prefix}_${k}`];
    return v === null || v === undefined ? null : Number(v);
  };
  return {
    count: Number(n("count") ?? 0),
    p50: n("p50"),
    p95: n("p95"),
    mean: n("mean") === null ? null : Math.round((n("mean") as number) * 10) / 10,
    total: Number(n("total") ?? 0),
  };
}

const rate = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10_000) / 10_000 : null);

export async function contextEfficiencySummary(
  db: Db,
  opts: { days?: number } = {},
): Promise<ContextEfficiencySummary> {
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 7), 1), CONTEXT_EFFICIENCY_MAX_DAYS);
  const stat = (prefix: string, col: string, where: string) => `
    count(*) FILTER (WHERE ${where}) AS ${prefix}_count,
    percentile_disc(0.5) WITHIN GROUP (ORDER BY ${col}) FILTER (WHERE ${where}) AS ${prefix}_p50,
    percentile_disc(0.95) WITHIN GROUP (ORDER BY ${col}) FILTER (WHERE ${where}) AS ${prefix}_p95,
    avg(${col}) FILTER (WHERE ${where}) AS ${prefix}_mean,
    coalesce(sum(${col}) FILTER (WHERE ${where}), 0) AS ${prefix}_total`;
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT now() - make_interval(days => $1) AS since, now() AS until,
       ${stat("r", "delivered_tokens", "kind = 'recall'")},
       ${stat("rf", "full_tokens", "kind = 'recall'")},
       ${stat("h", "delivered_tokens", "kind = 'hydrate'")},
       ${stat("x", "delivered_tokens", "kind = 'hydrate_external'")},
       count(*) FILTER (WHERE kind = 'recall' AND fidelity = 'index') AS idx,
       count(*) FILTER (WHERE kind = 'recall' AND fidelity = 'summary') AS summ,
       count(*) FILTER (WHERE kind = 'recall' AND fidelity = 'full') AS full_n,
       count(*) FILTER (WHERE kind = 'recall' AND finish_reason = 'awaiting_clarification') AS paused,
       count(*) FILTER (WHERE kind = 'recall' AND finish_reason = 'no_context') AS no_ctx,
       count(*) FILTER (WHERE kind = 'recall' AND fidelity = 'index'
                          AND hydration_hint = 'sufficient_at_index') AS hint_ok,
       count(*) FILTER (WHERE kind = 'recall' AND fidelity = 'index'
                          AND hydration_hint = 'hydrate_local_notes') AS hint_local,
       count(*) FILTER (WHERE kind = 'recall' AND fidelity = 'index'
                          AND hydration_hint = 'hydrate_external_source') AS hint_ext,
       coalesce(sum(upstream_calls), 0) AS upstream,
       coalesce(sum(full_tokens - delivered_tokens) FILTER (WHERE kind = 'recall'), 0) AS saved
     FROM context_efficiency_events
     WHERE tenant_id = zg_current_tenant() AND created_at >= now() - make_interval(days => $1)`,
    [days],
  );
  const r = rows[0] ?? {};
  const num = (k: string) => Number(r[k] ?? 0);

  const ring = await db.query<{ ring: string; notes: string; tokens: string }>(
    `SELECT ring::text AS ring, count(*) AS notes, coalesce(sum(ceil(length(content) / 4.0)), 0) AS tokens
       FROM atomic_notes
      WHERE tenant_id = zg_current_tenant() AND status = 'active'
      GROUP BY ring`,
  );
  const byRing = new Map(ring.rows.map((x) => [x.ring, x]));
  const rt = (name: string): RingTokens => ({
    notes: Number(byRing.get(name)?.notes ?? 0),
    tokens: Number(byRing.get(name)?.tokens ?? 0),
  });
  const core = rt("core");
  const connective = rt("connective");
  const exterior = rt("exterior");
  const active = {
    notes: core.notes + connective.notes + exterior.notes,
    tokens: core.tokens + connective.tokens + exterior.tokens,
  };
  const hist = await db.query<{
    id: string;
    finished_at: Date;
    active: string | null;
    core: string | null;
    core_pct: string | null;
  }>(
    `SELECT id, finished_at,
            stats #>> '{rings,active}' AS active,
            stats #>> '{rings,core}' AS core,
            stats #>> '{rings,core_pct}' AS core_pct
       FROM sleep_runs
      WHERE tenant_id = zg_current_tenant() AND status = 'completed' AND NOT dry_run
        AND stats ? 'rings' AND finished_at IS NOT NULL
      ORDER BY finished_at DESC
      LIMIT 20`,
  );

  const recallFull = tokenStats(r, "rf");
  const delivered = tokenStats(r, "r").total + tokenStats(r, "h").total + tokenStats(r, "x").total;
  const idx = num("idx");
  const hydrateCalls = num("h_count");
  const externalCalls = num("x_count");
  const nOrNull = (v: string | null) => (v === null ? null : Number(v));

  return {
    days,
    since: new Date(r.since as Date).toISOString(),
    until: new Date(r.until as Date).toISOString(),
    recalls: {
      total: num("r_count"),
      by_fidelity: { index: idx, summary: num("summ"), full: num("full_n") },
      awaiting_clarification: num("paused"),
      no_context: num("no_ctx"),
      input_tokens: tokenStats(r, "r"),
      full_tokens: recallFull,
    },
    hydrate: { calls: hydrateCalls, input_tokens: tokenStats(r, "h") },
    hydrate_external: {
      calls: externalCalls,
      upstream_calls: num("upstream"),
      input_tokens: tokenStats(r, "x"),
    },
    hydration: {
      index_recalls: idx,
      sufficient_at_index: num("hint_ok"),
      hint_hydrate_local: num("hint_local"),
      hint_hydrate_external: num("hint_ext"),
      hint_rate: rate(num("hint_local") + num("hint_ext"), idx),
      hydrate_followup_rate: rate(hydrateCalls, idx),
      external_followup_rate: rate(externalCalls, idx),
    },
    token_reduction_vs_full:
      recallFull.total > 0
        ? Math.round((1 - delivered / recallFull.total) * 10_000) / 10_000
        : null,
    tokens_saved_vs_full: num("saved"),
    rings: {
      active,
      core,
      connective,
      exterior,
      core_token_share: rate(core.tokens, active.tokens),
      core_compression_ratio:
        core.tokens > 0 ? Math.round((active.tokens / core.tokens) * 100) / 100 : null,
      history: hist.rows.map((h) => ({
        run_id: h.id,
        finished_at: new Date(h.finished_at).toISOString(),
        active: nOrNull(h.active),
        core: nOrNull(h.core),
        core_pct: nOrNull(h.core_pct),
      })),
    },
  };
}
