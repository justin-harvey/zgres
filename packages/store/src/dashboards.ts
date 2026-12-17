/**
 * CC-6 Control Center dashboards: read-only aggregations over tables the API
 * role can already SELECT under tenant RLS. No schema changes (doc 06 SME-6
 * exit, ADR-0005 CC-6).
 */
import { type GroundTruthLiveStatus, getGroundTruthLiveStatus } from "./import-review.ts";
import type { Db } from "./tx.ts";

export const MORNING_DIFF_MAX_HOURS = 24 * 30;

export interface MorningDiffRun {
  id: string;
  trigger: string;
  jobs: string[];
  dry_run: boolean;
  status: string;
  stage: string | null;
  teacher_mode: string | null;
  teacher_model: string | null;
  stats: Record<string, unknown>;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** Counts summed over the window's completed, non-dry-run sleep runs. */
export interface MorningDiffTotals {
  runs: number;
  runs_failed: number;
  runs_dry: number;
  exterior_to_connective: number;
  connective_to_core: number;
  core_to_connective: number;
  promotion_floor_held: number;
  promotion_capacity_held: number;
  tags_aliased: number;
  hubs_flagged: number;
  hubs_cleared: number;
  noise_quarantined: number;
  quarantine_released: number;
  pruned: number;
  edges_decayed: number;
  edges_pruned: number;
  verdicts_accepted: number;
  verdicts_rejected: number;
}

export interface MorningDiff {
  since_hours: number;
  since: string;
  until: string;
  totals: MorningDiffTotals;
  runs: MorningDiffRun[];
  rings_now: { core: number; connective: number; exterior: number };
  ring_changes: { id: string; title: string | null; ring: string; ring_changed_at: string }[];
  ring_changes_total: number;
  tags_aliased: { id: string; name: string; canonical_name: string | null; aliased_at: string }[];
  hubs_flagged: { id: string; name: string; hub_flagged_at: string }[];
  verdicts: {
    id: string;
    job: string;
    status: string;
    teacher_mode: string | null;
    teacher_model: string | null;
    verdict: Record<string, unknown>;
    outcome: Record<string, unknown> | null;
    created_at: string;
    decided_at: string | null;
  }[];
  verdicts_by_status: Record<string, number>;
  alerts: { event_type: string; severity: string; payload: unknown; created_at: string }[];
  review_opened: number;
  /** null on databases before migration 0026 (no zg_ground_truth_live_status). */
  floor: GroundTruthLiveStatus | null;
}

const TOTAL_KEYS: Record<string, [string | null, string]> = {
  exterior_to_connective: ["rings", "exterior_to_connective"],
  connective_to_core: ["rings", "connective_to_core"],
  core_to_connective: ["rings", "core_to_connective"],
  promotion_floor_held: ["rings", "promotion_floor_held"],
  promotion_capacity_held: ["rings", "promotion_capacity_held"],
  tags_aliased: ["tag_hygiene", "tags_aliased"],
  hubs_flagged: ["tag_hygiene", "hubs_flagged"],
  hubs_cleared: ["tag_hygiene", "hubs_cleared"],
  noise_quarantined: [null, "noise_quarantined"],
  quarantine_released: [null, "quarantine_released"],
  pruned: [null, "pruned"],
  edges_decayed: [null, "edges_decayed"],
  edges_pruned: [null, "edges_pruned"],
  verdicts_accepted: ["verdicts", "accepted"],
  verdicts_rejected: ["verdicts", "rejected"],
};

function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : 0;
}

/** Sums the per-job counters the sleep functions merge into sleep_runs.stats. */
export function sumRunStats(runs: readonly MorningDiffRun[]): MorningDiffTotals {
  const totals = {
    runs: runs.length,
    runs_failed: runs.filter((r) => r.status === "failed").length,
    runs_dry: runs.filter((r) => r.dry_run).length,
  } as MorningDiffTotals;
  const acc = totals as unknown as Record<string, number>;
  for (const key of Object.keys(TOTAL_KEYS)) acc[key] = 0;
  for (const run of runs) {
    // Dry runs report what would happen; they change nothing, so they are not counted.
    if (run.dry_run || run.status !== "completed") continue;
    const stats = run.stats ?? {};
    for (const [key, [group, field]] of Object.entries(TOTAL_KEYS)) {
      const src = group ? (stats[group] as Record<string, unknown> | undefined) : stats;
      if (src && typeof src === "object") acc[key] = (acc[key] ?? 0) + num(src[field]);
    }
  }
  return totals;
}

/** GET /api/v1/dashboards/morning-diff: what the sleep cycle changed in the window. */
export async function getMorningDiff(db: Db, sinceHours = 24): Promise<MorningDiff> {
  const hours = Math.min(Math.max(1, Math.trunc(sinceHours)), MORNING_DIFF_MAX_HOURS);
  const win = await db.query<{ since: string; until: string }>(
    `SELECT (clock_timestamp() - make_interval(hours => $1))::text AS since, clock_timestamp()::text AS until`,
    [hours],
  );
  const { since, until } = win.rows[0] as { since: string; until: string };

  const runs = await db.query<MorningDiffRun>(
    `SELECT id, trigger, jobs, dry_run, status, stage, teacher_mode, teacher_model, stats, error,
            created_at, started_at, finished_at
       FROM sleep_runs
      WHERE tenant_id = zg_current_tenant() AND created_at >= $1::timestamptz
      ORDER BY created_at DESC
      LIMIT 50`,
    [since],
  );

  const ringsNow = await db.query<{ ring: string; n: string }>(
    `SELECT ring, count(*)::text AS n FROM atomic_notes
      WHERE tenant_id = zg_current_tenant() AND status = 'active' GROUP BY ring`,
  );
  const rings_now = { core: 0, connective: 0, exterior: 0 };
  for (const r of ringsNow.rows)
    if (r.ring in rings_now) rings_now[r.ring as keyof typeof rings_now] = Number(r.n);

  // A note's ring_changed_at equals its created_at until it first moves, so
  // "moved in the window" excludes notes that were merely born in it.
  const moved = await db.query<{
    id: string;
    title: string | null;
    ring: string;
    ring_changed_at: string;
    total: string;
  }>(
    `SELECT id, title, ring, ring_changed_at, count(*) OVER ()::text AS total
       FROM atomic_notes
      WHERE tenant_id = zg_current_tenant() AND status = 'active'
        AND ring_changed_at >= $1::timestamptz
        AND ring_changed_at > created_at + interval '1 second'
      ORDER BY ring_changed_at DESC
      LIMIT 50`,
    [since],
  );

  const aliased = await db.query<{
    id: string;
    name: string;
    canonical_name: string | null;
    aliased_at: string;
  }>(
    `SELECT t.id, t.name, c.name AS canonical_name, t.aliased_at
       FROM tags t LEFT JOIN tags c ON c.id = t.canonical_tag_id
      WHERE t.tenant_id = zg_current_tenant() AND t.aliased_at >= $1::timestamptz
      ORDER BY t.aliased_at DESC LIMIT 50`,
    [since],
  );
  const hubs = await db.query<{ id: string; name: string; hub_flagged_at: string }>(
    `SELECT id, name, hub_flagged_at FROM tags
      WHERE tenant_id = zg_current_tenant() AND hub_flagged_at >= $1::timestamptz
      ORDER BY hub_flagged_at DESC LIMIT 50`,
    [since],
  );

  const verdicts = await db.query<MorningDiff["verdicts"][number]>(
    `SELECT id::text, job, status, teacher_mode, teacher_model, verdict, outcome, created_at, decided_at
       FROM sleep_verdicts
      WHERE tenant_id = zg_current_tenant()
        AND (created_at >= $1::timestamptz OR decided_at >= $1::timestamptz)
      ORDER BY coalesce(decided_at, created_at) DESC LIMIT 50`,
    [since],
  );
  const vstatus = await db.query<{ status: string; n: string }>(
    `SELECT status, count(*)::text AS n FROM sleep_verdicts
      WHERE tenant_id = zg_current_tenant()
        AND (created_at >= $1::timestamptz OR decided_at >= $1::timestamptz)
      GROUP BY status`,
    [since],
  );

  const alerts = await db.query<MorningDiff["alerts"][number]>(
    `SELECT event_type, severity, payload, created_at FROM system_event_log
      WHERE tenant_id = zg_current_tenant() AND created_at >= $1::timestamptz
        AND severity IN ('warn', 'error', 'critical')
      ORDER BY created_at DESC LIMIT 25`,
    [since],
  );

  const review = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM governance_audit_log
      WHERE tenant_id = zg_current_tenant() AND requires_review
        AND resolves_audit_id IS NULL AND created_at >= $1::timestamptz`,
    [since],
  );

  // Older deployments (before 0026) lack the live floor function; checking
  // first keeps the transaction usable instead of aborting it.
  const hasFloor = await db.query<{ ok: boolean }>(
    "SELECT to_regprocedure('zg_ground_truth_live_status()') IS NOT NULL AS ok",
  );
  const floor = hasFloor.rows[0]?.ok ? await getGroundTruthLiveStatus(db) : null;

  return {
    since_hours: hours,
    since,
    until,
    totals: sumRunStats(runs.rows),
    runs: runs.rows,
    rings_now,
    ring_changes: moved.rows.map(({ total: _t, ...r }) => r),
    ring_changes_total: Number(moved.rows[0]?.total ?? 0),
    tags_aliased: aliased.rows,
    hubs_flagged: hubs.rows,
    verdicts: verdicts.rows,
    verdicts_by_status: Object.fromEntries(vstatus.rows.map((r) => [r.status, Number(r.n)])),
    alerts: alerts.rows,
    review_opened: Number(review.rows[0]?.n ?? 0),
    floor,
  };
}
