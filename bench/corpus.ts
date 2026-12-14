/**
 * Synthetic recall corpus (BUILD-PLAN M3): N notes in clusters with seeded
 * embeddings and a seeded graph, in its own database so it never touches dev
 * data. Deterministic for a given seed (Postgres setseed + fixed ids).
 *
 * Usage: DATABASE_URL=postgres://postgres:...@127.0.0.1:5432/zettel_gress \
 *          node bench/corpus.ts [--notes 100000] [--clusters 1000] [--degree 6] [--seed 0.42]
 * Creates (or recreates) database zg_bench next to DATABASE_URL's database.
 */
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import pg from "pg";
import { migrate } from "../scripts/migrate.ts";

export const BENCH_DB = "zg_bench";
export const BENCH_TENANT = "beac0000-0000-4000-8000-000000000001";
/** Doc 04 Test Case 3 nodes, always present in the corpus. */
export const CYCLE = {
  a: "c7c1e000-0000-4000-8000-00000000000a",
  b: "c7c1e000-0000-4000-8000-00000000000b",
  c: "c7c1e000-0000-4000-8000-00000000000c",
};
/** Id of synthetic note i, matching the SQL md5('zg-bench-' || i)::uuid. */
export function benchNoteId(i: number): string {
  const h = createHash("md5").update(`zg-bench-${i}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function benchUrl(base: string): string {
  const u = new URL(base);
  u.pathname = `/${BENCH_DB}`;
  return u.toString();
}

async function main() {
  const { values } = parseArgs({
    options: {
      notes: { type: "string", default: "100000" },
      clusters: { type: "string", default: "1000" },
      degree: { type: "string", default: "6" },
      seed: { type: "string", default: "0.42" },
    },
  });
  const N = Number(values.notes);
  const C = Number(values.clusters);
  const degree = Number(values.degree);
  const seed = Number(values.seed);
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("DATABASE_URL is required (a superuser connection)");

  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${BENCH_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${BENCH_DB}`);
  await admin.end();
  const url = benchUrl(base);
  await migrate(url);

  const db = new pg.Client({ connectionString: url });
  await db.connect();
  const step = async (label: string, sql: string, params: unknown[] = []) => {
    const t = performance.now();
    const r = await db.query(sql, params);
    console.log(
      `${label}: ${((performance.now() - t) / 1000).toFixed(1)} s${r.rowCount != null ? ` (${r.rowCount} rows)` : ""}`,
    );
  };
  await db.query("SET maintenance_work_mem = '768MB'");
  await db.query("SET max_parallel_maintenance_workers = 6");
  await db.query("SELECT set_config('app.current_tenant_id', $1, false)", [BENCH_TENANT]);
  await db.query("SELECT set_config('app.current_actor_id', 'bench', false)");
  const hnsw = (
    await db.query<{ def: string }>(
      "SELECT pg_get_indexdef('idx_atomic_notes_embedding_hnsw'::regclass) AS def",
    )
  ).rows[0]?.def;
  if (!hnsw) throw new Error("HNSW index definition not found");
  await db.query("DROP INDEX idx_atomic_notes_embedding_hnsw");
  await db.query("SELECT setseed($1)", [seed]);

  await step(
    "centroids",
    `CREATE TEMP TABLE centroid AS
     SELECT c, array_agg(random()::float4 - 0.5 ORDER BY j) AS v
     FROM generate_series(0, $1 - 1) c, generate_series(1, 1024) j
     GROUP BY c`,
    [C],
  );
  await step(
    "vocabulary",
    `CREATE TEMP TABLE vocab AS
     SELECT w, (ARRAY['graph','edge','memory','vector','index','cycle','tenant','policy','query',
       'latency','weight','decay','anchor','ring','token','stream','note','cluster','tag','audit'])[1 + (w % 20)]
       || (w / 20)::text AS word
     FROM generate_series(0, 1999) w`,
  );
  await step(
    "notes",
    `INSERT INTO atomic_notes (id, tenant_id, content, ring, embedding)
     SELECT md5('zg-bench-' || i)::uuid, $2::uuid,
            'Note ' || i || ' on topic t' || (i % $1) || ': ' ||
              array_to_string(ARRAY(
                SELECT vw.a[1 + CASE WHEN k <= 6 THEN ((i % $1) * 7 + k * 13) % 2000
                                     ELSE (hashint4(i * 31 + k) & 2147483647) % 2000 END]
                FROM generate_series(1, 12) k ORDER BY k), ' ') || '.',
            (ARRAY['core','connective','connective','connective','connective',
                   'exterior','exterior','exterior','exterior','connective'])[1 + (i % 10)]::memory_ring,
            -- unnest, not c.v[j]: subscripting re-reads the whole array per element.
            ARRAY(SELECT x + (random()::float4 - 0.5) * 0.8
                  FROM unnest(c.v) WITH ORDINALITY u(x, j) ORDER BY j)::vector
     FROM generate_series(0, $3 - 1) i
     JOIN centroid c ON c.c = i % $1
     CROSS JOIN (SELECT array_agg(word ORDER BY w) AS a FROM vocab) vw`,
    [C, BENCH_TENANT, N],
  );
  await step(
    "edges",
    `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
     SELECT $2::uuid, md5('zg-bench-' || i)::uuid, md5('zg-bench-' || t)::uuid,
            (ARRAY['extends','exemplifies','depends_on','topical_association','topical_association',
                   'extends','contradicts','topical_association'])[1 + floor(random() * 8)::int],
            round((0.1 + random() * 0.85)::numeric, 4),
            'bench'
     FROM generate_series(0, $3 - 1) i
     CROSS JOIN LATERAL (
       SELECT CASE WHEN k <= $4 - 2
                   THEN (i % $1) + $1 * floor(random() * ($3 / $1))::int
                   ELSE floor(random() * $3)::int END AS t
       FROM generate_series(1, $4) k
     ) x
     WHERE x.t <> i
     ON CONFLICT DO NOTHING`,
    [C, BENCH_TENANT, N, degree],
  );
  // Doc 04 Test Case 3: an explicit closed loop A -> B -> C -> A.
  await db.query(
    `INSERT INTO atomic_notes (id, tenant_id, content, ring) VALUES
       ($1, $4, 'Cycle node A for Test Case 3.', 'core'),
       ($2, $4, 'Cycle node B for Test Case 3.', 'core'),
       ($3, $4, 'Cycle node C for Test Case 3.', 'core')`,
    [CYCLE.a, CYCLE.b, CYCLE.c, BENCH_TENANT],
  );
  await db.query(
    `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($4, $1, $2, 'extends', 0.9), ($4, $2, $3, 'extends', 0.9), ($4, $3, $1, 'extends', 0.9)`,
    [CYCLE.a, CYCLE.b, CYCLE.c, BENCH_TENANT],
  );
  try {
    await step("hnsw index", hnsw);
  } catch (err) {
    // 53100: not enough shared memory for a parallel build (small /dev/shm).
    if ((err as { code?: string }).code !== "53100") throw err;
    console.log("hnsw index: shared memory too small for a parallel build, building serially");
    await db.query("SET max_parallel_maintenance_workers = 0");
    await step("hnsw index (serial)", hnsw);
  }
  await step("analyze", "ANALYZE");
  const stats = (
    await db.query(
      `SELECT (SELECT count(*) FROM atomic_notes) AS notes,
              (SELECT count(*) FROM memory_edges) AS edges,
              pg_size_pretty(pg_database_size(current_database())) AS size`,
    )
  ).rows[0];
  console.log(JSON.stringify(stats));
  await db.end();
}

if (import.meta.main) await main();
