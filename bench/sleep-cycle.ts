/**
 * M5 exit benches (BUILD-PLAN M5, doc 04 Test Case 4).
 *
 * window: 10,000 pending notes (10% exact duplicates) consolidate within one
 *   sleep window (the 4-hour cron interval) while ingest keeps running.
 *   Ingest latency is measured before and during consolidation. The teacher
 *   is the deterministic stub, so the time is the database and orchestration
 *   cost; a model teacher adds its own latency per candidate batch, reported
 *   as the candidate count.
 *
 * tc4: Test Case 4. 50 Tier 1 anchors, 350 linked facts, 100 orphan noise
 *   notes; 10 cycles (dedupe, decay, prune). Run three ways: back to back as
 *   doc 04 says, then as a stress test with 4 simulated days per cycle (the
 *   database clocks for edges and quarantine move back), without and with
 *   recall reinforcement. After each cycle: Tier 1 retention, recall F1 on
 *   the anchors (per query), noise lifecycle.
 *
 * Builds its own database (zg_sleep_bench) and drops it at the end unless
 * --keep. Needs a superuser DATABASE_URL.
 *
 * Usage: DATABASE_URL=... node bench/sleep-cycle.ts [--part window|tc4|all] [--notes 10000] [--keep]
 */
import { parseArgs } from "node:util";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { StubChat, StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { applyPendingTouches, ingestNote, poolTx, runSleepRun, type TxRunner } from "@zgres/store";
import pg from "pg";
import { migrate } from "../scripts/migrate.ts";

const { values } = parseArgs({
  options: {
    part: { type: "string", default: "all" },
    notes: { type: "string", default: "10000" },
    keep: { type: "boolean", default: false },
  },
});
const base = process.env.DATABASE_URL;
if (!base) throw new Error("DATABASE_URL is required (superuser)");
const DB = "zg_sleep_bench";
const url = (() => {
  const u = new URL(base);
  u.pathname = `/${DB}`;
  return u.toString();
})();

const W_TENANT = "5eee0000-0000-4000-8000-000000000001";
const TC4_TENANTS = {
  literal: "5eee0000-0000-4000-8000-000000000003",
  off: "5eee0000-0000-4000-8000-000000000004",
  on: "5eee0000-0000-4000-8000-000000000005",
};
const stub = new StubEmbedder();
const teacher = new StubTeacher();

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.floor(p * s.length))] as number) : Number.NaN;
};
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(): Promise<pg.Pool> {
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  await migrate(url);
  return new pg.Pool({ connectionString: url, max: 8 });
}

/** Admin session for setup writes (policy rows, Tier 1 tags, clock moves). */
async function asAdmin<T>(pool: pg.Pool, tenant: string, fn: (c: pg.PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `SELECT set_config('app.current_tenant_id', $1, true),
              set_config('app.current_actor_id', 'bench-admin', true),
              set_config('zettel.governance_override', 'human_admin', true)`,
      [tenant],
    );
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function insertNotes(
  pool: pg.Pool,
  tenant: string,
  rows: { content: string; created_at?: Date }[],
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < rows.length; i += 1000) {
    const part = rows.slice(i, i + 1000);
    const vecs = await stub.embed(part.map((r) => r.content));
    const out = await asAdmin(pool, tenant, (c) =>
      c.query<{ id: string }>(
        `INSERT INTO atomic_notes (content, embedding, created_at)
         SELECT c, e::vector, t FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS u(c, e, t)
         RETURNING id`,
        [
          part.map((r) => r.content),
          vecs.map((v) => toVectorLiteral(v)),
          part.map((r) => (r.created_at ?? new Date()).toISOString()),
        ],
      ),
    );
    ids.push(...out.rows.map((r) => r.id));
  }
  return ids;
}

async function supervised(pool: pg.Pool, tenant: string, caps = 2000) {
  await asAdmin(pool, tenant, (c) =>
    c.query(
      `INSERT INTO tenant_sleep_policy (tenant_id, teacher_mode, external_teacher_consent,
         consent_recorded_by, consent_recorded_at, stage, max_verdicts_per_run, max_supersedes_per_run)
       VALUES ($1, 'api', true, 'bench-admin', now(), 'supervised', $2, $2)`,
      [tenant, caps],
    ),
  );
}

async function windowBench(pool: pg.Pool, worker: TxRunner, api: TxRunner) {
  const n = Number(values.notes);
  const unique = Math.round(n * 0.9);
  const rows = Array.from({ length: unique }, (_, i) => ({
    content: `Service svc${i} listens on port ${10000 + (i % 50000)} in region r${i % 17} and logs to bucket b${i % 31}.`,
  }));
  for (let i = 0; rows.length < n; i++)
    rows.push({ content: (rows[(i * 7919) % unique] as { content: string }).content });
  const t0 = performance.now();
  const ids = await insertNotes(pool, W_TENANT, rows);
  const loadMs = performance.now() - t0;
  await supervised(pool, W_TENANT);

  // Ingest load: one note every 100 ms, latency per call.
  let ingesting = true;
  let phase: "baseline" | "during" = "baseline";
  const lat: Record<string, number[]> = { baseline: [], during: [] };
  let ingestErrors = 0;
  let k = 0;
  const load = (async () => {
    while (ingesting) {
      const t = performance.now();
      try {
        await ingestNote(
          { tx: api, embedder: stub },
          { tenant: W_TENANT, actor: "bench-ingest" },
          { content: `Live ingest ${k++}: queue depth ${k % 97} at ${Date.now()}.` },
        );
        lat[phase]?.push(performance.now() - t);
      } catch {
        ingestErrors++;
      }
      await pause(100);
    }
  })();
  await pause(10_000);
  phase = "during";

  const tSleep = performance.now();
  let runs = 0;
  let candidates = 0;
  let applied = 0;
  let pending = ids.length;
  while (pending > 0 && runs < 200) {
    const r = await runSleepRun(
      { tx: worker, teachers: { api: teacher } },
      { tenant: W_TENANT, actor: "bench-worker" },
      null,
      { trigger: "manual", jobs: ["dedupe", "contradictions", "decay", "prune"] },
    );
    if (r.status !== "completed") throw new Error(`run failed: ${r.error}`);
    runs++;
    candidates += r.candidates;
    applied += Number((r.stats.verdicts as { applied?: number } | undefined)?.applied ?? 0);
    const c = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM atomic_notes
       WHERE id = ANY($1::uuid[]) AND status = 'active'
         AND (last_consolidated_at IS NULL OR last_touched_at > last_consolidated_at)`,
      [ids],
    );
    pending = c.rows[0]?.n ?? 0;
  }
  const sleepMs = performance.now() - tSleep;
  ingesting = false;
  await load;
  const superseded = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM atomic_notes WHERE id = ANY($1::uuid[]) AND status = 'superseded'",
    [ids],
  );
  return {
    notes: n,
    exact_duplicates: n - unique,
    load_ms: Math.round(loadMs),
    consolidation_s: round(sleepMs / 1000),
    window_s: 4 * 3600,
    within_window: sleepMs / 1000 < 4 * 3600,
    runs,
    candidates_judged: candidates,
    verdicts_applied: applied,
    superseded: superseded.rows[0]?.n,
    pending_left: pending,
    ingest: {
      baseline: {
        n: lat.baseline?.length,
        p50_ms: round(pct(lat.baseline ?? [], 0.5)),
        p95_ms: round(pct(lat.baseline ?? [], 0.95)),
      },
      during: {
        n: lat.during?.length,
        p50_ms: round(pct(lat.during ?? [], 0.5)),
        p95_ms: round(pct(lat.during ?? [], 0.95)),
      },
      errors: ingestErrors,
    },
  };
}

/**
 * touches=false: recall never reinforces, so 40 days of decay is the worst
 * case. touches=true: recall goes through the API, publishes touches, and
 * the worker applies them after each cycle's queries, as in production.
 */
async function tc4Bench(
  pool: pg.Pool,
  worker: TxRunner,
  api: TxRunner,
  touches: boolean,
  daysPerCycle: number,
  tenant: string,
) {
  const TC4_TENANT = tenant;
  const { token, entry } = newApiKey(TC4_TENANT, "bench-recall");
  const app = buildServer({
    tx: api,
    embedder: stub,
    chat: new StubChat(),
    authenticate: bearerAuth(parseApiKeys(entry)),
    publishTouches: touches,
  });
  const old = new Date(Date.now() - 40 * 86400_000);
  const anchors = await insertNotes(
    pool,
    TC4_TENANT,
    Array.from({ length: 50 }, (_, k) => ({
      content: `Anchor rule ${k}: component comp${k} must use protocol proto${k} with mutual TLS.`,
    })),
  );
  const facts: string[][] = [];
  for (let k = 0; k < 50; k++)
    facts.push(
      await insertNotes(
        pool,
        TC4_TENANT,
        Array.from({ length: 7 }, (_, j) => ({
          content: `Component comp${k} detail ${j}: proto${k} handshake step ${j} uses cipher c${(k * 7 + j) % 23}.`,
        })),
      ),
    );
  const noise = await insertNotes(
    pool,
    TC4_TENANT,
    Array.from({ length: 100 }, (_, i) => ({
      content: Array.from({ length: 12 }, () => `zq${i}`).join(" "),
      created_at: old,
    })),
  );
  await asAdmin(pool, TC4_TENANT, async (c) => {
    const tag = await c.query<{ id: string }>(
      "INSERT INTO tags (name, criticality_tier) VALUES ('anchor:tc4_structural', 1) RETURNING id",
    );
    await c.query("INSERT INTO note_tags (note_id, tag_id) SELECT unnest($1::uuid[]), $2", [
      anchors,
      tag.rows[0]?.id,
    ]);
    // Each fact extends its anchor; facts of one anchor form a chain.
    for (let k = 0; k < 50; k++) {
      const f = facts[k] as string[];
      await c.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         SELECT unnest($1::uuid[]), $2, 'extends', 0.6`,
        [f, anchors[k]],
      );
      await c.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         SELECT a, b, 'depends_on', 0.5 FROM unnest($1::uuid[], $2::uuid[]) AS u(a, b)`,
        [f.slice(0, -1), f.slice(1)],
      );
    }
  });
  await supervised(pool, TC4_TENANT);

  const evalF1 = async () => {
    const per: number[] = [];
    for (let k = 0; k < 50; k++) {
      const rel = new Set([anchors[k] as string, ...(facts[k] as string[])]);
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: { authorization: `Bearer ${token}` },
        payload: {
          query: `Which protocol must component comp${k} use, and how does its handshake work?`,
          max_hops: 3,
        },
      });
      const done = r.body
        .split("\n\n")
        .find((b) => b.startsWith("event: complete"))
        ?.match(/^data: (.+)$/m)?.[1];
      const got = new Set<string>(done ? JSON.parse(done).context_note_ids : []);
      const tp = [...got].filter((id) => rel.has(id)).length;
      const p = got.size ? tp / got.size : 0;
      const rc = tp / rel.size;
      per.push(p + rc ? (2 * p * rc) / (p + rc) : 0);
    }
    if (touches) await applyPendingTouches({ tx: worker });
    return per;
  };
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const state = async () => {
    const q = await pool.query<{ anchors_active: number; noise: Record<string, number> }>(
      `SELECT (SELECT count(*)::int FROM atomic_notes WHERE id = ANY($1::uuid[]) AND status = 'active') AS anchors_active,
              (SELECT jsonb_object_agg(status, n) FROM (
                 SELECT status, count(*)::int AS n FROM atomic_notes WHERE id = ANY($2::uuid[]) GROUP BY status) s) AS noise`,
      [anchors, noise],
    );
    const archived = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM atomic_notes_archive WHERE id = ANY($1::uuid[])",
      [noise],
    );
    return { ...q.rows[0], noise_archived: archived.rows[0]?.n };
  };

  const per0 = await evalF1();
  const f0 = mean(per0);
  const cycles: unknown[] = [{ cycle: 0, f1: round(f0, 4), ...(await state()) }];
  for (let cyc = 1; cyc <= 10; cyc++) {
    // daysPerCycle simulated days pass (0 = back to back, as doc 04 says).
    if (daysPerCycle > 0)
      await asAdmin(pool, TC4_TENANT, async (c) => {
        await c.query(
          `UPDATE memory_edges SET created_at = created_at - make_interval(days => $1),
           last_decayed_at = last_decayed_at - make_interval(days => $1),
           last_touched_at = last_touched_at - make_interval(days => $1)`,
          [daysPerCycle],
        );
        await c.query(
          `UPDATE atomic_notes SET status_changed_at = status_changed_at - make_interval(days => $1),
           quarantine_expires_at = quarantine_expires_at - make_interval(days => $1)
         WHERE status IN ('quarantined', 'pruned')`,
          [daysPerCycle],
        );
      });
    const r = await runSleepRun(
      { tx: worker, teachers: { api: teacher } },
      { tenant: TC4_TENANT, actor: "bench-worker" },
      null,
      { trigger: "manual", jobs: ["dedupe", "decay", "prune"] },
    );
    if (r.status !== "completed") throw new Error(`cycle ${cyc} failed: ${r.error}`);
    const per = await evalF1();
    const f = mean(per);
    const changed = per.map((x, i) => x - (per0[i] as number)).filter((d) => Math.abs(d) > 1e-9);
    cycles.push({
      cycle: cyc,
      simulated_day: cyc * daysPerCycle,
      f1: round(f, 4),
      f1_delta_pct: round(((f - f0) / f0) * 100, 2),
      queries_changed: changed.length,
      changes: changed.map((d) => round(d, 3)),
      ...(await state()),
    });
  }
  return {
    reinforcement: touches,
    days_per_cycle: daysPerCycle,
    anchors: 50,
    facts: 350,
    noise: 100,
    cycles,
  };
}

const pool = await setup();
const worker = poolTx(pool, { role: "zg_worker" });
const api = poolTx(pool, { role: "zg_api" });
const out: Record<string, unknown> = {};
try {
  if (values.part === "window" || values.part === "all")
    out.window = await windowBench(pool, worker, api);
  if (values.part === "tc4" || values.part === "all") {
    // Doc 04 as written: 10 cycles back to back.
    out.tc4_back_to_back = await tc4Bench(pool, worker, api, false, 0, TC4_TENANTS.literal);
    // Stress: 4 simulated days per cycle (40 days), without and with recall reinforcement.
    out.tc4_aged_no_reinforcement = await tc4Bench(pool, worker, api, false, 4, TC4_TENANTS.off);
    out.tc4_aged_with_touches = await tc4Bench(pool, worker, api, true, 4, TC4_TENANTS.on);
  }
} finally {
  await pool.end();
  if (!values.keep) {
    const admin = new pg.Client({ connectionString: base });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  }
}
console.log(JSON.stringify(out, null, 2));
