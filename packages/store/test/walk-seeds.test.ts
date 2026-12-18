import assert from "node:assert/strict";
import test from "node:test";
import { TRAVERSAL_SEED_MIN_RATIO } from "@zgres/core";
import { walkSeeds } from "../src/recall.ts";

// RRF k = 60: rank 1 in both lists = 2/61, rank 1 in one list only = 1/61.
const both = (rank: number) => 2 / (60 + rank);
const one = (rank: number) => 1 / (60 + rank);

test("walkSeeds: single-retriever anchor under two-retriever anchors is not expanded", () => {
  const anchors = [
    { id: "a", rrf_score: both(1) },
    { id: "b", rrf_score: both(2) },
    { id: "weak", rrf_score: one(2) },
  ];
  assert.deepEqual(walkSeeds(anchors), ["a", "b"]);
});

test("walkSeeds: when no anchor is found by both retrievers, every anchor expands", () => {
  const anchors = [1, 2, 3].map((r) => ({ id: `s${r}`, rrf_score: one(r) }));
  assert.deepEqual(walkSeeds(anchors), ["s1", "s2", "s3"]);
});

test("walkSeeds: ratio 0 turns the gate off; empty and zero scores are safe", () => {
  const anchors = [
    { id: "a", rrf_score: both(1) },
    { id: "weak", rrf_score: one(3) },
  ];
  assert.deepEqual(walkSeeds(anchors, 0), ["a", "weak"]);
  assert.deepEqual(walkSeeds([]), []);
  assert.deepEqual(walkSeeds([{ id: "z", rrf_score: 0 }]), ["z"]);
  assert.ok(TRAVERSAL_SEED_MIN_RATIO > 0.5 && TRAVERSAL_SEED_MIN_RATIO < 0.95);
});
