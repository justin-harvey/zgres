/**
 * Time to first token (TTFT) and decode rate of the synthesis model on a
 * recall-shaped prompt (BUILD-PLAN M3 exit, ADR-0001 D11: measured and
 * recorded per hardware profile, not gated).
 *
 * Usage: ZG_CHAT_URL=http://127.0.0.1:8082 node bench/ttft.ts [--runs 5] [--budget 1200]
 */
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import { buildContext, type RecallNote, recallMessages } from "@zgres/core";
import { LlamaCppChat } from "@zgres/llm";

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    budget: { type: "string", default: "1200" },
    "max-tokens": { type: "string", default: "128" },
  },
});
const url = process.env.ZG_CHAT_URL;
if (!url) throw new Error("ZG_CHAT_URL is required");
const chat = new LlamaCppChat({ baseUrl: url, connectTimeoutMs: 300_000, idleTimeoutMs: 120_000 });

const facts = [
  "Recursive CTEs stop cycles by carrying the visited note ids in a path array and skipping any target already in it.",
  "The walk attenuates each hop by 0.85 times the edge's Hebbian weight and drops paths below 0.05.",
  "Only the top max_forks outgoing edges of each frontier note are followed, three by default and six at most.",
  "Tier 2 edges decay by about 1.5 percent a day, so an untouched edge loses half its weight in roughly 45 days.",
  "Notes enter the exterior ring unless a hint says otherwise; the 33 percent likeness gate guards the core ring.",
  "Edges of type superseded_by are never followed during recall, so stale facts do not resurface.",
  "Quarantined notes are invisible to recall until a reviewer restores them or the grace period ends.",
  "The context builder cites each note with a short bracketed number that maps back to the note's UUID.",
];
/** Notes for run r: the fact order rotates so every run's context differs right after the system prompt. */
const notesFor = (r: number): RecallNote[] =>
  Array.from({ length: 24 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    content: `${facts[(i + r) % facts.length]} (variant ${i}, run ${r})`,
    summary: null,
    ring: "core",
    tier: 2,
    depth: i < 3 ? 0 : 1 + (i % 3),
    weight: 1 - i / 30,
    relation_type: i < 3 ? null : "extends",
  }));
const question = "How does recall avoid infinite loops on cyclic edges?";
const context = buildContext(notesFor(0), Number(values.budget));

const rows: { ttft_ms: number; total_ms: number; pieces: number; pieces_per_s: number }[] = [];
for (let i = 0; i < Number(values.runs); i++) {
  // A fresh context per run, as in real recall: only the system prompt is cacheable.
  const msgs = recallMessages(question, buildContext(notesFor(i + 1), Number(values.budget)));
  const t0 = performance.now();
  let first = 0;
  let pieces = 0;
  let text = "";
  for await (const p of chat.stream(msgs, { maxTokens: Number(values["max-tokens"]) })) {
    if (!first) first = performance.now();
    pieces++;
    text += p;
  }
  const end = performance.now();
  rows.push({
    ttft_ms: Math.round(first - t0),
    total_ms: Math.round(end - t0),
    pieces,
    pieces_per_s: +(pieces / ((end - first) / 1000)).toFixed(1),
  });
  if (i === 0) console.error(`sample answer: ${text}`);
}
const sorted = rows.map((r) => r.ttft_ms).sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      model: chat.model,
      cpu: cpus()[0]?.model,
      logical_cpus: cpus().length,
      context_tokens_estimate: context.tokens,
      context_notes: context.refs.length,
      runs: rows,
      ttft_ms_median: sorted[Math.floor(sorted.length / 2)],
    },
    null,
    2,
  ),
);
