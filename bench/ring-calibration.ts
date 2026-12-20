/**
 * M8: ring migration under real citations (M7 open item "ring stability on
 * real models"; BACKLOG "SmolLM3 calibration").
 *
 * The M7 exit test (db/tests/rings.test.ts) feeds the rings job a seeded
 * simulation: the same 15 notes are cited every cycle. Here the citations
 * come from the real pipeline instead: POST /v1/memories/ingest for the
 * recall-live corpus, then each cycle a skewed question mix through
 * POST /v1/memories/recall (hot questions every cycle, warm every 2nd, cold
 * every 4th), the touch worker (applyPendingTouches, doc 02 Query C), and the
 * `contradictions` + `rings` sleep jobs in their default order. contradictions
 * must run first: an uncited answer raises an `anchor:cite_retrieved_nodes`
 * friction flag on a context note, and an unprocessed flag blocks that note's
 * promotion to core until contradictions closes it. With ZG_CHAT_URL set the citations are whatever SmolLM3
 * emits; without it the stub chat cites the first three context notes.
 *
 * Recall never reads the ring, so the per-cycle signals the rings job reads
 * (touch_count, cited_count, last_cited_at, edge weights) do not depend on
 * earlier ring moves. The bench snapshots them after every cycle and then
 * replays them through the same SQL rings job under other thresholds
 * (--sweep), which calibrates ring_core_min_citations and
 * ring_connective_min_touches without asking the model again.
 *
 * Writes to system_config (thresholds, and the ground-truth floor unless
 * --floor): run it on a scratch database only.
 *
 * Usage:
 *   DATABASE_URL=<superuser, scratch db> [ZG_EMBED_URL=... ZG_CHAT_URL=...] \
 *     node bench/ring-calibration.ts [--cycles 8] [--json out.json] [--floor] [--no-sweep]
 *       [--fixed] [--path-weight 0.5] [--bypass 5] [--core-sweep]
 *       [--dataset musique.jsonl [--limit 30] [--hops 2,3,4]] [--floor-sweep]
 *
 * --dataset (BACKLOG P1 4) swaps the 26-note recall-live corpus for a MuSiQue
 * set (bench/musique-loader.ts): every paragraph of the sampled questions,
 * supporting and distractor, goes through POST /v1/memories/ingest, so the
 * ring floor sees the edges real ingest builds (the loader's entity edges are
 * not inserted). The sampled questions are split in thirds: the first third is
 * asked every cycle (hot), the second every 2nd, the last every 4th. A
 * question's supporting paragraphs are its needed notes; every other paragraph
 * is a distractor, so the promotion precision below is measured on a corpus
 * whose distractors share titles and entities with the needed notes.
 *
 * --floor-sweep replays the recorded signals over the edge floor (fixed, then
 * adaptive at ring_floor_min_sample 20 / 50 / 100, then adaptive with
 * ring_connective_min_edges 0) x cited bypass 0 / 5, with the other
 * thresholds at their defaults. It can be combined with
 * --core-sweep: both grids then replay the same live pass.
 *
 * The adaptive ring edge floor (ADR-0001 D28) is on by default (0037);
 * --fixed turns it off for the run (the fixed ring_edge_floor_weight). Each
 * replay first hides the tenant's earlier floor history (stats.rings.floor on
 * its sleep_runs rows), so the adaptive floor steps down from the fixed floor
 * again, as it did in the live run.
 *
 * Citation routes (ADR-0001 D29, migration 0038): the touch worker always
 * records path_cited_count; --path-weight sets ring_core_path_citation_weight
 * and --bypass sets ring_connective_cited_bypass for the live run (default:
 * the install values, both 0 = off). --core-sweep replays the recorded
 * signals over path weight 0 / 0.5 / 1 x bypass 0 / 3 / 5 x
 * ring_core_min_citations 4 / 5, with the other exterior -> connective
 * thresholds at their defaults.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { chatFromEnv, embedderFromEnv } from "@zgres/llm";
import { applyPendingTouches, poolTx, runSleepRun, type TxRunner } from "@zgres/store";
import pg from "pg";
import { loadEvalDataset } from "./musique-loader.ts";
import { CORPUS, parseSse, QUERIES } from "./recall-live.ts";

type Ring = "core" | "connective" | "exterior";

/** How often each recall-live question is asked: 1 = every cycle, 2 = every 2nd, ... */
const EVERY: Record<string, number> = {
  "How long are audit logs retained?": 1,
  "Who signs off on a 2,000 dollar vendor payment?": 1,
  "In which city does the ledger service run?": 1,
  kestrel: 2,
  "What number do I call when the event ingest pipeline breaks?": 2,
  "Which Node.js version does the mobile API use?": 2,
  "What do I do when the nightly report export falls over?": 4,
  "Which data center runs the ledger service?": 4,
  "What is the boiling point of mercury?": 2,
  "Who won the 1998 football world cup?": 2,
};

const SWEEP_CITES = [1, 2, 3, 4, 5];
const SWEEP_TOUCHES = [2, 3];
const SWEEP_EDGES = [1, 0];
const DEFAULT_CITES = 5;
const DEFAULT_TOUCHES = 3;
const DEFAULT_EDGES = 1;
const SWEEP_PATH_WEIGHTS = [0, 0.5, 1];
const SWEEP_BYPASS = [0, 3, 5];
const SWEEP_CORE_CITES = [4, 5];
const SWEEP_FLOORS: Array<{ adaptive: number; minSample: number; edges: number }> = [
  { adaptive: 0, minSample: 20, edges: DEFAULT_EDGES },
  { adaptive: 1, minSample: 20, edges: DEFAULT_EDGES },
  { adaptive: 1, minSample: 50, edges: DEFAULT_EDGES },
  { adaptive: 1, minSample: 100, edges: DEFAULT_EDGES },
  // No linking-edge requirement on exterior -> connective: is the edge gate helping?
  { adaptive: 1, minSample: 20, edges: 0 },
];
const SWEEP_FLOOR_BYPASS = [0, 5];

interface ActiveQuery {
  kind: string;
  query: string;
  needs: string[];
  /** Asked every cycle (1), every 2nd (2), every 4th (4). */
  every: number;
}

interface NoteSignal {
  touch_count: number;
  cited_count: number;
  last_cited_at: string | null;
  path_cited_count: number;
  last_path_cited_at: string | null;
}

interface CycleSnapshot {
  notes: Map<string, NoteSignal>;
  edges: Map<string, number>;
}

interface RingCounts {
  core: number;
  connective: number;
  exterior: number;
}

interface CycleRow extends RingCounts {
  cycle: number;
  queries: number;
  answered: number;
  answered_with_citation: number;
  citations: number;
  promoted_out: number;
  promoted_core: number;
  demoted: number;
  held_floor: number;
  held_capacity: number;
  edge_floor: number;
  floor_mode: string;
}

const num = (v: unknown) => (typeof v === "number" ? v : 0);

async function setConfig(pool: pg.Pool, key: string, value: number): Promise<void> {
  const r = await pool.query("UPDATE system_config SET value_numeric = $2 WHERE key = $1", [
    key,
    value,
  ]);
  if (r.rowCount !== 1) throw new Error(`system_config key ${key} not found`);
}

async function getConfig(pool: pg.Pool, key: string): Promise<number> {
  const r = await pool.query<{ v: string }>(
    "SELECT value_numeric::text AS v FROM system_config WHERE key = $1",
    [key],
  );
  if (!r.rows[0]) throw new Error(`system_config key ${key} not found`);
  return Number(r.rows[0].v);
}

async function ringsOf(pool: pg.Pool, tenant: string): Promise<Map<string, Ring>> {
  const r = await pool.query<{ id: string; ring: Ring }>(
    "SELECT id::text, ring FROM atomic_notes WHERE tenant_id = $1 AND status = 'active'",
    [tenant],
  );
  return new Map(r.rows.map((x) => [x.id, x.ring]));
}

function countRings(rings: Map<string, Ring>): RingCounts {
  const c: RingCounts = { core: 0, connective: 0, exterior: 0 };
  for (const r of rings.values()) c[r]++;
  return c;
}

async function snapshot(pool: pg.Pool, tenant: string): Promise<CycleSnapshot> {
  const n = await pool.query<NoteSignal & { id: string }>(
    `SELECT id::text, touch_count, cited_count, last_cited_at::text AS last_cited_at,
            path_cited_count, last_path_cited_at::text AS last_path_cited_at
       FROM atomic_notes WHERE tenant_id = $1`,
    [tenant],
  );
  const e = await pool.query<{ id: string; w: string }>(
    "SELECT id::text, hebbian_weight::text AS w FROM memory_edges WHERE tenant_id = $1",
    [tenant],
  );
  return {
    notes: new Map(
      n.rows.map((r) => [
        r.id,
        {
          touch_count: r.touch_count,
          cited_count: r.cited_count,
          last_cited_at: r.last_cited_at,
          path_cited_count: r.path_cited_count,
          last_path_cited_at: r.last_path_cited_at,
        },
      ]),
    ),
    edges: new Map(e.rows.map((r) => [r.id, Number(r.w)])),
  };
}

async function runRings(workerTx: TxRunner, tenant: string): Promise<Record<string, unknown>> {
  const r = await runSleepRun(
    { tx: workerTx, teachers: {} },
    { tenant, actor: "bench:rings" },
    null,
    { trigger: "manual", jobs: ["contradictions", "rings"] },
  );
  return (r.stats.rings ?? {}) as Record<string, unknown>;
}

/** Puts the tenant's notes and edges back to a recorded state (superuser). */
async function restore(
  pool: pg.Pool,
  tenant: string,
  snap: CycleSnapshot,
  rings?: Map<string, Ring>,
): Promise<void> {
  const ids = [...snap.notes.keys()];
  const sig = ids.map((id) => snap.notes.get(id) as NoteSignal);
  await pool.query(
    `UPDATE atomic_notes n SET touch_count = s.t, cited_count = s.c, last_cited_at = s.l::timestamptz,
            path_cited_count = s.p, last_path_cited_at = s.pl::timestamptz
       FROM unnest($2::uuid[], $3::int[], $4::int[], $5::text[], $6::int[], $7::text[])
            AS s(id, t, c, l, p, pl)
      WHERE n.id = s.id AND n.tenant_id = $1`,
    [
      tenant,
      ids,
      sig.map((s) => s.touch_count),
      sig.map((s) => s.cited_count),
      sig.map((s) => s.last_cited_at),
      sig.map((s) => s.path_cited_count),
      sig.map((s) => s.last_path_cited_at),
    ],
  );
  if (rings) {
    const rIds = [...rings.keys()];
    await pool.query(
      `UPDATE atomic_notes n SET ring = s.r::memory_ring
         FROM unnest($2::uuid[], $3::text[]) AS s(id, r)
        WHERE n.id = s.id AND n.tenant_id = $1 AND n.ring IS DISTINCT FROM s.r::memory_ring`,
      [tenant, rIds, rIds.map((id) => rings.get(id))],
    );
  }
  // Edges that did not exist yet at this cycle sit at the weight floor (below any ring floor).
  const all = await pool.query<{ id: string }>(
    "SELECT id::text FROM memory_edges WHERE tenant_id = $1",
    [tenant],
  );
  const eIds = all.rows.map((r) => r.id);
  await pool.query(
    `UPDATE memory_edges e SET hebbian_weight = s.w
       FROM unnest($2::uuid[], $3::numeric[]) AS s(id, w)
      WHERE e.id = s.id AND e.tenant_id = $1`,
    [tenant, eIds, eIds.map((id) => snap.edges.get(id) ?? 0.05)],
  );
}

/** Hides earlier rings runs' floor from zg_ring_floor, so a replay restarts from the fixed floor. */
async function resetFloorHistory(pool: pg.Pool, tenant: string): Promise<void> {
  await pool.query(
    `UPDATE sleep_runs SET stats = stats #- '{rings,floor}'
      WHERE tenant_id = $1 AND stats -> 'rings' ? 'floor'`,
    [tenant],
  );
}

interface Outcome {
  adaptive: number;
  min_sample: number;
  path_weight: number;
  bypass: number;
  min_edges: number;
  min_citations: number;
  min_touches: number;
  final: RingCounts;
  first_core_cycle: number | null;
  core_keys: string[];
  core_precision: number;
  hot_in_core: number;
  promoted: number;
  promoted_needed: number;
  promoted_precision: number;
  moves_last_3_cycles: number;
  per_cycle: RingCounts[];
}

function score(
  rings: Map<string, Ring>,
  keyOf: Map<string, string>,
  needed: Set<string>,
  hot: Set<string>,
  initial: Map<string, Ring>,
) {
  // Notes that left exterior (to connective or core) during the run.
  const promotedKeys = [...rings.entries()]
    .filter(([id, r]) => r !== "exterior" && initial.get(id) === "exterior")
    .map(([id]) => keyOf.get(id) ?? id);
  const promotedNeeded = promotedKeys.filter((k) => needed.has(k)).length;
  const coreKeys = [...rings.entries()]
    .filter(([, r]) => r === "core")
    .map(([id]) => keyOf.get(id) ?? id)
    .sort();
  const useful = coreKeys.filter((k) => needed.has(k)).length;
  return {
    core_keys: coreKeys,
    core_precision: coreKeys.length ? Number((useful / coreKeys.length).toFixed(3)) : 0,
    hot_in_core: coreKeys.filter((k) => hot.has(k)).length,
    promoted: promotedKeys.length,
    promoted_needed: promotedNeeded,
    promoted_precision: promotedKeys.length
      ? Number((promotedNeeded / promotedKeys.length).toFixed(3))
      : 0,
  };
}

function moves(a: Map<string, Ring>, b: Map<string, Ring>): number {
  let n = 0;
  for (const [id, r] of b) if (a.get(id) !== r) n++;
  return n;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cycles: { type: "string" },
      json: { type: "string" },
      floor: { type: "boolean" },
      "no-sweep": { type: "boolean" },
      fixed: { type: "boolean" },
      "path-weight": { type: "string" },
      bypass: { type: "string" },
      "core-sweep": { type: "boolean" },
      "floor-sweep": { type: "boolean" },
      dataset: { type: "string" },
      limit: { type: "string" },
      hops: { type: "string" },
    },
  });
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is required (superuser, scratch database)");
  const cycles = Number(values.cycles ?? 8);

  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  const workerTx = poolTx(pool, { role: "zg_worker" });
  const embedder = embedderFromEnv();
  const chat = chatFromEnv();
  const tenant = randomUUID();
  const { token, entry } = newApiKey(tenant, "ring-calibration");
  const app = buildServer(
    {
      tx: poolTx(pool),
      embedder,
      chat,
      maxAnswerTokens: 256,
      authenticate: bearerAuth(parseApiKeys(entry)),
      dbRole: "zg_api",
    },
    { logger: false },
  );
  const auth = { authorization: `Bearer ${token}` };

  const saved = {
    floor: await getConfig(pool, "human_ground_truth_floor"),
    cites: await getConfig(pool, "ring_core_min_citations"),
    touches: await getConfig(pool, "ring_connective_min_touches"),
    edges: await getConfig(pool, "ring_connective_min_edges"),
    adaptive: await getConfig(pool, "ring_floor_adaptive"),
    pathWeight: await getConfig(pool, "ring_core_path_citation_weight"),
    bypass: await getConfig(pool, "ring_connective_cited_bypass"),
    minSample: await getConfig(pool, "ring_floor_min_sample"),
  };
  const liveBypass = values.bypass === undefined ? saved.bypass : Number(values.bypass);
  const livePathWeight =
    values["path-weight"] === undefined ? saved.pathWeight : Number(values["path-weight"]);
  try {
    if (!values.floor) await setConfig(pool, "human_ground_truth_floor", 0);
    await setConfig(pool, "ring_core_min_citations", DEFAULT_CITES);
    await setConfig(pool, "ring_connective_min_touches", DEFAULT_TOUCHES);
    await setConfig(pool, "ring_connective_min_edges", DEFAULT_EDGES);
    if (values.fixed) await setConfig(pool, "ring_floor_adaptive", 0);
    await setConfig(pool, "ring_core_path_citation_weight", livePathWeight);
    await setConfig(pool, "ring_connective_cited_bypass", liveBypass);

    // Corpus and question schedule: recall-live (default) or a MuSiQue set (--dataset).
    let corpus: Array<{ key: string; content: string; tags?: string[] }>;
    let active: ActiveQuery[];
    let datasetMeta: Record<string, unknown> | null = null;
    if (values.dataset) {
      const ds = loadEvalDataset(values.dataset, {
        limit: Number(values.limit ?? 30),
        hops: values.hops ? values.hops.split(",").map(Number) : undefined,
      });
      corpus = ds.docs.map((d) => ({ key: d.key, content: d.content }));
      const n = ds.queries.length;
      active = ds.queries.map((q, i) => ({
        kind: q.kind,
        query: q.question,
        needs: q.required_keys,
        every: i < n / 3 ? 1 : i < (2 * n) / 3 ? 2 : 4,
      }));
      datasetMeta = { name: ds.name, ...ds.meta };
    } else {
      corpus = Object.entries(CORPUS).map(([key, note]) => ({ key, ...note }));
      active = QUERIES.filter((q) => EVERY[q.query]).map((q) => ({
        kind: q.kind,
        query: q.query,
        needs: q.needs,
        every: EVERY[q.query] as number,
      }));
    }

    console.error(`tenant ${tenant}  embedder ${embedder.model}  chat ${chat.model}`);
    const keyOf = new Map<string, string>();
    let ingestEdges = 0;
    const skipped: Array<{ key: string; status: number }> = [];
    for (const note of corpus) {
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/ingest",
        headers: auth,
        payload: note.tags
          ? { content: note.content, initial_tags: note.tags }
          : { content: note.content },
      });
      if (r.statusCode !== 201) {
        // A dataset paragraph the ingest gate refuses is left out and reported; the
        // hand-built corpus must ingest whole.
        if (!values.dataset) throw new Error(`ingest ${note.key}: ${r.statusCode} ${r.body}`);
        skipped.push({ key: note.key, status: r.statusCode });
        continue;
      }
      const j = r.json() as { note_id: string; edges_created: unknown[] };
      keyOf.set(j.note_id, note.key);
      ingestEdges += j.edges_created.length;
      if (keyOf.size % 100 === 0) console.error(`ingested ${keyOf.size}/${corpus.length}`);
    }
    if (skipped.length) console.error(`ingest refused ${skipped.length}:`, skipped.slice(0, 10));
    const initialRings = await ringsOf(pool, tenant);
    const novelty = await pool.query<{ id: string; nd: string | null }>(
      "SELECT id::text, novelty_delta::text AS nd FROM atomic_notes WHERE tenant_id = $1",
      [tenant],
    );
    const noveltyOf = new Map(novelty.rows.map((r) => [r.id, r.nd === null ? null : Number(r.nd)]));
    const coreNovelty = 1 - (await getConfig(pool, "core_likeness_threshold"));
    console.error(
      `ingested ${keyOf.size} notes, ${ingestEdges} edges, rings`,
      countRings(initialRings),
    );

    const needed = new Set(active.flatMap((q) => q.needs));
    const hot = new Set(active.filter((q) => q.every === 1).flatMap((q) => q.needs));

    // Per note: retrieved (in context) and cited counts, from the recall stream.
    const retrievedBy = new Map<string, number>();
    const citedBy = new Map<string, number>();
    const live: CycleRow[] = [];
    const snaps: CycleSnapshot[] = [];
    const liveRings: Map<string, Ring>[] = [initialRings];
    const queryLog: Array<{
      cycle: number;
      kind: string;
      query: string;
      context: string[];
      cited: string[];
      finish: string;
      ms: number;
    }> = [];

    for (let cycle = 1; cycle <= cycles; cycle++) {
      const due = active.filter((q) => (cycle - 1) % q.every === 0);
      const row: CycleRow = {
        cycle,
        queries: due.length,
        answered: 0,
        answered_with_citation: 0,
        citations: 0,
        promoted_out: 0,
        promoted_core: 0,
        demoted: 0,
        held_floor: 0,
        held_capacity: 0,
        edge_floor: 0,
        floor_mode: "",
        core: 0,
        connective: 0,
        exterior: 0,
      };
      for (const q of due) {
        const t0 = performance.now();
        const r = await app.inject({
          method: "POST",
          url: "/v1/memories/recall",
          headers: auth,
          payload: { query: q.query },
        });
        const done = (parseSse(r.body).find(([e]) => e === "complete")?.[1] ?? {}) as {
          context_note_ids?: string[];
          citation_ids?: string[];
          finish_reason?: string;
        };
        const ctx = (done.context_note_ids ?? []).filter((id) => keyOf.has(id));
        const cited = (done.citation_ids ?? []).filter((id) => keyOf.has(id));
        const finish = done.finish_reason ?? "unknown";
        if (finish !== "no_context") {
          row.answered++;
          if ((done.citation_ids ?? []).length > 0) row.answered_with_citation++;
        }
        row.citations += cited.length;
        for (const id of ctx) retrievedBy.set(id, (retrievedBy.get(id) ?? 0) + 1);
        for (const id of cited) citedBy.set(id, (citedBy.get(id) ?? 0) + 1);
        const ms = Math.round(performance.now() - t0);
        queryLog.push({
          cycle,
          kind: q.kind,
          query: q.query,
          context: ctx.map((id) => keyOf.get(id) as string),
          cited: cited.map((id) => keyOf.get(id) as string),
          finish,
          ms,
        });
        console.error(
          `c${cycle} [${q.kind}] ${finish} ctx=${ctx.length} cited=${cited.map((id) => keyOf.get(id)).join(",") || "-"} ${ms}ms`,
        );
      }
      const touches = await applyPendingTouches({ tx: workerTx }, { actor: "bench:rings" });
      if (touches.failed > 0) throw new Error(`touch worker failed: ${JSON.stringify(touches)}`);
      snaps.push(await snapshot(pool, tenant));
      const st = await runRings(workerTx, tenant);
      row.promoted_out = num(st.exterior_to_connective);
      row.promoted_core = num(st.connective_to_core);
      row.demoted = num(st.core_to_connective);
      row.held_floor = num(st.promotion_floor_held);
      row.held_capacity = num(st.promotion_capacity_held);
      const fl = (st.floor ?? {}) as Record<string, unknown>;
      row.edge_floor = Number(fl.effective ?? 0);
      row.floor_mode = `${fl.mode ?? "?"}/${fl.reason ?? "?"}`;
      const rings = await ringsOf(pool, tenant);
      liveRings.push(rings);
      Object.assign(row, countRings(rings));
      live.push(row);
      console.error(
        `cycle ${cycle}: rings ${JSON.stringify(countRings(rings))} stats ${JSON.stringify(st)}`,
      );
    }

    const finalRings = liveRings[liveRings.length - 1] as Map<string, Ring>;
    const finalSnap = snaps[snaps.length - 1] as CycleSnapshot;
    const perNote = [...keyOf.entries()]
      .map(([id, key]) => ({
        key,
        needed: needed.has(key),
        hot: hot.has(key),
        retrieved: retrievedBy.get(id) ?? 0,
        cited_in_stream: citedBy.get(id) ?? 0,
        touch_count: finalSnap.notes.get(id)?.touch_count ?? 0,
        cited_count: finalSnap.notes.get(id)?.cited_count ?? 0,
        path_cited_count: finalSnap.notes.get(id)?.path_cited_count ?? 0,
        novelty_delta: noveltyOf.get(id) ?? null,
        novelty_ok: (noveltyOf.get(id) ?? 0) >= coreNovelty,
        linking_edges_ge_floor: 0,
        ring: finalRings.get(id) ?? "inactive",
      }))
      .sort(
        (a, b) =>
          b.cited_count - a.cited_count ||
          b.path_cited_count - a.path_cited_count ||
          b.touch_count - a.touch_count,
      );
    const strongEdges = await pool.query<{ id: string; n: number }>(
      `SELECT n.id::text, count(e.id)::int AS n FROM atomic_notes n
         LEFT JOIN memory_edges e ON (e.source_note_id = n.id OR e.target_note_id = n.id)
          AND e.hebbian_weight >= $2
          AND e.relation_type NOT IN ('contradicts', 'superseded_by', 'duplicate_of')
        WHERE n.tenant_id = $1 GROUP BY n.id`,
      [
        tenant,
        live[live.length - 1]?.edge_floor || (await getConfig(pool, "ring_edge_floor_weight")),
      ],
    );
    const strongOf = new Map(strongEdges.rows.map((r) => [keyOf.get(r.id), r.n]));
    for (const p of perNote) p.linking_edges_ge_floor = strongOf.get(p.key) ?? 0;

    const liveScore = score(finalRings, keyOf, needed, hot, initialRings);
    const lastMoves = liveRings
      .slice(-4)
      .reduce((s, r, i, arr) => (i === 0 ? 0 : s + moves(arr[i - 1] as Map<string, Ring>, r)), 0);
    const answered = live.reduce((s, r) => s + r.answered, 0);
    const answeredCited = live.reduce((s, r) => s + r.answered_with_citation, 0);

    // Replay the recorded signals through the rings job under other thresholds.
    const sweep: Outcome[] = [];
    const liveAdaptive = values.fixed ? 0 : saved.adaptive;
    const liveFloor = { adaptive: liveAdaptive, minSample: saved.minSample };
    const floorGrid = SWEEP_FLOORS.flatMap((f) =>
      SWEEP_FLOOR_BYPASS.map((bypass) => ({
        ...f,
        w: livePathWeight,
        bypass,
        touches: DEFAULT_TOUCHES,
        cites: DEFAULT_CITES,
      })),
    );
    const coreGrid = SWEEP_PATH_WEIGHTS.flatMap((w) =>
      SWEEP_BYPASS.flatMap((bypass) =>
        SWEEP_CORE_CITES.map((cites) => ({
          ...liveFloor,
          w,
          bypass,
          edges: DEFAULT_EDGES,
          touches: DEFAULT_TOUCHES,
          cites,
        })),
      ),
    );
    const thresholdGrid = SWEEP_EDGES.flatMap((edges) =>
      SWEEP_TOUCHES.flatMap((touches) =>
        SWEEP_CITES.map((cites) => ({
          ...liveFloor,
          w: livePathWeight,
          bypass: liveBypass,
          edges,
          touches,
          cites,
        })),
      ),
    );
    // --floor-sweep and --core-sweep can run on the same live pass; neither = the threshold sweep.
    const grid =
      values["floor-sweep"] || values["core-sweep"]
        ? [...(values["floor-sweep"] ? floorGrid : []), ...(values["core-sweep"] ? coreGrid : [])]
        : thresholdGrid;
    if (!values["no-sweep"]) {
      for (const g of grid) {
        const minEdges = g.edges;
        const minTouches = g.touches;
        const minCites = g.cites;
        await setConfig(pool, "ring_connective_min_edges", minEdges);
        await setConfig(pool, "ring_core_min_citations", minCites);
        await setConfig(pool, "ring_connective_min_touches", minTouches);
        await setConfig(pool, "ring_core_path_citation_weight", g.w);
        await setConfig(pool, "ring_connective_cited_bypass", g.bypass);
        await setConfig(pool, "ring_floor_adaptive", g.adaptive);
        await setConfig(pool, "ring_floor_min_sample", g.minSample);
        await resetFloorHistory(pool, tenant);
        await restore(
          pool,
          tenant,
          { notes: finalSnap.notes, edges: finalSnap.edges },
          initialRings,
        );
        const perCycle: RingCounts[] = [];
        const ringHistory: Map<string, Ring>[] = [initialRings];
        let firstCore: number | null = null;
        for (let i = 0; i < snaps.length; i++) {
          await restore(pool, tenant, snaps[i] as CycleSnapshot);
          await runRings(workerTx, tenant);
          const r = await ringsOf(pool, tenant);
          ringHistory.push(r);
          const c = countRings(r);
          perCycle.push(c);
          if (firstCore === null && c.core > 0) firstCore = i + 1;
        }
        const fin = ringHistory[ringHistory.length - 1] as Map<string, Ring>;
        const last = ringHistory
          .slice(-4)
          .reduce(
            (s, r, i, arr) => (i === 0 ? 0 : s + moves(arr[i - 1] as Map<string, Ring>, r)),
            0,
          );
        sweep.push({
          adaptive: g.adaptive,
          min_sample: g.minSample,
          path_weight: g.w,
          bypass: g.bypass,
          min_edges: minEdges,
          min_citations: minCites,
          min_touches: minTouches,
          final: countRings(fin),
          first_core_cycle: firstCore,
          ...score(fin, keyOf, needed, hot, initialRings),
          moves_last_3_cycles: last,
          per_cycle: perCycle,
        });
      }
    }

    const summary = {
      tenant,
      embedder: embedder.model,
      chat: chat.model,
      cycles,
      dataset: datasetMeta,
      ingest_refused: skipped.length,
      floor: values.floor ? "on" : "off",
      edge_floor: values.fixed ? "fixed" : "adaptive (install default)",
      floor_min_sample: saved.minSample,
      path_weight: livePathWeight,
      cited_bypass: liveBypass,
      edge_floor_by_cycle: live.map((r) => r.edge_floor),
      notes: keyOf.size,
      questions: active.length,
      ingest_edges: ingestEdges,
      needed_notes: needed.size,
      hot_notes: hot.size,
      core_capacity: Math.floor(keyOf.size * (await getConfig(pool, "core_capacity_alert_pct"))),
      novelty_gate: coreNovelty,
      queries: queryLog.length,
      answered,
      answered_with_citation: answeredCited,
      citation_rate: answered ? Number((answeredCited / answered).toFixed(3)) : 0,
      citations_per_answer: answered
        ? Number((live.reduce((s, r) => s + r.citations, 0) / answered).toFixed(2))
        : 0,
      live: {
        min_citations: DEFAULT_CITES,
        min_touches: DEFAULT_TOUCHES,
        min_edges: DEFAULT_EDGES,
        final: countRings(finalRings),
        first_core_cycle: live.find((r) => r.core > 0)?.cycle ?? null,
        ...liveScore,
        moves_last_3_cycles: lastMoves,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    console.log(
      "\ncycle  q  answered  cited  ext  conn  core  +conn  +core  held(floor/cap)  edge_floor",
    );
    for (const r of live)
      console.log(
        `${String(r.cycle).padStart(5)} ${String(r.queries).padStart(2)} ${String(r.answered).padStart(9)} ${String(r.answered_with_citation).padStart(6)} ${String(r.exterior).padStart(4)} ${String(r.connective).padStart(5)} ${String(r.core).padStart(5)} ${String(r.promoted_out).padStart(6)} ${String(r.promoted_core).padStart(6)}  ${r.held_floor}/${r.held_capacity}  ${r.edge_floor} ${r.floor_mode}`,
      );
    if (sweep.length) {
      console.log(
        "\nadapt sample path_w bypass edges touches cites  ext conn core  first_core  precision  hot_in_core  promoted(needed) prom_prec  moves_last3  core",
      );
      for (const s of sweep)
        console.log(
          `${String(s.adaptive).padStart(5)} ${String(s.min_sample).padStart(6)} ${String(s.path_weight).padStart(6)} ${String(s.bypass).padStart(6)} ${String(s.min_edges).padStart(5)} ${String(s.min_touches).padStart(7)} ${String(s.min_citations).padStart(5)}  ${String(s.final.exterior).padStart(3)} ${String(s.final.connective).padStart(4)} ${String(s.final.core).padStart(4)}  ${String(s.first_core_cycle ?? "-").padStart(10)}  ${String(s.core_precision).padStart(9)}  ${String(s.hot_in_core).padStart(11)}  ${`${s.promoted}(${s.promoted_needed})`.padStart(16)} ${String(s.promoted_precision).padStart(9)}  ${String(s.moves_last_3_cycles).padStart(11)}  ${s.core_keys.length > 12 ? `${s.core_keys.slice(0, 12).join(",")},...` : s.core_keys.join(",")}`,
        );
    }
    if (values.json)
      await writeFile(
        values.json,
        `${JSON.stringify({ summary, cycles: live, per_note: perNote, sweep, queries: queryLog }, null, 2)}\n`,
      );
  } finally {
    await setConfig(pool, "human_ground_truth_floor", saved.floor);
    await setConfig(pool, "ring_core_min_citations", saved.cites);
    await setConfig(pool, "ring_connective_min_touches", saved.touches);
    await setConfig(pool, "ring_connective_min_edges", saved.edges);
    await setConfig(pool, "ring_floor_adaptive", saved.adaptive);
    await setConfig(pool, "ring_core_path_citation_weight", saved.pathWeight);
    await setConfig(pool, "ring_connective_cited_bypass", saved.bypass);
    await setConfig(pool, "ring_floor_min_sample", saved.minSample);
    await app.close();
    await pool.end();
  }
}

if (import.meta.main) await main();
