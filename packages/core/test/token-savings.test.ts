import assert from "node:assert/strict";
import { test } from "node:test";
import {
  distribution,
  percentile,
  reduction,
  scoreRules,
  TOKEN_SAVINGS_TARGETS,
  wireTokens,
} from "../src/index.ts";

test("percentile uses nearest rank like percentile_disc", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentile([4, 3, 2, 1], 0.95), 4);
  const xs = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.equal(percentile(xs, 0.95), 19);
  assert.throws(() => percentile([1], 2), RangeError);
});

test("distribution and reduction", () => {
  const d = distribution([10, 20, 30]);
  assert.deepEqual(d, { n: 3, p50: 20, p95: 30, mean: 20, total: 60 });
  assert.equal(reduction(1000, 250), 0.75);
  assert.equal(reduction(0, 5), 0);
  assert.equal(reduction(100, 150), -0.5);
});

test("wireTokens counts the JSON an agent reads", () => {
  assert.equal(wireTokens(null), 0);
  assert.equal(wireTokens("abcd"), 1);
  assert.equal(wireTokens({ a: 1 }), Math.ceil('{"a":1}'.length / 4));
});

test("scoreRules: accuracy per query, F1 over pairs", () => {
  const everything = scoreRules([
    { expected: ["r1"], delivered: ["r1", "r2", "r3"] },
    { expected: [], delivered: ["r1", "r2", "r3"] },
  ]);
  assert.equal(everything.accuracy, 1);
  assert.equal(everything.recall, 1);
  assert.equal(everything.precision, 0.1667);
  assert.equal(everything.rule_queries, 1);

  const targeted = scoreRules([
    { expected: ["r1"], delivered: ["r1"] },
    { expected: ["r2", "r3"], delivered: ["r2"] },
    { expected: [], delivered: [] },
  ]);
  assert.equal(targeted.accuracy, 0.5);
  assert.equal(targeted.precision, 1);
  assert.equal(targeted.recall, 0.6667);
  assert.equal(targeted.f1, 0.8);

  assert.deepEqual(scoreRules([]), {
    rule_queries: 0,
    accuracy: null,
    precision: null,
    recall: null,
    f1: null,
  });
  assert.equal(TOKEN_SAVINGS_TARGETS.minReduction, 0.6);
});
