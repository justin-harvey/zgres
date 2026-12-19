import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildExternalHandoff,
  detectProceduralIntent,
  evaluateProceduralDetailRequired,
  explainHydration,
  type ProjectedCardMeta,
  type RecallNote,
} from "../src/index.ts";

const meta = (kind: string, over: Partial<ProjectedCardMeta> = {}): ProjectedCardMeta => ({
  source_id: "00000000-0000-4000-8000-0000000000aa",
  kind,
  node_id: `${kind}-1`,
  procedural: ["process", "step", "exception"].includes(kind),
  lossy: ["process", "step", "exception"].includes(kind),
  ...over,
});

function note(id: string, over: Partial<RecallNote> = {}): RecallNote {
  return {
    id,
    content: `note ${id}`,
    summary: null,
    ring: "exterior",
    tier: 2,
    depth: 0,
    weight: 1,
    relation_type: null,
    external_ref_id: null,
    source_uri: null,
    lfc: null,
    ...over,
  };
}

const card = (id: string, kind: string, over: Partial<RecallNote> = {}) =>
  note(id, {
    external_ref_id: `lfc:ops/refunds#${id}`,
    source_uri: `mcp://ops/refunds/${id}`,
    lfc: meta(kind, { node_id: id }),
    ...over,
  });

test("detectProceduralIntent separates doing from asking about", () => {
  for (const q of [
    "How do I process a refund over $500?",
    "walk me through the chargeback exception",
    "what are the steps to issue a refund",
    "refund procedure for EMEA",
    "what do we do when the card is expired",
  ])
    assert.equal(detectProceduralIntent(q), true, q);
  for (const q of [
    "who owns the refund approval?",
    "what is the refund limit",
    "which system holds refund records",
  ])
    assert.equal(detectProceduralIntent(q), false, q);
});

test("procedural_detail_required needs a procedural card unless the caller says so", () => {
  const local = [note("a")];
  const steps = [card("s9", "step")];
  assert.equal(evaluateProceduralDetailRequired("How do I refund?", local), false);
  assert.equal(evaluateProceduralDetailRequired("How do I refund?", steps), true);
  assert.equal(evaluateProceduralDetailRequired("who owns step 9?", steps), false);
  assert.equal(evaluateProceduralDetailRequired("who owns step 9?", steps, true), true);
  assert.equal(evaluateProceduralDetailRequired("How do I refund?", steps, false), false);
  // constitution notes never count
  assert.equal(
    evaluateProceduralDetailRequired("How do I refund?", [card("x", "step", { system: true })]),
    false,
  );
});

test("explainHydration: a step card asked about answers locally, executed goes upstream", () => {
  const notes = [card("s9", "step")];
  const asked = explainHydration({ notes, contradictions: 0, maxDepth: 0, ambiguous: false });
  assert.deepEqual(asked, { hint: "hydrate_local_notes", reasons: ["non_core"] });
  const exec = explainHydration({
    notes,
    contradictions: 0,
    maxDepth: 0,
    ambiguous: false,
    proceduralDetailRequired: true,
  });
  assert.equal(exec.hint, "hydrate_external_source");
  assert.deepEqual(exec.reasons, ["procedural_detail_required", "external_pointer"]);
});

test("explainHydration: complete policy card answers at index, lossy one goes upstream", () => {
  const complete = card("p1", "policy", { ring: "core", summary: "Refund limit" });
  const lossy = card("p2", "policy", { lfc: meta("policy", { lossy: true }) });
  assert.deepEqual(
    explainHydration({ notes: [complete], contradictions: 0, maxDepth: 0, ambiguous: false }),
    { hint: "sufficient_at_index", reasons: [] },
  );
  assert.deepEqual(
    explainHydration({ notes: [lossy], contradictions: 0, maxDepth: 0, ambiguous: false }),
    { hint: "hydrate_external_source", reasons: ["external_pointer"] },
  );
  // a non-projected external pointer keeps the LFC-2 behaviour
  assert.equal(
    explainHydration({
      notes: [note("e", { external_ref_id: "clickup:doc#1" })],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
    }).hint,
    "hydrate_external_source",
  );
  // contradictions and depth still win; reasons list all that apply
  const deepLossy = card("p3", "policy", { depth: 3, lfc: meta("policy", { lossy: true }) });
  assert.deepEqual(
    explainHydration({
      notes: [complete, deepLossy],
      contradictions: 1,
      maxDepth: 3,
      ambiguous: true,
    }).reasons,
    ["contradictions", "max_hops", "external_pointer"],
  );
});

test("max_hops routes upstream only when the depth-3 frontier holds a lossy/procedural card (LFC-5 a)", () => {
  const complete = card("p1", "policy", { lfc: meta("policy", { lossy: false }) });
  // depth 3 over plain local notes: nothing upstream to fetch
  assert.deepEqual(
    explainHydration({
      notes: [note("a", { ring: "core", tier: 0 }), note("b", { depth: 3 })],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
    }),
    { hint: "sufficient_at_index", reasons: [] },
  );
  // a complete policy card at depth 3 does not trigger max_hops
  assert.ok(
    !explainHydration({
      notes: [{ ...complete, depth: 3 }],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
    }).reasons.includes("max_hops"),
  );
  // a lossy card shallower than the frontier does not count as max_hops
  assert.deepEqual(
    explainHydration({
      notes: [card("s1", "step", { depth: 1 }), note("c", { depth: 3 })],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
    }).reasons,
    ["non_core"],
  );
  // a step card at depth 3 that is asked about, not executed, stands in for
  // its source (LFC-3 follow-up a): no max_hops, answered locally
  const deepStep = card("s3", "step", { depth: 3 });
  assert.ok(
    !explainHydration({
      notes: [note("a", { ring: "core", tier: 0 }), deepStep],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
    }).reasons.includes("max_hops"),
  );
  // the same step card when the query needs procedural detail does
  assert.ok(
    explainHydration({
      notes: [deepStep],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
      proceduralDetailRequired: true,
    }).reasons.includes("max_hops"),
  );
  // a lossy policy card at depth 3 does
  assert.ok(
    explainHydration({
      notes: [card("p3", "policy", { depth: 3, lfc: meta("policy", { lossy: true }) })],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
    }).reasons.includes("max_hops"),
  );
});

test("buildExternalHandoff picks at most 2 targets in rank order", () => {
  const notes = [
    card("proc", "process"),
    card("s1", "step", { depth: 1 }),
    card("s2", "step", { depth: 1 }),
    note("local", { depth: 1 }),
  ];
  const h = buildExternalHandoff({
    notes,
    hint: "hydrate_external_source",
    reasons: ["procedural_detail_required"],
    proceduralDetailRequired: true,
  });
  assert.ok(h);
  assert.equal(h.mode, "pointer");
  assert.deepEqual(
    h.targets.map((t) => t.note_id),
    ["proc", "s1"],
  );
  assert.ok(h.targets.every((t) => t.federable && t.reason === "procedural_detail_required"));
  assert.deepEqual(h.external_ref_ids, ["lfc:ops/refunds#proc", "lfc:ops/refunds#s1"]);
  assert.deepEqual(h.source_uris, ["mcp://ops/refunds/proc", "mcp://ops/refunds/s1"]);
  assert.deepEqual(h.conflict_note_ids, []);
  // max is capped at 2 even if a caller asks for more
  assert.equal(
    buildExternalHandoff({
      notes,
      hint: "hydrate_external_source",
      reasons: [],
      proceduralDetailRequired: true,
      max: 9,
    })?.targets.length,
    2,
  );
  assert.equal(buildExternalHandoff({ notes, hint: "hydrate_local_notes", reasons: [] }), null);
});

test("buildExternalHandoff targets both sides of a contradiction", () => {
  const a = card("pa", "policy", { lfc: meta("policy", { node_id: "pa" }) });
  const b = card("pb", "policy", {
    depth: 1,
    relation_type: "contradicts",
    parent_id: "pa",
    lfc: meta("policy", { node_id: "pb" }),
  });
  const plain = note("x", { depth: 1, relation_type: "contradicts", parent_id: "pa" });
  const h = buildExternalHandoff({
    notes: [a, b, plain],
    hint: "hydrate_external_source",
    reasons: ["contradictions"],
  });
  assert.ok(h);
  assert.deepEqual(h.conflict_note_ids, ["pa", "pb", "x"]);
  assert.deepEqual(
    h.targets.map((t) => [t.note_id, t.reason]),
    [
      ["pa", "contradictions"],
      ["pb", "contradictions"],
    ],
  );
  // pairs from the subgraph count even without a contradicts walk edge
  const h2 = buildExternalHandoff({
    notes: [note("l1"), note("l2")],
    hint: "hydrate_external_source",
    reasons: ["contradictions"],
    contradictionPairs: [["l1", "l2"]],
  });
  assert.deepEqual(h2?.conflict_note_ids, ["l1", "l2"]);
  assert.deepEqual(h2?.targets, []);
});
