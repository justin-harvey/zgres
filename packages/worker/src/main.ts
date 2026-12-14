/**
 * zettel worker. M2: retries ingest jobs whose embedding step failed. M4:
 * applies reconsolidation touches (doc 02 Query C). The sleep-cycle jobs join
 * this process in M5.
 *
 * Env: DATABASE_URL (login role in zg_worker), ZG_EMBED_URL, ZG_DB_ROLE,
 * ZG_WORKER_INTERVAL_MS (default 5000). `--once` runs a single pass.
 */
import { embedderFromEnv } from "@zgres/llm";
import { applyPendingTouches, poolTx, retryDueIngestJobs } from "@zgres/store";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: url, max: 4 });
const deps = {
  tx: poolTx(pool, { role: process.env.ZG_DB_ROLE || undefined }),
  embedder: embedderFromEnv(),
};
const interval = Number(process.env.ZG_WORKER_INTERVAL_MS ?? 5000);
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
  if (!once && !stopping) await new Promise((r) => setTimeout(r, interval));
} while (!once && !stopping);
await pool.end();
