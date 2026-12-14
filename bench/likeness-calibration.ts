/**
 * Prints raw cosine and calibrated likeness for labelled pairs, so the 33%
 * gate can be checked against a real embedder. The lexical term uses the
 * same Postgres function as the gate. Env: ZG_EMBED_URL, DATABASE_URL.
 * Usage: node bench/likeness-calibration.ts
 */
import { calibratedLikeness } from "@zgres/core";
import { cosine, embedderFromEnv } from "@zgres/llm";
import pg from "pg";

const PAIRS: [label: string, a: string, b: string][] = [
  [
    "near-duplicate",
    "Recursive CTE cycle detection uses an array accumulator of visited note ids.",
    "Recursive CTE cycle detection uses an array accumulator of the visited note ids.",
  ],
  [
    "paraphrase",
    "Recursive CTE cycle detection uses an array accumulator of visited note ids.",
    "To stop a recursive query looping, keep the ids already visited in an array and skip them.",
  ],
  [
    "same topic, new fact",
    "Recursive CTE cycle detection uses an array accumulator of visited note ids.",
    "PostgreSQL 14 added a CYCLE clause to recursive CTEs that marks repeated rows.",
  ],
  [
    "same domain",
    "Recursive CTE cycle detection uses an array accumulator of visited note ids.",
    "pgvector HNSW indexes trade build time for faster approximate nearest-neighbour search.",
  ],
  [
    "contradiction",
    "PostgreSQL uses a process per connection and stores data on disk.",
    "PostgreSQL is fundamentally a single-threaded in-memory only database engine.",
  ],
  [
    "unrelated",
    "Recursive CTE cycle detection uses an array accumulator of visited note ids.",
    "Sourdough needs a long cold fermentation for an open crumb.",
  ],
];

const embedder = embedderFromEnv();
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
console.log(`embedder: ${embedder.model}\n`);
console.log("label                  cosine  lexical  likeness  gate(>0.33)");
for (const [label, a, b] of PAIRS) {
  const [va, vb] = await embedder.embed([a, b]);
  if (!va || !vb) throw new Error("no vectors");
  const cos = cosine(va, vb);
  const { rows } = await db.query<{ lex: number }>(
    "SELECT zg_lexical_coverage(to_tsvector('english', $1), to_tsvector('english', $2)) AS lex",
    [b, a],
  );
  const lex = rows[0]?.lex ?? 0;
  const like = calibratedLikeness(cos, lex);
  console.log(
    `${label.padEnd(22)} ${cos.toFixed(4)}  ${lex.toFixed(3)}    ${like.toFixed(3)}     ${like > 0.33 ? "reinforce" : "new card"}`,
  );
}
await db.end();
