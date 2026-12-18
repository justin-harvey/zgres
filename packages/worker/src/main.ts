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
 * ZG_TEACHER_LOCAL_MODEL). LFC-3: re-syncs due external graph projection
 * sources whose fetch_url host is on ZG_PROJECTION_ALLOWED_HOSTS (comma list;
 * empty disables scheduled fetches), checked every ZG_PROJECTION_CHECK_SEC
 * (default 60). `--once` runs a single pass.
 */
import { Tracer } from "@zgres/core";
import { embedderFromEnv, teachersFromEnv } from "@zgres/llm";
import {
  ClickUpAdapter,
  PostgresIdempotencyStore,
  pollClickUpDocs,
  runSmeCompaction,
} from "@zgres/sme";
import {
  applyPendingTouches,
  createAuditCheckpoint,
  expireRouteSessions,
  poolTx,
  retryDueIngestJobs,
  runDueProjectionSyncs,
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
const smeEnabled = process.env.ZG_SME_ENABLED === "true";
const clickupSyncIntervalMin = Number(process.env.ZG_CLICKUP_SYNC_INTERVAL_MIN ?? 20);
const clickupWorkspaceId = process.env.ZG_CLICKUP_WORKSPACE_ID || undefined;
const clickupTenantId = process.env.ZG_SME_TENANT_ID || undefined;
const clickupAdapter =
  smeEnabled && process.env.ZG_CLICKUP_API_TOKEN
    ? new ClickUpAdapter({
        webhookSecret: process.env.ZG_CLICKUP_WEBHOOK_SECRET ?? "",
        apiToken: process.env.ZG_CLICKUP_API_TOKEN,
        workspaceId: clickupWorkspaceId,
        tenantId: clickupTenantId,
      })
    : undefined;
let lastClickupSyncAtMs = 0;
const projectionAllowedHosts = (process.env.ZG_PROJECTION_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
const projectionCheckMs = Number(process.env.ZG_PROJECTION_CHECK_SEC ?? 60) * 1000;
let lastProjectionCheckAtMs = 0;
const idempotencyStore = new PostgresIdempotencyStore();
const teachers = teachersFromEnv();
const workerTracer = new Tracer({ serviceName: "zettel-worker" });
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
  try {
    const rs = await expireRouteSessions(deps);
    if (rs.expired || rs.deleted) console.log(JSON.stringify({ job: "route_sessions", ...rs }));
  } catch (err) {
    console.error(JSON.stringify({ job: "route_sessions", error: (err as Error).message }));
  }
  if (sleepInterval > 0) {
    const sleepSpan = workerTracer.startSpan("worker.sleep_pass");
    try {
      const sp = await runSleepPass(
        { tx: deps.tx, teachers, embedder: deps.embedder },
        { intervalMinutes: sleepInterval },
      );
      sleepSpan.setAttribute("zgres.sleep_runs", sp.runs.length);
      let completedRuns = 0;
      for (const r of sp.runs) {
        if (r.status === "completed") completedRuns++;
        console.log(JSON.stringify({ job: "sleep_run", ...r }));
        if (smeEnabled && r.status === "completed") {
          try {
            const compaction = await runSmeCompaction(
              { tx: deps.tx, teacher: teachers.api ?? teachers.local, clickupAdapter },
              {
                tenant: r.tenant,
                actor: "worker:sme_compaction",
                role: process.env.ZG_DB_ROLE || undefined,
              },
              {
                sleepRunId: r.run_id,
                postDriftComments: process.env.ZG_CLICKUP_POST_DRIFT_COMMENTS === "true",
              },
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
      if (completedRuns > 0) {
        try {
          const cp = await createAuditCheckpoint(deps.tx, {
            actor: "zg-worker",
            role: process.env.ZG_DB_ROLE || undefined,
          });
          console.log(
            JSON.stringify({
              job: "audit_checkpoint",
              checkpoint_id: cp.id,
              tree_size: cp.tree_size,
              root_hash: cp.root_hash,
            }),
          );
        } catch (err) {
          console.error(JSON.stringify({ job: "audit_checkpoint", error: (err as Error).message }));
        }
      }
      sleepSpan.setStatus("OK");
    } catch (err) {
      sleepSpan.setStatus("ERROR", (err as Error).message);
      console.error(JSON.stringify({ job: "sleep", error: (err as Error).message }));
    } finally {
      sleepSpan.end();
    }
  }
  if (
    clickupAdapter &&
    clickupWorkspaceId &&
    clickupTenantId &&
    clickupSyncIntervalMin > 0 &&
    Date.now() - lastClickupSyncAtMs >= clickupSyncIntervalMin * 60_000
  ) {
    lastClickupSyncAtMs = Date.now();
    try {
      const synced = await pollClickUpDocs(
        { tx: deps.tx, embedder: deps.embedder, adapter: clickupAdapter },
        {
          tenant: clickupTenantId,
          actor: "worker:clickup_doc_sync",
          role: process.env.ZG_DB_ROLE || undefined,
        },
        { workspaceId: clickupWorkspaceId },
      );
      console.log(JSON.stringify({ job: "clickup_doc_sync", ...synced }));
    } catch (err) {
      console.error(JSON.stringify({ job: "clickup_doc_sync", error: (err as Error).message }));
    }
  }
  if (
    projectionAllowedHosts.length > 0 &&
    Date.now() - lastProjectionCheckAtMs >= projectionCheckMs
  ) {
    lastProjectionCheckAtMs = Date.now();
    try {
      const p = await runDueProjectionSyncs(deps, {
        allowedHosts: projectionAllowedHosts,
        role: process.env.ZG_DB_ROLE || undefined,
      });
      if (p.synced || p.failed) console.log(JSON.stringify({ job: "projection_sync", ...p }));
    } catch (err) {
      console.error(JSON.stringify({ job: "projection_sync", error: (err as Error).message }));
    }
  }
  if (!once && !stopping) await new Promise((r) => setTimeout(r, interval));
} while (!once && !stopping);
await pool.end();
