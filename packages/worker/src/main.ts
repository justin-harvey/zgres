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
import { PostgresIdempotencyStore, runSmeCompaction } from "@zgres/sme";
import { applyPendingTouches, poolTx, retryDueIngestJobs, runSleepPass } from "@zgres/store";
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
const smeEnabled = process.env.ZG_SME_ENABLED === "true";
const idempotencyStore = new PostgresIdempotencyStore();
const teachers = teachersFromEnv();
console.log(
  JSON.stringify({
    job: "startup",
    sleep_interval_min: sleepInterval,
    sme_enabled: smeEnabled,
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
  if (sleepInterval > 0) {
    try {
      const sp = await runSleepPass({ tx: deps.tx, teachers }, { intervalMinutes: sleepInterval });
      for (const r of sp.runs) {
        console.log(JSON.stringify({ job: "sleep_run", ...r }));
        if (smeEnabled && r.status === "completed") {
          try {
            const compaction = await runSmeCompaction(
              { tx: deps.tx, teacher: teachers.api ?? teachers.local },
              {
                tenant: r.tenant,
                actor: "worker:sme_compaction",
                role: process.env.ZG_DB_ROLE || undefined,
              },
              { sleepRunId: r.run_id },
            );
            await deps.tx(
              {
                tenant: r.tenant,
                actor: "worker:sme_compaction",
                role: process.env.ZG_DB_ROLE || undefined,
              },
              (db) => idempotencyStore.pruneExpired(db),
            );
            console.log(JSON.stringify({ job: "sme_compaction", tenant: r.tenant, ...compaction }));
          } catch (err) {
            console.error(
              JSON.stringify({
                job: "sme_compaction",
                tenant: r.tenant,
                error: (err as Error).message,
              }),
            );
          }
        }
      }
    } catch (err) {
      console.error(JSON.stringify({ job: "sleep", error: (err as Error).message }));
    }
  }
  if (!once && !stopping) await new Promise((r) => setTimeout(r, interval));
} while (!once && !stopping);
await pool.end();
