/**
 * Sleep cycle V1 orchestration (doc 03 §4, ADR-0002 as accepted, ADR-0001
 * D17). All decisions live in SQL (migration 0012); this module only moves
 * candidates from the database to a teacher and verdicts back, so a
 * pg_cron-only deployment and the Node worker behave the same.
 *
 * One run:
 *   1. begin      zg_sleep_begin_run under the tenant's policy
 *   1b. tags      tag_hygiene only: embed tag names the database has no
 *                 embedding for yet (zg_tags_to_embed), when an embedder is set
 *   2. determin.  zg_sleep_run_deterministic (tags, decay, noise, lifecycle,
 *                 triage, rings)
 *   3. candidates zg_sleep_issue_candidates (masked), only when the policy's
 *                 teacher_mode has a teacher here and consent allows it
 *   4. judge      teacher.judge, outside any transaction
 *   5. submit     zg_sleep_submit_verdicts
 *   6. apply      zg_sleep_apply_verdicts (all pending, agent ones included)
 *   7. finish     zg_sleep_finish_run
 */
import {
  type Embedder,
  type SleepCandidate,
  type SleepJob,
  type Teacher,
  toVectorLiteral,
} from "@zgres/llm";
import type { TxContext, TxRunner } from "./tx.ts";

export const SLEEP_JOBS = [
  "dedupe",
  "prune",
  "decay",
  "contradictions",
  "tag_hygiene",
  "rings",
] as const;
export type SleepJobName = (typeof SLEEP_JOBS)[number];
export const DEFAULT_SLEEP_JOBS: SleepJobName[] = [
  "dedupe",
  "prune",
  "decay",
  "contradictions",
  "tag_hygiene",
  "rings",
];

export interface SleepTeachers {
  api?: Teacher;
  local?: Teacher;
}

export interface SleepDeps {
  tx: TxRunner;
  teachers: SleepTeachers;
  /** Embeds tag names for tag_hygiene (doc 03 Job 3). Without it, unembedded tags are skipped. */
  embedder?: Embedder;
}

export interface SleepPolicy {
  enabled: boolean;
  teacher_mode: "none" | "api" | "agent" | "local";
  external_teacher_consent: boolean;
  stage: "shadow" | "supervised";
  max_verdicts_per_run: number;
  max_supersedes_per_run: number;
  has_row: boolean;
}

export interface SleepRunRow {
  id: string;
  tenant_id: string;
  trigger: string;
  jobs: SleepJobName[];
  dry_run: boolean;
  params: Record<string, unknown>;
  stage: string | null;
  teacher_mode: string | null;
  teacher_model: string | null;
  status: "queued" | "running" | "completed" | "failed";
  stats: Record<string, unknown>;
  error: string | null;
  sleep_lag_minutes: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SleepRunReport {
  run_id: string;
  tenant: string;
  status: "completed" | "failed";
  semantic: string;
  teacher_model: string | null;
  /** Candidate rounds this run (issue, judge, submit). */
  rounds: number;
  candidates: number;
  /** Watermark backlog left when the rounds stopped. */
  pending_after: number | null;
  verdicts_accepted: number;
  verdicts_rejected: number;
  stats: Record<string, unknown>;
  error?: string;
}

/** Why a run did or did not ask a teacher, recorded in stats.semantic. */
function semanticPlan(
  policy: SleepPolicy,
  jobs: readonly string[],
  teachers: SleepTeachers,
): { teacher?: Teacher; reason: string } {
  if (!jobs.some((j) => j === "dedupe" || j === "contradictions"))
    return { reason: "no semantic jobs requested" };
  switch (policy.teacher_mode) {
    case "none":
      return { reason: "teacher_mode none" };
    case "agent":
      return { reason: "agent mode: verdicts arrive through zg_agent_submit_verdicts" };
    case "api":
      if (!policy.external_teacher_consent)
        return { reason: "skipped: tenant has not consented to an external teacher" };
      if (!teachers.api) return { reason: "skipped: no api teacher configured on this worker" };
      return { teacher: teachers.api, reason: "api teacher" };
    case "local":
      if (!teachers.local) return { reason: "skipped: no local teacher configured on this worker" };
      return { teacher: teachers.local, reason: "local teacher" };
  }
}

export async function sleepPolicy(tx: TxRunner, ctx: TxContext): Promise<SleepPolicy> {
  return tx(ctx, async (db) => {
    const { rows } = await db.query<SleepPolicy>("SELECT * FROM zg_sleep_effective_policy()");
    if (!rows[0]) throw new Error("no sleep policy for this session (tenant unset?)");
    return rows[0];
  });
}

/**
 * Runs one sleep run for ctx.tenant: a queued run when runId is given (from
 * the API or the cron queue), else a new run with `opts`.
 */
export async function runSleepRun(
  deps: SleepDeps,
  ctx: TxContext,
  runId: string | null,
  opts: {
    trigger?: "cron" | "api" | "manual";
    jobs?: SleepJobName[];
    dryRun?: boolean;
    /** Wall-clock budget for the candidate rounds (default 30 minutes). */
    budgetMs?: number;
    maxRounds?: number;
  } = {},
): Promise<SleepRunReport> {
  const policy = await sleepPolicy(deps.tx, ctx);
  // The jobs of a queued run decide the plan, so read them before choosing.
  const jobs =
    runId === null
      ? (opts.jobs ?? DEFAULT_SLEEP_JOBS)
      : await deps.tx(ctx, async (db) => {
          const { rows } = await db.query<{ jobs: SleepJobName[] }>(
            "SELECT jobs FROM sleep_runs WHERE id = $1",
            [runId],
          );
          if (!rows[0]) throw new Error(`run ${runId} not found for this tenant`);
          return rows[0].jobs;
        });
  const plan = policy.enabled
    ? semanticPlan(policy, jobs, deps.teachers)
    : { reason: "tenant sleep policy disabled" };

  if (policy.enabled && deps.embedder && jobs.includes("tag_hygiene"))
    await embedTags(deps.tx, ctx, deps.embedder);

  const run = await deps.tx(ctx, async (db) => {
    const { rows } = await db.query<SleepRunRow>(
      "SELECT * FROM zg_sleep_begin_run($1, $2, $3, $4, $5)",
      [runId, opts.trigger ?? "manual", jobs, opts.dryRun ?? false, plan.teacher?.model ?? null],
    );
    const r = rows[0] as SleepRunRow;
    if (policy.enabled) await db.query("SELECT zg_sleep_run_deterministic($1)", [r.id]);
    return r;
  });

  const report: SleepRunReport = {
    run_id: run.id,
    tenant: run.tenant_id,
    status: "completed",
    semantic: plan.reason,
    teacher_model: plan.teacher?.model ?? null,
    rounds: 0,
    candidates: 0,
    pending_after: null,
    verdicts_accepted: 0,
    verdicts_rejected: 0,
    stats: {},
  };
  try {
    if (plan.teacher && policy.enabled) {
      // Rounds: issue a capped batch of candidates, judge, submit, repeat
      // until the watermark backlog is clear, the run's verdict cap is hit,
      // no progress is made, or the time budget runs out. Verdicts apply
      // once at the end so max_supersedes_per_run stays a per-run cap.
      const deadline = Date.now() + (opts.budgetMs ?? 30 * 60_000);
      const pending = () =>
        deps.tx(ctx, async (db) => {
          const { rows } = await db.query<{ n: string }>("SELECT zg_sleep_pending_count() AS n");
          return Number(rows[0]?.n ?? 0);
        });
      let before = await pending();
      while (report.rounds < (opts.maxRounds ?? 1000) && Date.now() < deadline) {
        report.rounds++;
        const candidates = await deps.tx(ctx, async (db) => {
          const { rows } = await db.query<SleepCandidate>(
            `SELECT candidate_id::int AS candidate_id, job, source, similarity::float8 AS similarity,
                    note_a, note_b
             FROM zg_sleep_issue_candidates($1)`,
            [run.id],
          );
          return rows;
        });
        report.candidates += candidates.length;
        let capped = false;
        for (const job of ["dedupe", "contradictions"] as SleepJob[]) {
          const batch = candidates.filter((c) => c.job === job);
          if (batch.length === 0) continue;
          const verdicts = await plan.teacher.judge(job, batch);
          if (verdicts.length === 0) continue;
          const r = await deps.tx(ctx, async (db) => {
            const { rows } = await db.query<{
              r: { accepted: number; rejected: { error: string }[] };
            }>("SELECT zg_sleep_submit_verdicts($1, $2, $3) AS r", [
              policy.teacher_mode,
              plan.teacher?.model,
              JSON.stringify(verdicts),
            ]);
            return rows[0]?.r ?? { accepted: 0, rejected: [] };
          });
          report.verdicts_accepted += r.accepted;
          report.verdicts_rejected += r.rejected.length;
          if (r.rejected.some((x) => /verdict cap/.test(x.error))) capped = true;
        }
        if (capped || run.dry_run) break;
        const after = await pending();
        if (after === 0 || (candidates.length === 0 && after >= before)) break;
        before = after;
      }
      report.pending_after = await pending();
    }
    const finished = await deps.tx(ctx, async (db) => {
      const applied = policy.enabled
        ? (await db.query<{ s: unknown }>("SELECT zg_sleep_apply_verdicts(NULL) AS s")).rows[0]?.s
        : null;
      const { rows } = await db.query<SleepRunRow>(
        "SELECT * FROM zg_sleep_finish_run($1, false, $2, NULL)",
        [
          run.id,
          JSON.stringify({
            semantic: plan.reason,
            rounds: report.rounds,
            pending_after: report.pending_after,
            verdicts_accepted: report.verdicts_accepted,
            verdicts_rejected: report.verdicts_rejected,
            ...(applied ? { verdicts: applied } : {}),
          }),
        ],
      );
      return rows[0] as SleepRunRow;
    });
    report.stats = finished.stats;
  } catch (err) {
    report.status = "failed";
    report.error = (err as Error).message;
    await deps.tx(ctx, async (db) => {
      await db.query("SELECT zg_sleep_finish_run($1, true, $2, $3)", [
        run.id,
        JSON.stringify({ semantic: plan.reason }),
        report.error,
      ]);
    });
  }
  return report;
}

export interface SleepPassReport {
  queued: number;
  runs: SleepRunReport[];
}

/**
 * One worker pass: queue cron runs for tenants that are due, then claim and
 * run queued runs (cron and API-requested) until none are left or maxRuns.
 */
export async function runSleepPass(
  deps: SleepDeps,
  opts: { actor?: string; role?: string; intervalMinutes?: number; maxRuns?: number } = {},
): Promise<SleepPassReport> {
  const actor = opts.actor ?? "zg-worker";
  const base = { tenant: null, actor, role: opts.role };
  const queued = await deps.tx(base, async (db) => {
    const { rows } = await db.query<{ n: number }>("SELECT zg_sleep_enqueue_due($1) AS n", [
      opts.intervalMinutes ?? 240,
    ]);
    return rows[0]?.n ?? 0;
  });
  const runs: SleepRunReport[] = [];
  for (let i = 0; i < (opts.maxRuns ?? 20); i++) {
    const claimed = await deps.tx(base, async (db) => {
      const { rows } = await db.query<{ run_id: string | null; tenant_id: string | null }>(
        "SELECT * FROM zg_sleep_claim_run()",
      );
      return rows[0]?.run_id ? (rows[0] as { run_id: string; tenant_id: string }) : null;
    });
    if (!claimed) break;
    runs.push(
      await runSleepRun(
        deps,
        { tenant: claimed.tenant_id, actor, role: opts.role },
        claimed.run_id,
      ),
    );
  }
  return { queued, runs };
}

/** The API's trigger: queues a run for the caller's tenant (doc 04 §1.4). */
export async function requestSleepRun(
  tx: TxRunner,
  ctx: TxContext,
  req: {
    jobs: SleepJobName[];
    dry_run: boolean;
    batch_limit?: number;
    confidence_threshold?: number;
  },
): Promise<{ run: SleepRunRow; sleep_lag_minutes: number }> {
  return tx(ctx, async (db) => {
    const params: Record<string, number> = {};
    if (req.batch_limit !== undefined) params.batch_limit = req.batch_limit;
    if (req.confidence_threshold !== undefined)
      params.confidence_threshold = req.confidence_threshold;
    const { rows } = await db.query<SleepRunRow>("SELECT * FROM zg_sleep_request_run($1, $2, $3)", [
      req.jobs,
      req.dry_run,
      JSON.stringify(params),
    ]);
    const lag = await db.query<{ m: string }>("SELECT zg_sleep_lag_minutes() AS m");
    return { run: rows[0] as SleepRunRow, sleep_lag_minutes: Number(lag.rows[0]?.m ?? 0) };
  });
}

export async function getSleepRun(
  tx: TxRunner,
  ctx: TxContext,
  id: string,
): Promise<(SleepRunRow & { verdicts: Record<string, number> }) | null> {
  return tx(ctx, async (db) => {
    const { rows } = await db.query<SleepRunRow>("SELECT * FROM sleep_runs WHERE id = $1", [id]);
    if (!rows[0]) return null;
    const v = await db.query<{ status: string; n: number }>(
      "SELECT status, count(*)::int AS n FROM sleep_verdicts WHERE run_id = $1 GROUP BY status",
      [id],
    );
    return { ...rows[0], verdicts: Object.fromEntries(v.rows.map((r) => [r.status, r.n])) };
  });
}

export interface AuditItem {
  audit_id: string;
  action: string;
  target_table: string;
  target_id: string;
  actor: string;
  reason: string | null;
  requires_review: boolean;
  new_state: unknown;
  created_at: string;
  resolution: {
    audit_id: string;
    action: string;
    actor: string;
    reason: string | null;
    created_at: string;
  } | null;
}

/** Audit rows of the caller's tenant: open escalations by default (doc 04 §1.5). */
export async function listAudit(
  tx: TxRunner,
  ctx: TxContext,
  q: { status: "open" | "resolved" | "all"; limit: number; before?: string },
): Promise<AuditItem[]> {
  return tx(ctx, async (db) => {
    const { rows } = await db.query<AuditItem>(
      `SELECT a.id::text AS audit_id, a.action, a.target_table, a.target_id, a.actor, a.reason,
              a.requires_review, a.new_state, a.created_at,
              CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object(
                'audit_id', r.id::text, 'action', r.action, 'actor', r.actor,
                'reason', r.reason, 'created_at', r.created_at) END AS resolution
       FROM governance_audit_log a
       LEFT JOIN governance_audit_log r ON r.resolves_audit_id = a.id
       WHERE a.tenant_id = zg_current_tenant()
         AND a.resolves_audit_id IS NULL
         AND ($1 = 'all' OR a.requires_review)
         AND ($1 <> 'open' OR r.id IS NULL)
         AND ($1 <> 'resolved' OR r.id IS NOT NULL)
         AND ($2::bigint IS NULL OR a.id < $2::bigint)
       ORDER BY a.id DESC
       LIMIT $3`,
      [q.status, q.before ?? null, q.limit],
    );
    return rows;
  });
}

export class AuditResolveError extends Error {
  override name = "AuditResolveError";
  readonly code: "not_found" | "conflict" | "invalid";
  constructor(message: string, code: "not_found" | "conflict" | "invalid") {
    super(message);
    this.code = code;
  }
}

/** Records a human decision on an escalation (zg_resolve_audit). */
export async function resolveAudit(
  tx: TxRunner,
  ctx: TxContext,
  id: string,
  action: "approve_mutation" | "reject_mutation" | "acknowledge",
  reason: string,
): Promise<{ resolution_audit_id: string; resolves_audit_id: string; action: string }> {
  try {
    return await tx(ctx, async (db) => {
      const { rows } = await db.query<{ id: string; resolves_audit_id: string; action: string }>(
        "SELECT id::text, resolves_audit_id::text, action FROM zg_resolve_audit($1, $2, $3)",
        [id, action, reason],
      );
      const r = rows[0] as { id: string; resolves_audit_id: string; action: string };
      return {
        resolution_audit_id: r.id,
        resolves_audit_id: r.resolves_audit_id,
        action: r.action,
      };
    });
  } catch (err) {
    const e = err as { code?: string; message: string };
    if (e.code === "ZG404") throw new AuditResolveError("audit row not found", "not_found");
    if (e.code === "ZG000" && e.message.startsWith("ERR-RESOLVE"))
      throw new AuditResolveError(e.message.replace(/^ERR-RESOLVE: /, ""), "conflict");
    throw err;
  }
}

/**
 * Embeds the tenant's Tier 2 tag names that have no embedding from this
 * model yet, so tag hygiene can compare them (doc 03 Job 3, ADR-0001 D23).
 * The name is embedded as words: separators become spaces. Returns the
 * number embedded; an embedder failure leaves those tags for the next run.
 */
export async function embedTags(
  tx: TxRunner,
  ctx: TxContext,
  embedder: Embedder,
  limit = 500,
): Promise<number> {
  const tags = await tx(ctx, async (db) => {
    const { rows } = await db.query<{ id: string; name: string }>(
      "SELECT id, name FROM zg_tags_to_embed($1, $2)",
      [embedder.model, limit],
    );
    return rows;
  });
  if (tags.length === 0) return 0;
  let vectors: number[][];
  try {
    vectors = await embedder.embed(tags.map((t) => tagText(t.name)));
  } catch {
    return 0;
  }
  await tx(ctx, async (db) => {
    for (const [i, t] of tags.entries()) {
      const v = vectors[i];
      if (!v) continue;
      await db.query("SELECT zg_tag_set_embedding($1, $2, $3::vector)", [
        t.id,
        embedder.model,
        toVectorLiteral(v),
      ]);
    }
  });
  return tags.length;
}

/** "topic:build_cache/ci-v2" -> "topic build cache ci v2". */
export function tagText(name: string): string {
  return name
    .replace(/[:_/-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
