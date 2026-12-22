import assert from "node:assert/strict";
import test from "node:test";
import {
  TRAVERSAL_WALK_MIN_SIM_RATIO,
  WALK_GATE_MIN_ANCHORS,
  walkGateKeeps,
} from "../src/recall.ts";

type Row = {
  id: string;
  seed: string;
  depth: number;
  relation_type: string | null;
  sim: number | null;
  tier: number;
};
// Walked rows hang off seed "a" unless `seed` says otherwise; anchors are their own seed.
const row = (id: string, depth: number, sim: number | null, extra: Partial<Row> = {}): Row => ({
  id,
  seed: depth === 0 ? id : "a",
  depth,
  relation_type: depth === 0 ? null : "extends",
  sim,
  tier: 2,
  ...extra,
});
const ids = (rows: Row[]) => rows.map((r) => r.id);

test("walkGateKeeps: where a seed's walk forks, the floor is the weakest anchor's cosine times the ratio", () => {
  // weakest anchor 0.5, ratio 0.85 -> floor 0.425; two notes at depth 1 = a fork
  const rows = [row("a1", 0, 0.6), row("a2", 0, 0.5), row("on", 1, 0.43), row("off", 1, 0.42)];
  assert.deepEqual(ids(walkGateKeeps(rows, 0.85)), ["a1", "a2", "on"]);
});

test("walkGateKeeps: a walked note alone at its depth under its seed is a chain step and passes", () => {
  const chain = [row("a", 0, 0.7), row("b", 1, 0.1), row("c", 2, 0.1), row("d", 3, 0.1)];
  assert.deepEqual(ids(walkGateKeeps(chain, 0.9)), ["a", "b", "c", "d"]);
  // Depth 1 forks (gated), depth 2 is a single step (kept).
  const mixed = [
    row("a", 0, 0.7),
    row("a2", 0, 0.8),
    row("b1", 1, 0.1),
    row("b2", 1, 0.68),
    row("c", 2, 0.1),
  ];
  assert.deepEqual(ids(walkGateKeeps(mixed, 0.9)), ["a", "a2", "b2", "c"]);
});

test("walkGateKeeps: parallel chains from different seeds are not a fork", () => {
  // bench:multihop q_3h_3: each seed walks one note; the true bridge (0.37) sits
  // below the floor (0.9 x 0.49) and must survive.
  const rows = [
    row("c3_a", 0, 0.74),
    row("c3_c", 0, 0.6),
    row("t8_a", 0, 0.49),
    row("c3_b", 1, 0.37, { seed: "c3_a" }),
    row("t8_b", 1, 0.46, { seed: "t8_a" }),
  ];
  assert.deepEqual(ids(walkGateKeeps(rows, 0.9)), ["c3_a", "c3_c", "t8_a", "c3_b", "t8_b"]);
});

test("walkGateKeeps: anchors always pass, even below the floor", () => {
  const rows = [row("a1", 0, 0.9), row("a2", 0, 0.1), row("w1", 2, 0.05), row("w2", 2, 0.05)];
  assert.deepEqual(ids(walkGateKeeps(rows, 0.85)), ["a1", "a2"]);
});

test("walkGateKeeps: a single-anchor lookup is never gated", () => {
  // "platypusmesh" -> its hub note; the facts behind it never restate the name.
  const rows = [row("hub", 0, 0.62), row("retries", 1, 0.05), row("backoff", 1, 0.04)];
  assert.deepEqual(ids(walkGateKeeps(rows, 0.9)), ["hub", "retries", "backoff"]);
  assert.equal(WALK_GATE_MIN_ANCHORS, 2);
});

test("walkGateKeeps: contradicts edges, Tier 0/1 notes and missing embeddings are exempt", () => {
  const rows = [
    row("a", 0, 0.7),
    row("a2", 0, 0.75),
    row("conflict", 1, 0.1, { relation_type: "contradicts" }),
    row("rule", 1, 0.1, { tier: 1 }),
    row("axiom", 1, 0.1, { tier: 0 }),
    row("noemb", 1, null),
    row("noise", 1, 0.1),
  ];
  assert.deepEqual(ids(walkGateKeeps(rows, 0.85)), [
    "a",
    "a2",
    "conflict",
    "rule",
    "axiom",
    "noemb",
  ]);
});

test("walkGateKeeps: ratio 0 or no anchor cosine means no gate", () => {
  const rows = [row("a", 0, 0.7), row("b", 0, 0.7), row("w1", 1, 0.0), row("w2", 1, 0.0)];
  assert.deepEqual(ids(walkGateKeeps(rows, 0)), ["a", "b", "w1", "w2"]);
  const lexicalOnly = [row("a", 0, null), row("b", 0, null), row("w1", 1, 0.0), row("w2", 1, 0.0)];
  assert.deepEqual(ids(walkGateKeeps(lexicalOnly, 0.85)), ["a", "b", "w1", "w2"]);
  assert.deepEqual(walkGateKeeps([]), []);
  assert.ok(TRAVERSAL_WALK_MIN_SIM_RATIO > 0.5 && TRAVERSAL_WALK_MIN_SIM_RATIO < 1);
});
