/**
 * BACKLOG P2 7 / 8: calibrates three similarity gates on a labelled set
 * (bench/data/likeness-pairs.ts over the demo corpus) with a real embedder.
 *
 * A. Clean-up (Flow D) perimeter clustering, `dedupeDistance` (spec 0.33
 *    cosine distance). Runs the real clusterByCosineDistance and contradiction
 *    checks; the survivor is the oldest note, as in runSmeCompaction when no
 *    note has priority or prevalence. A loser of another fact is a lost fact.
 *    Two scenarios: the 44 demo notes alone (the 11 of 44 report), and the
 *    demo notes plus every labelled variant.
 * B. Ingest likeness gate: calibrated likeness = 0.7 x normalised cosine
 *    (floor) + 0.3 x lexical coverage, reinforce when above
 *    `core_likeness_threshold`. Sweeps floor x threshold.
 * C. Recall similarity floor (`RECALL_MIN_SIMILARITY`): question cosine (with
 *    the query instruction) to the expected note vs the best note for
 *    near-miss and off-domain questions.
 *
 * Usage:
 *   DATABASE_URL=<migrated scratch db, for zg_lexical_coverage> \
 *   ZG_EMBED_URL=http://127.0.0.1:8081 node bench/likeness-calibration.ts [--json out.json]
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { RECALL_MIN_SIMILARITY } from "@zgres/core";
import { cosine, embedderFromEnv, embedQuery } from "@zgres/llm";
import {
  clusterByCosineDistance,
  cosineDistance,
  detectClusterContradiction,
  detectDeterministicContradiction,
} from "@zgres/sme";
import pg from "pg";
import { NOTES } from "../scripts/demo/corpus.ts";
import {
  CONTRADICTIONS,
  CORPUS_CONTRADICTIONS,
  CORPUS_DUPLICATES,
  NEW_FACTS,
  OFF_DOMAIN,
  RESTATEMENTS,
} from "./data/likeness-pairs.ts";
import { ANSWERABLE, ESCALATE, LOCKED } from "./sme-gate.ts";

const { values: args } = parseArgs({ options: { json: { type: "string" } } });

type Kind = "corpus" | "restatement" | "contradiction" | "new_fact";
interface Item {
  id: string;
  /** Fact identity: two items with the same fact may merge. */
  fact: string;
  /** For variants: the demo note they were written against. */
  of: string;
  kind: Kind;
  text: string;
  embedding: number[];
}

const dupOf = new Map(CORPUS_DUPLICATES.map(([a, b]) => [b, a]));
const contraOf = new Map(CORPUS_CONTRADICTIONS.map(([a, b]) => [b, a]));

const embedder = embedderFromEnv();
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

async function embedAll(texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 16)
    out.push(...(await embedder.embed(texts.slice(i, i + 16))));
  return out;
}

const raw: Omit<Item, "embedding">[] = [];
for (const [key, n] of Object.entries(NOTES)) {
  const fact = dupOf.get(key) ?? (contraOf.has(key) ? `contra:${key}` : key);
  raw.push({
    id: key,
    fact,
    of: dupOf.get(key) ?? contraOf.get(key) ?? key,
    kind: "corpus",
    text: n.content,
  });
}
const demoCount = raw.length;
for (const [i, v] of RESTATEMENTS.entries())
  raw.push({ id: `re${i}:${v.of}`, fact: v.of, of: v.of, kind: "restatement", text: v.text });
for (const [i, v] of CONTRADICTIONS.entries())
  raw.push({
    id: `co${i}:${v.of}`,
    fact: `contra${i}:${v.of}`,
    of: v.of,
    kind: "contradiction",
    text: v.text,
  });
for (const [i, v] of NEW_FACTS.entries())
  raw.push({
    id: `nf${i}:${v.of}`,
    fact: `new${i}:${v.of}`,
    of: v.of,
    kind: "new_fact",
    text: v.text,
  });
const vecs = await embedAll(raw.map((r) => r.text));
const items: Item[] = raw.map((r, i) => ({ ...r, embedding: vecs[i] as number[] }));
const byId = new Map(items.map((i) => [i.id, i]));
const demo = items.slice(0, demoCount);

console.log(`embedder: ${embedder.model}`);
console.log(
  `items: ${demoCount} demo notes, ${RESTATEMENTS.length} restatements, ${CONTRADICTIONS.length} contradictions, ${NEW_FACTS.length} new facts\n`,
);

// ---------------------------------------------------------------------------
// A. Clean-up clustering
// ---------------------------------------------------------------------------
type ContraMode = "negation" | "negation+numeric";
interface CleanupRow {
  scenario: string;
  distance: number;
  contra: ContraMode;
  survivor_link: boolean;
  clusters: number;
  correct_merges: number;
  wrong_merges: number;
  contradictions_merged: number;
  contradictions_flagged: number;
  lost: string[];
}

function isContradiction(a: Item, b: Item, mode: ContraMode): boolean {
  return mode === "negation+numeric"
    ? detectClusterContradiction(a.text, b.text)
    : detectDeterministicContradiction(a.text, b.text);
}

/** Mirrors runSmeCompaction step 2 (no teacher): flag contradictions, merge the rest. */
function simulateCleanup(
  scenario: string,
  pool: Item[],
  distance: number,
  contra: ContraMode,
  survivorLink: boolean,
): CleanupRow {
  const clusters = clusterByCosineDistance(pool, distance).filter((c) => c.length >= 2);
  const row: CleanupRow = {
    scenario,
    distance,
    contra,
    survivor_link: survivorLink,
    clusters: clusters.length,
    correct_merges: 0,
    wrong_merges: 0,
    contradictions_merged: 0,
    contradictions_flagged: 0,
    lost: [],
  };
  for (const cluster of clusters) {
    const survivor = cluster[0] as Item; // oldest: pool order is insertion order
    for (const other of cluster.slice(1)) {
      if (survivorLink && cosineDistance(survivor.embedding, other.embedding) > distance) continue;
      if (isContradiction(survivor, other, contra)) {
        row.contradictions_flagged++;
        continue;
      }
      if (other.fact === survivor.fact) row.correct_merges++;
      else {
        row.wrong_merges++;
        if (
          other.of === survivor.of &&
          (other.kind === "contradiction" || other.fact.startsWith("contra"))
        )
          row.contradictions_merged++;
        row.lost.push(`${other.id} -> ${survivor.id}`);
      }
    }
  }
  return row;
}

const DISTANCES = [0.05, 0.08, 0.1, 0.12, 0.14, 0.16, 0.18, 0.2, 0.22, 0.25, 0.28, 0.3, 0.33];
const cleanup: CleanupRow[] = [];
for (const [scenario, pool] of [
  ["demo44", demo],
  ["demo+variants", items],
] as const) {
  for (const contra of ["negation", "negation+numeric"] as const)
    for (const link of [false, true])
      for (const d of DISTANCES) cleanup.push(simulateCleanup(scenario, pool, d, contra, link));
}

// Pairwise distance distributions.
function pairDistances(pred: (a: Item, b: Item) => boolean, pool = items): number[] {
  const out: number[] = [];
  for (let i = 0; i < pool.length; i++)
    for (let j = i + 1; j < pool.length; j++) {
      const a = pool[i] as Item;
      const b = pool[j] as Item;
      if (pred(a, b)) out.push(cosineDistance(a.embedding, b.embedding));
    }
  return out.sort((x, y) => x - y);
}
const q = (xs: number[], p: number) =>
  xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? NaN;
const same = pairDistances((a, b) => a.fact === b.fact);
const contraPairs = pairDistances(
  (a, b) =>
    a.of === b.of &&
    a.fact !== b.fact &&
    (a.kind === "contradiction" ||
      b.kind === "contradiction" ||
      a.fact.startsWith("contra") ||
      b.fact.startsWith("contra")),
);
const newFactPairs = pairDistances(
  (a, b) => a.of === b.of && a.fact !== b.fact && (a.kind === "new_fact" || b.kind === "new_fact"),
);
const otherPairs = pairDistances((a, b) => a.of !== b.of);
const dist = {
  same_fact: {
    n: same.length,
    min: same[0],
    median: q(same, 0.5),
    p90: q(same, 0.9),
    max: same.at(-1),
  },
  contradiction: {
    n: contraPairs.length,
    min: contraPairs[0],
    median: q(contraPairs, 0.5),
    max: contraPairs.at(-1),
  },
  new_fact_same_topic: {
    n: newFactPairs.length,
    min: newFactPairs[0],
    median: q(newFactPairs, 0.5),
    max: newFactPairs.at(-1),
  },
  different_note: {
    n: otherPairs.length,
    min: otherPairs[0],
    p01: q(otherPairs, 0.01),
    median: q(otherPairs, 0.5),
  },
};
const f = (x: number | undefined) => (x === undefined || Number.isNaN(x) ? "  -  " : x.toFixed(3));
console.log("A. Clean-up clustering: pair cosine distance (1 - cos)");
for (const [k, v] of Object.entries(dist))
  console.log(
    `  ${k.padEnd(20)} n=${String(v.n).padStart(4)}  ${Object.entries(v)
      .filter(([kk]) => kk !== "n")
      .map(([kk, vv]) => `${kk} ${f(vv as number)}`)
      .join("  ")}`,
  );

console.log(
  "\n  scenario       contra            link  d     clusters  right  wrong  contra-merged  flagged",
);
for (const r of cleanup)
  console.log(
    `  ${r.scenario.padEnd(14)} ${r.contra.padEnd(17)} ${r.survivor_link ? "yes " : "no  "}  ${r.distance.toFixed(2)}  ${String(r.clusters).padStart(8)}  ${String(r.correct_merges).padStart(5)}  ${String(r.wrong_merges).padStart(5)}  ${String(r.contradictions_merged).padStart(13)}  ${String(r.contradictions_flagged).padStart(7)}`,
  );

// ---------------------------------------------------------------------------
// B. Ingest likeness gate
// ---------------------------------------------------------------------------
type PairClass = "restatement" | "contradiction" | "new_fact" | "nearest_other";
interface GatePair {
  cls: PairClass;
  existing: string;
  candidate: string;
  cos: number;
  lex: number;
}
async function lexical(candidate: string, existing: string): Promise<number> {
  const { rows } = await db.query<{ lex: number }>(
    "SELECT zg_lexical_coverage(to_tsvector('english', $1), to_tsvector('english', $2)) AS lex",
    [candidate, existing],
  );
  return Number(rows[0]?.lex ?? 0);
}
const gatePairs: GatePair[] = [];
async function addPair(cls: PairClass, ex: Item, cand: Item) {
  gatePairs.push({
    cls,
    existing: ex.id,
    candidate: cand.id,
    cos: cosine(ex.embedding, cand.embedding),
    lex: await lexical(cand.text, ex.text),
  });
}
for (const it of items) {
  if (it.kind === "corpus" && dupOf.has(it.id))
    await addPair("restatement", byId.get(dupOf.get(it.id) as string) as Item, it);
  if (it.kind === "corpus" && contraOf.has(it.id))
    await addPair("contradiction", byId.get(contraOf.get(it.id) as string) as Item, it);
  if (it.kind === "restatement") await addPair("restatement", byId.get(it.of) as Item, it);
  if (it.kind === "contradiction") await addPair("contradiction", byId.get(it.of) as Item, it);
  if (it.kind === "new_fact") await addPair("new_fact", byId.get(it.of) as Item, it);
  if (it.kind !== "corpus") {
    // Hardest different demo note for this candidate.
    let best: Item | null = null;
    let bestCos = -1;
    for (const d of demo) {
      if (d.of === it.of || d.fact === it.fact) continue;
      const c = cosine(d.embedding, it.embedding);
      if (c > bestCos) {
        bestCos = c;
        best = d;
      }
    }
    if (best) await addPair("nearest_other", best, it);
  }
}
function likeness(cos: number, lex: number, floor: number): number {
  const sem = Math.min(1, Math.max(0, (cos - floor) / (1 - floor)));
  return Math.round((0.7 * sem + 0.3 * Math.min(1, Math.max(0, lex))) * 1000) / 1000;
}
interface GateRow {
  floor: number;
  threshold: number;
  restatement: number;
  contradiction: number;
  new_fact: number;
  nearest_other: number;
  youden: number;
}
const gateRows: GateRow[] = [];
const count = (cls: PairClass) => gatePairs.filter((p) => p.cls === cls).length;
for (let floor = 0.5; floor <= 0.851; floor += 0.05)
  for (let t = 0.2; t <= 0.701; t += 0.05) {
    const rate = (cls: PairClass) =>
      gatePairs.filter((p) => p.cls === cls && likeness(p.cos, p.lex, floor) > t).length /
      count(cls);
    const row: GateRow = {
      floor: Number(floor.toFixed(2)),
      threshold: Number(t.toFixed(2)),
      restatement: rate("restatement"),
      contradiction: rate("contradiction"),
      new_fact: rate("new_fact"),
      nearest_other: rate("nearest_other"),
      youden: 0,
    };
    const neg =
      (row.contradiction * count("contradiction") +
        row.new_fact * count("new_fact") +
        row.nearest_other * count("nearest_other")) /
      (count("contradiction") + count("new_fact") + count("nearest_other"));
    row.youden = row.restatement - neg;
    gateRows.push(row);
  }
const cosBy = (cls: PairClass) =>
  gatePairs
    .filter((p) => p.cls === cls)
    .map((p) => p.cos)
    .sort((a, b) => a - b);
console.log("\nB. Ingest likeness gate: raw cosine by class (existing note vs candidate)");
for (const cls of ["restatement", "contradiction", "new_fact", "nearest_other"] as const) {
  const xs = cosBy(cls);
  console.log(
    `  ${cls.padEnd(14)} n=${String(xs.length).padStart(3)}  min ${f(xs[0])}  median ${f(q(xs, 0.5))}  max ${f(xs.at(-1))}`,
  );
}
const cur = gateRows.find((r) => r.floor === 0.5 && r.threshold === 0.35) as GateRow;
const at033 = (floor: number) => {
  const rate = (cls: PairClass) =>
    gatePairs.filter((p) => p.cls === cls && likeness(p.cos, p.lex, floor) > 0.33).length /
    count(cls);
  return {
    restatement: rate("restatement"),
    contradiction: rate("contradiction"),
    new_fact: rate("new_fact"),
    nearest_other: rate("nearest_other"),
  };
};
const pct = (x: number) => `${(x * 100).toFixed(0).padStart(3)}%`;
const today = at033(0.5);
console.log(
  `  today (floor 0.50, threshold 0.33): reinforce restatement ${pct(today.restatement)}  contradiction ${pct(today.contradiction)}  new fact ${pct(today.new_fact)}  nearest other ${pct(today.nearest_other)}`,
);
void cur;
console.log("\n  top floor x threshold by Youden (restatement rate - negative rate):");
console.log("  floor  thr   restate  contra  newfact  nearest  youden");
for (const r of [...gateRows]
  .sort((a, b) => b.youden - a.youden || a.contradiction - b.contradiction)
  .slice(0, 12))
  console.log(
    `  ${r.floor.toFixed(2)}   ${r.threshold.toFixed(2)}  ${pct(r.restatement)}     ${pct(r.contradiction)}    ${pct(r.new_fact)}     ${pct(r.nearest_other)}    ${r.youden.toFixed(3)}`,
  );

// ---------------------------------------------------------------------------
// C. Recall similarity floor
// ---------------------------------------------------------------------------
const noteVecs = new Map<string, number[]>(demo.map((d) => [d.id, d.embedding]));
const lockedVecs = await embedAll(Object.values(LOCKED).map((l) => l.content));
for (const [i, k] of Object.keys(LOCKED).entries()) noteVecs.set(k, lockedVecs[i] as number[]);
async function best(question: string, only?: string[]) {
  const qv = await embedQuery(embedder, question);
  let top = -1;
  let topId = "";
  for (const [id, v] of noteVecs) {
    if (only && !only.includes(id)) continue;
    const c = cosine(qv, v);
    if (c > top) {
      top = c;
      topId = id;
    }
  }
  return { cos: top, id: topId };
}
const relevant: number[] = [];
for (const a of ANSWERABLE) relevant.push((await best(a.q, a.expect)).cos);
const nearMiss: number[] = [];
for (const qn of ESCALATE) nearMiss.push((await best(qn)).cos);
const offDomain: { q: string; cos: number; id: string }[] = [];
for (const qn of OFF_DOMAIN) offDomain.push({ q: qn, ...(await best(qn)) });
relevant.sort((a, b) => a - b);
nearMiss.sort((a, b) => a - b);
const offCos = offDomain.map((o) => o.cos).sort((a, b) => a - b);
console.log("\nC. Recall floor: query cosine (query instruction on)");
console.log(
  `  relevant (expected note) n=${relevant.length}  min ${f(relevant[0])}  p10 ${f(q(relevant, 0.1))}  median ${f(q(relevant, 0.5))}`,
);
console.log(
  `  near-miss best note     n=${nearMiss.length}  min ${f(nearMiss[0])}  median ${f(q(nearMiss, 0.5))}  max ${f(nearMiss.at(-1))}`,
);
console.log(
  `  off-domain best note    n=${offCos.length}  min ${f(offCos[0])}  median ${f(q(offCos, 0.5))}  max ${f(offCos.at(-1))}`,
);
const floorRows: {
  floor: number;
  relevant_kept: number;
  near_miss_hit: number;
  off_domain_hit: number;
}[] = [];
for (let fl = 0.3; fl <= 0.651; fl += 0.025) {
  floorRows.push({
    floor: Number(fl.toFixed(3)),
    relevant_kept: relevant.filter((c) => c >= fl).length / relevant.length,
    near_miss_hit: nearMiss.filter((c) => c >= fl).length / nearMiss.length,
    off_domain_hit: offCos.filter((c) => c >= fl).length / offCos.length,
  });
}
console.log(
  `  floor   relevant kept  near-miss with a hit  off-domain with a hit   (today ${RECALL_MIN_SIMILARITY})`,
);
for (const r of floorRows)
  console.log(
    `  ${r.floor.toFixed(3)}   ${pct(r.relevant_kept)}           ${pct(r.near_miss_hit)}                  ${pct(r.off_domain_hit)}`,
  );
console.log("  off-domain hardest:");
for (const o of [...offDomain].sort((a, b) => b.cos - a.cos).slice(0, 4))
  console.log(`    ${o.cos.toFixed(3)}  ${o.q}  -> ${o.id}`);

await db.end();
if (args.json) {
  await writeFile(
    args.json,
    `${JSON.stringify(
      {
        embedder: embedder.model,
        counts: {
          demo: demoCount,
          restatements: RESTATEMENTS.length,
          contradictions: CONTRADICTIONS.length,
          new_facts: NEW_FACTS.length,
        },
        cleanup: { distances: dist, rows: cleanup },
        ingest_gate: { pairs: gatePairs, today, rows: gateRows },
        recall_floor: { relevant, near_miss: nearMiss, off_domain: offDomain, rows: floorRows },
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\nwrote ${args.json}`);
}
