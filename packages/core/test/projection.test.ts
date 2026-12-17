// ADR-0006 LFC-3: strict validation and bounded projection of external process graphs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRefundProcessGraph,
  estimateTokens,
  mapProjectionEdge,
  PROJECTION_LIMITS,
  ProjectionValidationError,
  parseProcessGraph,
  projectionRefPrefix,
  projectProcessGraph,
  stepId,
} from "../src/index.ts";

function project(opts?: Parameters<typeof buildRefundProcessGraph>[0]) {
  return projectProcessGraph(parseProcessGraph(buildRefundProcessGraph(opts)));
}

test("projects every node into one bounded card and maps edges", () => {
  const p = project();
  assert.equal(p.cards.length, 25 + 3 + 3);
  for (const c of p.cards) {
    assert.ok(c.content.length <= PROJECTION_LIMITS.maxCardChars, `${c.nodeId} card too long`);
    assert.ok(c.summary.length <= PROJECTION_LIMITS.maxCardSummaryChars);
    assert.ok(c.externalRefId.startsWith(p.refPrefix));
    assert.match(c.contentHash, /^[0-9a-f]{64}$/);
    assert.ok(c.tags.includes("lfc:projected"));
    assert.ok(c.tags.every((t) => t.startsWith("lfc:") || t.startsWith("ext:")));
  }
  const step = p.cards.find((c) => c.nodeId === stepId(5));
  assert.ok(step);
  assert.equal(step.procedural, true);
  assert.equal(step.lossy, true);
  assert.ok(!step.content.includes("Sub-step 2"), "card must not copy the upstream detail");
  assert.match(step.content, /hydrate it before executing/);
  const policy = p.cards.find((c) => c.nodeId === "policy-limit");
  assert.ok(policy);
  assert.equal(policy.procedural, false);
  assert.equal(policy.lossy, false);
  assert.ok(policy.tags.includes("ext:approval"));

  // 24 next + 25 part_of + 3 exception_of + governed_by + depends_on
  assert.equal(p.edges.length, 24 + 25 + 3 + 2);
  const next = p.edges.find((e) => e.sourceNodeId === stepId(2) && e.targetNodeId === stepId(1));
  assert.equal(next?.relation, "depends_on");

  // The projection is far smaller than the high-fidelity export.
  const raw = estimateTokens(JSON.stringify(buildRefundProcessGraph()));
  const cards = p.cards.reduce((s, c) => s + estimateTokens(c.content), 0);
  assert.ok(cards < raw * 0.25, `cards ${cards} tokens vs raw ${raw}`);
});

test("hashes are deterministic, ignore exported_at, and change for one mutated step only", () => {
  const a = project({ exportedAt: "2026-12-01T00:00:00Z" });
  const b = project({ exportedAt: "2026-12-17T00:00:00Z" });
  assert.equal(a.graphHash, b.graphHash);
  const m = project({ mutateStep: 9 });
  assert.notEqual(m.graphHash, a.graphHash);
  const changed = m.cards.filter(
    (c) => a.cards.find((x) => x.nodeId === c.nodeId)?.contentHash !== c.contentHash,
  );
  assert.deepEqual(
    changed.map((c) => c.nodeId),
    [stepId(9)],
  );
});

test("strict validation rejects untrusted shapes", () => {
  const bad = (mut: (g: Record<string, unknown>) => void, re: RegExp) => {
    const g = buildRefundProcessGraph();
    mut(g);
    assert.throws(
      () => parseProcessGraph(g),
      (e: unknown) => e instanceof ProjectionValidationError && re.test(e.message),
    );
  };
  const nodes = (g: Record<string, unknown>) => g.nodes as Record<string, unknown>[];
  bad((g) => {
    g.schema = "other";
  }, /schema/);
  bad((g) => {
    g.extra = 1;
  }, /extra: unknown key/);
  bad((g) => {
    (nodes(g)[0] as Record<string, unknown>).tier = 0;
  }, /nodes\[0\]\.tier: unknown key/);
  bad((g) => {
    (nodes(g)[0] as Record<string, unknown>).kind = "axiom";
  }, /kind/);
  bad((g) => {
    (nodes(g)[1] as Record<string, unknown>).uri = "javascript:alert(1)";
  }, /scheme/);
  bad((g) => {
    (nodes(g)[1] as Record<string, unknown>).uri = "https://u:p@x.test/a";
  }, /credentials/);
  bad((g) => {
    (nodes(g)[1] as Record<string, unknown>).title = "a\u0007b";
  }, /control/);
  bad((g) => {
    nodes(g).push({ ...(nodes(g)[0] as object) });
  }, /duplicate node id/);
  bad((g) => {
    (g.edges as unknown[]).push({ from: "process", to: "nope", type: "next" });
  }, /must reference a node id/);
  bad((g) => {
    (g.edges as unknown[]).push({ from: "process", to: "process", type: "next" });
  }, /self loops/);
  bad((g) => {
    (nodes(g)[0] as Record<string, unknown>).tags = ["Bad Tag!"];
  }, /tags\[0\]/);
  bad((g) => {
    (nodes(g)[2] as Record<string, unknown>).summary = "x".repeat(601);
  }, /at most 600/);
  assert.throws(() => parseProcessGraph(null), ProjectionValidationError);
});

test("ref prefix is unambiguous across graph ids", () => {
  assert.ok(!projectionRefPrefix("s", "a:b").startsWith(`${projectionRefPrefix("s", "a")}b`));
  assert.equal(
    mapProjectionEdge({ from: "x", to: "y", type: "contradicts" }).relation,
    "contradicts",
  );
  assert.deepEqual(mapProjectionEdge({ from: "x", to: "y", type: "exception_of" }), {
    source: "x",
    target: "y",
    relation: "refines",
  });
});
