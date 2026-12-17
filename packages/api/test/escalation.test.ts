import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateEscalationTrigger } from "../src/recall-run.ts";

test("evaluateEscalationTrigger covers all three triggers and priority order", () => {
  assert.equal(
    evaluateEscalationTrigger({ contradictions: 0, maxDepth: 2, ambiguous: false }),
    null,
  );
  assert.equal(
    evaluateEscalationTrigger({ contradictions: 1, maxDepth: 0, ambiguous: false }),
    "contradictions",
  );
  assert.equal(
    evaluateEscalationTrigger({ contradictions: 0, maxDepth: 3, ambiguous: false }),
    "max_hops",
  );
  assert.equal(
    evaluateEscalationTrigger({ contradictions: 0, maxDepth: 1, ambiguous: true }),
    "ambiguity",
  );
  // Priority: contradictions > max_hops > ambiguity.
  assert.equal(
    evaluateEscalationTrigger({ contradictions: 2, maxDepth: 3, ambiguous: true }),
    "contradictions",
  );
  assert.equal(
    evaluateEscalationTrigger({ contradictions: 0, maxDepth: 3, ambiguous: true }),
    "max_hops",
  );
});
