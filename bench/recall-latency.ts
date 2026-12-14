/**
 * Recall latency on the synthetic corpus (BUILD-PLAN M3 exit, ADR-0001 D11).
 * Runs as zg_api with the bench tenant set, so RLS is on, as in production.
 *
 * Gate: p95 DB traversal < 45 ms at 3 hops (doc 04 Test Case 3 asks < 100 ms).
 * Also reports Query A (hybrid search) and the Test Case 3 loop at max_hops 5.
 *
 * Usage: DATABASE_URL=... node bench/recall-latency.ts [--runs 500] [--json out.json]
 * (DATABASE_URL names any database on the server; the bench uses zg_bench.)
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { hybridSearch, traverse } from "@zgres/store";
import pg from "pg";
import { BENCH_TENANT, benchNoteId, benchUrl, CYCLE } from "./corpus.ts";

const GATE_MS = 45;

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] as number;
}
const summary = (xs: number[]) => ({
  runs: xs.length,
  p50: +pct(xs, 50).toFixed(2),
  p95: +pct(xs, 95).toFixed(2),
  p99: +pct(xs, 99).toFixed(2),
  max: +Math.max(...xs).toFixed(2),
});

/** Small deterministic PRNG (mulberry32) so seed sets repeat between runs. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function main() {
  const { values } = parseArgs({
    options: { runs: { type: "string", default: "500" }, json: { type: "string" } },
  });
  const runs = Number(values.runs);
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("DATABASE_URL is required");
  const db = new pg.Client({ connectionString: benchUrl(base) });
  await db.connect();
  const n = Number((await db.query("SELECT count(*) AS n FROM atomic_notes")).rows[0].n);
  const edges = Number((await db.query("SELECT count(*) AS n FROM memory_edges")).rows[0].n);
  const corpus = n - 22; // minus the 19 constitution notes and the 3 cycle nodes
  await db.query("BEGIN");
  await db.query("SET LOCAL ROLE zg_api");
  await db.query("SELECT set_config('app.current_tenant_id', $1, true)", [BENCH_TENANT]);
  const rand = rng(42);
  const pick = () => benchNoteId(Math.floor(rand() * corpus));

  const time = async (fn: () => Promise<unknown>) => {
    const t = performance.now();
    await fn();
    return performance.now() - t;
  };

  // Warm the caches the way a running server would be warm.
  for (let i = 0; i < 50; i++) await traverse(db, [pick(), pick(), pick()]);

  const results: Record<string, ReturnType<typeof summary> & { rows?: number }> = {};
  const walk = async (label: string, seeds: number, hops: number, forks: number) => {
    const xs: number[] = [];
    let rows = 0;
    for (let i = 0; i < runs; i++) {
      const s = Array.from({ length: seeds }, pick);
      xs.push(
        await time(async () => {
          rows += (await traverse(db, s, { maxHops: hops, maxForks: forks })).length;
        }),
      );
    }
    results[label] = { ...summary(xs), rows: Math.round(rows / runs) };
  };
  await walk("traverse_1seed_3hops_3forks", 1, 3, 3);
  await walk("traverse_3seeds_3hops_3forks", 3, 3, 3);
  await walk("traverse_3seeds_6hops_6forks", 3, 6, 6);

  const cyc: number[] = [];
  for (let i = 0; i < runs; i++)
    cyc.push(await time(() => traverse(db, [CYCLE.a], { maxHops: 5 })));
  const loop = await traverse(db, [CYCLE.a], { maxHops: 5 });
  results.test_case_3_cycle_max_hops_5 = { ...summary(cyc), rows: loop.length };

  // Query A: a stored note's own vector perturbed is a realistic query point.
  const hyb: number[] = [];
  for (let i = 0; i < Math.min(runs, 200); i++) {
    const id = pick();
    const r = await db.query<{ v: string; content: string }>(
      "SELECT embedding::text AS v, content FROM atomic_notes WHERE id = $1",
      [id],
    );
    const row = r.rows[0];
    if (!row) continue;
    const vec = JSON.parse(row.v) as number[];
    const words = row.content.split(/\s+/).slice(5, 9).join(" ");
    hyb.push(await time(() => hybridSearch(db, vec, words)));
  }
  results.hybrid_search_query_a = summary(hyb);
  await db.query("ROLLBACK");
  await db.end();

  const gate = results.traverse_3seeds_3hops_3forks?.p95 ?? Number.POSITIVE_INFINITY;
  const out = {
    corpus: { notes: n, edges },
    gate: {
      metric: "traverse_3seeds_3hops_3forks.p95",
      limit_ms: GATE_MS,
      value_ms: gate,
      pass: gate < GATE_MS,
    },
    results,
  };
  console.log(JSON.stringify(out, null, 2));
  if (values.json) await writeFile(values.json, `${JSON.stringify(out, null, 2)}\n`);
  if (loop.length !== 3) throw new Error(`Test Case 3 returned ${loop.length} rows, expected 3`);
  if (!out.gate.pass) process.exitCode = 1;
}

await main();
