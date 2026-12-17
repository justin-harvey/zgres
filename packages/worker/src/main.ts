/**
 * zettel worker. M2: retries ingest jobs whose embedding step failed. M4:
 * applies reconsolidation touches (doc 02 Query C). M5: the sleep cycle
 * (doc 03 §4): queues a cron run per tenant every ZG_SLEEP_INTERVAL_MIN and
 * claims queued runs, including ones the API requested.
 *
 * Env: DATABASE_URL (login role in zg_worker), ZG_EMBED_URL, ZG_DB_ROLE,
 * ZG_WORKER_INTERVAL_MS (default 5000), ZG_SLEEP_INTERVAL_MIN (default 240,
 * 0 disables the sleep cycle), teachers per teachersFromEnv (ZG_TEACHER_API,
 * ZG_TEACHER_MODEL, ZG_TEACHER_EFFORT, ZG_TEACHER_LOCAL_URL,
 * ZG_TEACHER_LOCAL_MODEL). `--once` runs a single pass.
 */
import { embedderFromEnv, teachersFromEnv } from "@zgres/llm";
import {
  applyPendingTouches,
  expireRouteSessions,
  poolTx,
  retryDueIngestJobs,
  runSleepPass,
} from "@zgres/store";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: url, max: 4 });
const deps = {
  tx: poolTx(pool, { role: process.env.ZG_DB_ROLE || undefined }),
  embedder: embedderFromEnv(),
};
const interval = Number(process.env.ZG_WORKER_INTERVAL_MS ?? 5000);
const sleepInterval = Number(process.env.ZG_SLEEP_INTERVAL_MIN ?? 240);
const teachers = teachersFromEnv();
console.log(
  JSON.stringify({
    job: "startup",
    sleep_interval_min: sleepInterval,
    teachers: { api: teachers.api?.model ?? null, local: teachers.local?.model ?? null },
  }),
);
const once = process.argv.includes("--once");

let stopping = false;
const stop = () => {
  stopping = true;
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

do {
  try {
    const r = await retryDueIngestJobs(deps);
    if (r.enriched || r.failed) console.log(JSON.stringify({ job: "ingest_retry", ...r }));
  } catch (err) {
    console.error(JSON.stringify({ job: "ingest_retry", error: (err as Error).message }));
  }
  try {
    const t = await applyPendingTouches(deps);
    if (t.applied || t.abandoned || t.failed) console.log(JSON.stringify({ job: "touches", ...t }));
  } catch (err) {
    console.error(JSON.stringify({ job: "touches", error: (err as Error).message }));
  }
  try {
    const rs = await expireRouteSessions(deps);
    if (rs.expired || rs.deleted) console.log(JSON.stringify({ job: "route_sessions", ...rs }));
  } catch (err) {
    console.error(JSON.stringify({ job: "route_sessions", error: (err as Error).message }));
  }
  if (sleepInterval > 0) {
    try {
      const sp = await runSleepPass(
        { tx: deps.tx, teachers, embedder: deps.embedder },
        { intervalMinutes: sleepInterval },
      );
      for (const r of sp.runs) console.log(JSON.stringify({ job: "sleep_run", ...r }));
    } catch (err) {
      console.error(JSON.stringify({ job: "sleep", error: (err as Error).message }));
    }
  }
  if (!once && !stopping) await new Promise((r) => setTimeout(r, interval));
} while (!once && !stopping);
await pool.end();
