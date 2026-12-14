/**
 * M4 exit: touch processing adds no measurable p95 to recall (doc 04 Phase 3
 * "touch queue processes cleanly without degrading API response times").
 *
 * Drives the real API (Fastify inject, pooled connections as zg_api, stub
 * chat so the model does not drown the signal) on the 100k bench corpus in
 * alternating blocks:
 *   off: publishTouches = false, no worker
 *   pub: touches published, no worker (cost on the request path)
 *   on:  touches published, worker applying Query C every --worker-ms meanwhile
 * Also times the output gate alone on a 512-token answer.
 *
 * The worker changes edge weights in zg_bench; rebuild with `pnpm
 * bench:corpus` if later latency runs need the pristine corpus.
 *
 * Usage: DATABASE_URL=... node bench/touch-overhead.ts [--runs 300] [--blocks 4] [--worker-ms 1000] [--rate 5]
 */
import { parseArgs } from "node:util";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { type GateRule, OutputGate } from "@zgres/core";
import { StubChat, StubEmbedder } from "@zgres/llm";
import { applyPendingTouches, loadGateRules, poolTx } from "@zgres/store";
import pg from "pg";
import { migrate } from "../scripts/migrate.ts";
import { BENCH_TENANT, benchUrl } from "./corpus.ts";

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "300" },
    blocks: { type: "string", default: "4" },
    "worker-ms": { type: "string", default: "1000" },
    rate: { type: "string" },
  },
});
const runs = Number(values.runs);
const blocks = Number(values.blocks);
const workerMs = Number(values["worker-ms"]);
/** Recalls per second; unset runs them back to back (saturation). */
const rate = values.rate ? Number(values.rate) : null;
const base = process.env.DATABASE_URL;
if (!base) throw new Error("DATABASE_URL is required");
const url = benchUrl(base);
await migrate(url);

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] as number;
};
const summary = (xs: number[]) => ({
  runs: xs.length,
  p50: +pct(xs, 50).toFixed(2),
  p95: +pct(xs, 95).toFixed(2),
  p99: +pct(xs, 99).toFixed(2),
});

// Same vocabulary as bench/corpus.ts.
const STEMS = [
  "graph",
  "edge",
  "memory",
  "vector",
  "index",
  "cycle",
  "tenant",
  "policy",
  "query",
  "latency",
  "weight",
  "decay",
  "anchor",
  "ring",
  "token",
  "stream",
  "note",
  "cluster",
  "tag",
  "audit",
];
const word = (w: number) => `${STEMS[w % 20]}${Math.floor(w / 20)}`;
let seed = 7;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const query = () => `${word(Math.floor(rand() * 2000))} ${word(Math.floor(rand() * 2000))}`;

const pool = new pg.Pool({ connectionString: url, max: 8 });
const { token, entry } = newApiKey(BENCH_TENANT, "bench");
const authenticate = bearerAuth(parseApiKeys(entry));
const tx = poolTx(pool, { role: "zg_api" });
const mk = (publishTouches: boolean) =>
  buildServer(
    { tx, embedder: new StubEmbedder(), chat: new StubChat(), authenticate, publishTouches },
    { logger: false },
  );
type Mode = "off" | "pub" | "on";
const apps = { off: mk(false), pub: mk(true), on: mk(true) };

const dbMs: Record<Mode, number[]> = { off: [], pub: [], on: [] };
async function once(mode: Mode): Promise<{ server: number; wall: number }> {
  const t = performance.now();
  const r = await apps[mode].inject({
    method: "POST",
    url: "/v1/memories/recall",
    headers: { authorization: `Bearer ${token}` },
    payload: { query: query() },
  });
  const wall = performance.now() - t;
  const blocks = r.body.trim().split("\n\n");
  const trace = JSON.parse((blocks[0] ?? "").replace(/^event: traversal_trace\ndata: /, "")) as {
    execution_ms: number;
  };
  dbMs[mode].push(trace.execution_ms);
  const done = blocks.at(-1) ?? "";
  const data = JSON.parse(done.replace(/^event: complete\ndata: /, "")) as { total_ms: number };
  return { server: data.total_ms, wall };
}

const workerTx = poolTx(pool, { role: "zg_worker" });
let workerOn = false;
let applied = 0;
const workerLoop = async () => {
  while (workerOn) {
    const r = await applyPendingTouches({ tx: workerTx });
    applied += r.applied + r.abandoned;
    await new Promise((res) => setTimeout(res, workerMs));
  }
};

// Warm-up.
for (let i = 0; i < 30; i++) await once(i % 2 ? "on" : "off");

const res: Record<Mode, { server: number[]; wall: number[] }> = {
  off: { server: [], wall: [] },
  pub: { server: [], wall: [] },
  on: { server: [], wall: [] },
};
for (let b = 0; b < blocks; b++) {
  for (const mode of ["off", "pub", "on"] as const) {
    workerOn = mode === "on";
    const w = workerOn ? workerLoop() : Promise.resolve();
    for (let i = 0; i < runs / blocks; i++) {
      const r = await once(mode);
      res[mode].server.push(r.server);
      res[mode].wall.push(r.wall);
      if (rate) await new Promise((ok) => setTimeout(ok, Math.max(0, 1000 / rate - r.wall)));
    }
    workerOn = false;
    await w;
  }
}
// Drain what the last block queued.
for (;;) {
  const r = await applyPendingTouches({ tx: workerTx });
  applied += r.applied + r.abandoned;
  if (r.applied + r.abandoned === 0) break;
}

// The gate alone: 512 tokens of prose with citations, seeded rules.
const db = await pool.connect();
await db.query("BEGIN");
await db.query("SET LOCAL ROLE zg_api");
await db.query("SELECT set_config('app.current_tenant_id', $1, true)", [BENCH_TENANT]);
const rules: GateRule[] = await loadGateRules(db, []);
await db.query("ROLLBACK");
db.release();
const sentence = "The walk carries a path array of visited note ids and stops at the hop cap [1]. ";
const answer = sentence.repeat(Math.ceil((512 * 4) / sentence.length));
const pieces = answer.match(/\S+\s*/g) ?? [];
const refs = [1, 2, 3].map((ref) => ({ ref, id: `00000000-0000-4000-8000-00000000000${ref}` }));
const gateMs: number[] = [];
for (let i = 0; i < 200; i++) {
  const t = performance.now();
  const g = new OutputGate(rules, { refs });
  for (const p of pieces) g.push(p);
  g.flush();
  gateMs.push(performance.now() - t);
}

console.log(
  JSON.stringify(
    {
      corpus: "zg_bench",
      runs_per_mode: runs,
      blocks,
      worker_ms: workerMs,
      rate_per_s: rate ?? "saturated",
      recall_server_ms: {
        off: summary(res.off.server),
        pub: summary(res.pub.server),
        on: summary(res.on.server),
      },
      recall_wall_ms: {
        off: summary(res.off.wall),
        pub: summary(res.pub.wall),
        on: summary(res.on.wall),
      },
      recall_db_ms: { off: summary(dbMs.off), pub: summary(dbMs.pub), on: summary(dbMs.on) },
      touches_applied: applied,
      gate_512_tokens_ms: summary(gateMs),
      gate_rules: rules.length,
      gate_tokens: pieces.length,
    },
    null,
    2,
  ),
);
await pool.end();
