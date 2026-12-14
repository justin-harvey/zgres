import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assignRing,
  calibratedLikeness,
  normalizedSemanticSimilarity,
  provisionalEdgeWeight,
  reinforceCited,
  DEFAULT_CORE_LIKENESS_THRESHOLD as T,
} from "../src/index.ts";

test("cosine at or below the 0.50 cluster floor carries no semantic likeness", () => {
  assert.equal(normalizedSemanticSimilarity(0.5), 0);
  assert.ok(Math.abs(normalizedSemanticSimilarity(0.62) - 0.24) < 1e-12);
  assert.equal(normalizedSemanticSimilarity(-0.3), 0);
  assert.equal(normalizedSemanticSimilarity(1), 1);
});

test("calibrated likeness is 70% semantic + 30% lexical, rounded to 3 places", () => {
  assert.equal(calibratedLikeness(1, 1), 1);
  assert.equal(calibratedLikeness(0.5, 0), 0);
  assert.equal(calibratedLikeness(0.75, 0), 0.35);
  assert.equal(calibratedLikeness(0.5, 1), 0.3);
  assert.equal(calibratedLikeness(0.6, 0.5), 0.29);
});

test("typical raw cosine for loosely related text (0.55 to 0.65) stays under the gate", () => {
  for (const cos of [0.55, 0.6, 0.65]) {
    assert.ok(calibratedLikeness(cos, 0.2) <= T, `cos ${cos} -> ${calibratedLikeness(cos, 0.2)}`);
  }
});

test("lexical overlap alone can never trip the 0.33 gate", () => {
  assert.ok(calibratedLikeness(0.5, 1) <= T);
  assert.ok(calibratedLikeness(0.4, 1) <= T);
});

test("near-duplicates trip the gate", () => {
  assert.ok(calibratedLikeness(0.9, 0.8) > T);
  assert.ok(calibratedLikeness(0.74, 0.0) > T);
});

test("the gate is strict: likeness equal to the threshold passes into core", () => {
  assert.deepEqual(assignRing("core", { maxCoreLikeness: 0.33, threshold: 0.33 }), {
    ring: "core",
    action: "persisted_new",
  });
  assert.deepEqual(assignRing("core", { maxCoreLikeness: 0.331, threshold: 0.33 }), {
    ring: "connective",
    action: "hebbian_reinforce_existing",
  });
});

test("ring assignment: perimeter-first default, non-core hints are not gated", () => {
  const high = { maxCoreLikeness: 0.9, threshold: T };
  assert.equal(assignRing(undefined, high).ring, "exterior");
  assert.equal(assignRing("connective", high).ring, "connective");
  assert.equal(assignRing("exterior", high).action, "persisted_new");
});

test("before embedding, a core candidate waits in connective", () => {
  assert.deepEqual(assignRing("core", null), {
    ring: "connective",
    action: "persisted_pending_embedding",
  });
  assert.equal(assignRing(undefined, null).ring, "exterior");
});

test("provisional edge weights stay within [0.05, 0.5] and below a reinforced edge", () => {
  assert.equal(provisionalEdgeWeight(0.8841), 0.4421);
  assert.equal(provisionalEdgeWeight(0.01), 0.05);
  assert.equal(provisionalEdgeWeight(1), 0.5);
  assert.ok(reinforceCited(provisionalEdgeWeight(0.9)) > provisionalEdgeWeight(0.9));
});
