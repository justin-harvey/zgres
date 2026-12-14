import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TIER_RULES,
  defeasiblePriority,
  guardrailCode,
  nudgeIgnored,
  RELATION_TYPES,
  reinforceCited,
} from "../src/index.ts";

test("tier 2 decay halves weight in about 45 days (ADR-0001 D7)", () => {
  const t2 = DEFAULT_TIER_RULES.find((r) => r.tier === 2);
  assert.ok(t2);
  const remaining = Math.exp(-t2.decayRate * 45);
  assert.ok(remaining > 0.45 && remaining < 0.55, `got ${remaining}`);
});

test("tier 0 never decays", () => {
  assert.equal(defeasiblePriority(1, 1, 0, 10_000), 1);
});

test("reinforcement stays within [0.05, 1]", () => {
  let w = 0.5;
  for (let i = 0; i < 1000; i++) w = reinforceCited(w);
  assert.ok(w <= 1);
  w = 0.5;
  for (let i = 0; i < 1000; i++) w = nudgeIgnored(w);
  assert.equal(w, 0.05);
});

test("topical_association is an allowed relation type (ADR-0001 D2)", () => {
  assert.ok(RELATION_TYPES.includes("topical_association"));
});

test("guardrailCode reads ZG000 errors and ignores others", () => {
  assert.equal(
    guardrailCode({
      code: "ZG000",
      message: "ERR-T0-IMMUTABLE: Mutation prohibited by system guardrail",
    }),
    "ERR-T0-IMMUTABLE",
  );
  assert.equal(guardrailCode({ code: "ZG000", message: "ERR-GRACE: wait" }), "ERR-GRACE");
  assert.equal(guardrailCode({ code: "42501", message: "ERR-GRACE: wait" }), undefined);
  assert.equal(guardrailCode(new Error("boom")), undefined);
});
