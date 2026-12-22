import assert from "node:assert/strict";
import test from "node:test";
import { anchorGateKeeps } from "../src/recall.ts";

type A = { id: string; vector_similarity: number | null };
const a = (id: string, vector_similarity: number | null): A => ({ id, vector_similarity });
const ids = (rows: A[]) => rows.map((r) => r.id);

test("anchorGateKeeps: drops anchors under ratio x the strongest anchor cosine", () => {
  // strongest 0.70, ratio 0.85 -> floor 0.595
  const rows = [a("top", 0.7), a("mid", 0.6), a("weak", 0.5)];
  assert.deepEqual(ids(anchorGateKeeps(rows, 0.85)), ["top", "mid"]);
});

test("anchorGateKeeps: the floor is relative to the strongest cosine, not the RRF top", () => {
  // RRF top (first) has 0.55, a later anchor 0.72 -> floor 0.612; first anchor always kept
  const rows = [a("rrfTop", 0.55), a("best", 0.72), a("weak", 0.5)];
  assert.deepEqual(ids(anchorGateKeeps(rows, 0.85)), ["rrfTop", "best"]);
});

test("anchorGateKeeps: lexical-only anchors (no cosine) always survive", () => {
  const rows = [a("top", 0.8), a("ident", null), a("weak", 0.4)];
  assert.deepEqual(ids(anchorGateKeeps(rows, 0.9)), ["top", "ident"]);
});

test("anchorGateKeeps: fewer than two cosines, or ratio 0, is a no-op", () => {
  assert.deepEqual(ids(anchorGateKeeps([a("x", 0.9), a("y", null)], 0.99)), ["x", "y"]);
  const rows = [a("top", 0.9), a("weak", 0.1)];
  assert.deepEqual(ids(anchorGateKeeps(rows, 0)), ["top", "weak"]);
  assert.deepEqual(ids(anchorGateKeeps([], 0.9)), []);
});
