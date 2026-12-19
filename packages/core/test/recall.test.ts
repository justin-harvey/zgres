import assert from "node:assert/strict";
import { test } from "node:test";
import {
  branchLabel,
  buildContext,
  buildIndex,
  buildQualifyingQuestion,
  type CandidateBranch,
  detectBranchAmbiguity,
  estimateTokens,
  evaluateHydrationHint,
  hasExternalPointer,
  hopWeight,
  noteSummary,
  packHydratedNotes,
  parseCitations,
  type RecallNote,
  recallMessages,
  rrfScore,
} from "../src/index.ts";

const note = (id: string, content: string, depth = 0): RecallNote => ({
  id,
  content,
  summary: null,
  ring: "core",
  tier: 2,
  depth,
  weight: 1,
  relation_type: depth ? "extends" : null,
});
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("RRF adds 1/(60+rank) per side that found the note", () => {
  assert.equal(rrfScore(1, 1), 2 / 61);
  assert.equal(rrfScore(null, 3), 1 / 63);
  assert.equal(rrfScore(null, null), 0);
  assert.ok(rrfScore(1, null) > rrfScore(2, null));
});

test("hop weight attenuates by 0.85 times the edge weight", () => {
  assert.ok(Math.abs(hopWeight(1, 0.5) - 0.425) < 1e-12);
  assert.ok(hopWeight(hopWeight(1, 0.5), 0.5) < 0.2);
});

test("context builder keeps order, numbers refs, and stays within budget", () => {
  const notes = [note(ID(1), "a".repeat(400)), note(ID(2), "b".repeat(400), 1)];
  const c = buildContext(notes, 1000);
  assert.deepEqual(
    c.refs.map((r) => r.ref),
    [1, 2],
  );
  assert.ok(c.text.startsWith("[1] (core ring, tier 2, anchor)\n"));
  assert.ok(c.text.includes("[2] (core ring, tier 2, hop 1 via extends)\n"));
  assert.equal(c.omitted, 0);
  assert.equal(c.truncated, null);
  assert.ok(c.tokens <= 1000);
  assert.ok(estimateTokens(c.text) <= c.tokens);
});

test("context builder cuts the note that overflows, then omits the rest", () => {
  const notes = [
    note(ID(1), "word ".repeat(200)),
    note(ID(2), "next ".repeat(400)),
    note(ID(3), "last"),
  ];
  const c = buildContext(notes, 400);
  assert.equal(c.refs.length, 2);
  assert.equal(c.truncated, ID(2));
  assert.equal(c.omitted, 1);
  assert.ok(c.tokens <= 400, `used ${c.tokens}`);
  assert.ok(estimateTokens(c.text) <= 400);
  assert.ok(c.text.endsWith("…"));
});

test("context builder skips a note rather than cut it to a sliver", () => {
  const c = buildContext([note(ID(1), "x".repeat(480)), note(ID(2), "y".repeat(800))], 150);
  assert.equal(c.refs.length, 1);
  assert.equal(c.truncated, null);
  assert.equal(c.omitted, 1);
});

test("zero notes or a tiny budget yield an empty context", () => {
  assert.deepEqual(buildContext([], 500).refs, []);
  const c = buildContext([note(ID(1), "z".repeat(4000))], 20);
  assert.equal(c.refs.length, 0);
  assert.equal(c.omitted, 1);
});

test("citations resolve refs and UUIDs in first-cited order, unknown ones dropped", () => {
  const refs = [
    { ref: 1, id: ID(1) },
    { ref: 2, id: ID(2) },
    { ref: 3, id: ID(3) },
  ];
  assert.deepEqual(parseCitations("Yes [2]. Also [1, 3] and [2] again, not [9].", refs), [
    ID(2),
    ID(1),
    ID(3),
  ]);
  assert.deepEqual(parseCitations(`See ${ID(3).toUpperCase()} then [1]`, refs), [ID(3), ID(1)]);
  assert.deepEqual(parseCitations(`Unknown ${ID(7)}`, refs), []);
  assert.deepEqual(parseCitations("no citations", refs), []);
});

test("prompt puts the context and the question in the user turn", () => {
  const c = buildContext([note(ID(1), "Cycles are stopped by a path array.")], 500);
  const [sys, user] = recallMessages("How are cycles stopped?", c);
  assert.equal(sys?.role, "system");
  assert.match(sys?.content ?? "", /Cite every claim/);
  assert.ok(user?.content.includes("[1] (core ring"));
  assert.ok(user?.content.endsWith("Question: How are cycles stopped?"));
});

const branch = (n: number, score: number, label = `Branch ${n}`): CandidateBranch => ({
  branch_id: ID(n),
  edge_id: ID(100 + n),
  relation_type: "extends",
  label,
  score,
});

test("detectBranchAmbiguity flags close top branches and respects margin = 0", () => {
  assert.equal(detectBranchAmbiguity([branch(1, 0.85), branch(2, 0.8)], 0.12), 0.05);
  assert.equal(detectBranchAmbiguity([branch(1, 0.85), branch(2, 0.73)], 0.12), null);
  assert.equal(detectBranchAmbiguity([branch(1, 0.85), branch(2, 0.5)], 0.12), null);
  assert.equal(detectBranchAmbiguity([branch(1, 0.85), branch(2, 0.85)], 0), null);
  assert.equal(detectBranchAmbiguity([branch(1, 0.85)], 0.12), null);
});

test("branchLabel prefers summary and otherwise uses first sentence or truncated text", () => {
  assert.equal(branchLabel("Full body here.", "Short summary"), "Short summary");
  assert.equal(
    branchLabel("First sentence ends here. Second sentence is ignored.", null),
    "First sentence ends here.",
  );
  const long = "word ".repeat(30).trim();
  const lbl = branchLabel(long, null);
  assert.ok(lbl.length <= 80);
  assert.ok(lbl.endsWith("…"));
});

test("buildQualifyingQuestion uses hub routing_prompt or lists candidate labels", () => {
  const b = [branch(1, 0.88, "SQL CTE guard"), branch(2, 0.83, "App-level visited set")];
  assert.equal(
    buildQualifyingQuestion("Are you targeting SQL or application code?", b),
    "Are you targeting SQL or application code?",
  );
  const auto2 = buildQualifyingQuestion(null, b);
  assert.ok(auto2.includes('"SQL CTE guard" or "App-level visited set"'));
  const auto3 = buildQualifyingQuestion("   ", [...b, branch(3, 0.81, "Graph index")]);
  assert.ok(auto3.includes('"SQL CTE guard", "App-level visited set", or "Graph index"'));
});

test("noteSummary uses caller-supplied summary verbatim and falls back deterministically when null", () => {
  const longExplicit =
    "Explicit caller summary that is deliberately longer than eighty characters to verify verbatim return.";
  assert.equal(noteSummary("Full body ignored.", longExplicit), longExplicit);
  assert.equal(
    noteSummary("First sentence ends here. Second sentence is excluded.", null),
    "First sentence ends here.",
  );
  assert.equal(noteSummary("   ", null), "");
  const fallback = noteSummary("alpha ".repeat(30).trim(), "   ");
  assert.ok(fallback.length <= 80);
  assert.ok(fallback.endsWith("…"));
});

test("buildContext summary mode packs summaries instead of full content and saves tokens", () => {
  const longNote: RecallNote = {
    ...note(ID(1), "Detailed operational procedure. ".repeat(60)),
    summary: "Short operational rule.",
  };
  const full = buildContext([longNote], 1200, { mode: "full" });
  const summary = buildContext([longNote], 1200, { mode: "summary" });
  assert.ok(summary.text.includes("Short operational rule."));
  assert.equal(summary.text.includes("Detailed operational procedure."), false);
  assert.ok(summary.tokens < full.tokens);
});

test("buildIndex returns ranked stubs and traversed edges within token_budget with masking hook", () => {
  const n1: RecallNote = {
    ...note(ID(1), "Core policy body. ".repeat(40), 0),
    summary: "Refund window is 14 days.",
    tier: 1,
    external_ref_id: "proc:refund-v1",
    source_uri: "mcp://ops/refund-v1",
  };
  const n2: RecallNote = {
    ...note(ID(2), "Secondary note without summary. Extra details follow.", 1),
    edge_id: ID(90),
    parent_id: ID(1),
    relation_type: "depends_on",
    weight: 0.75,
  };
  const idx = buildIndex([n1, n2], 1200, {
    maskSummary: (s) => s.replace("14 days", "[MASKED]"),
  });
  assert.equal(idx.omitted, 0);
  assert.equal(idx.nodes.length, 2);
  assert.equal(idx.nodes[0]?.note_id, ID(1));
  assert.equal(idx.nodes[0]?.summary, "Refund window is [MASKED].");
  assert.equal(idx.nodes[0]?.external_ref_id, "proc:refund-v1");
  assert.equal(idx.nodes[0]?.source_uri, "mcp://ops/refund-v1");
  assert.equal(idx.nodes[1]?.summary, "Secondary note without summary.");
  assert.equal(idx.edges.length, 1);
  assert.deepEqual(idx.edges[0], {
    edge_id: ID(90),
    source_note_id: ID(1),
    target_note_id: ID(2),
    relation_type: "depends_on",
    depth: 1,
    weight: 0.75,
  });

  // Tight budget omits trailing stubs cleanly.
  const tight = buildIndex([n1, n2], 30);
  assert.equal(tight.nodes.length, 1);
  assert.equal(tight.omitted, 1);
  assert.equal(tight.edges.length, 0);
});

test("hasExternalPointer distinguishes external process pointers from system/local notes", () => {
  assert.equal(hasExternalPointer({ external_ref_id: "proc:1", source_uri: null }), true);
  assert.equal(hasExternalPointer({ external_ref_id: null, source_uri: "mcp://ops/step-1" }), true);
  assert.equal(
    hasExternalPointer({ external_ref_id: null, source_uri: "https://wiki.example/sop" }),
    true,
  );
  assert.equal(
    hasExternalPointer({
      external_ref_id: "proc:1",
      source_uri: "https://wiki.example/sop",
      system: true,
    }),
    false,
  );
  assert.equal(
    hasExternalPointer({
      external_ref_id: null,
      source_uri: "urn:zettel-gress:seed:05:axiom:no_harm",
    }),
    false,
  );
  assert.equal(hasExternalPointer({ external_ref_id: null, source_uri: "docs/local.md" }), false);
});

test("evaluateHydrationHint returns deterministic hints across core, local, and external cases", () => {
  const coreHit: RecallNote = {
    ...note(ID(1), "Refunds are processed within 14 days of purchase."),
    summary: "14-day refund window.",
    ring: "core",
    tier: 1,
  };
  assert.equal(
    evaluateHydrationHint({
      notes: [coreHit],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
    }),
    "sufficient_at_index",
  );
  assert.equal(
    evaluateHydrationHint({
      notes: [],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
    }),
    "sufficient_at_index",
  );
  // Ambiguity or non-core ring -> hydrate_local_notes.
  assert.equal(
    evaluateHydrationHint({
      notes: [coreHit],
      contradictions: 0,
      maxDepth: 1,
      ambiguous: true,
    }),
    "hydrate_local_notes",
  );
  assert.equal(
    evaluateHydrationHint({
      notes: [{ ...coreHit, ring: "exterior" }],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
    }),
    "hydrate_local_notes",
  );
  // Long unsummarized Tier 2 core note -> hydrate_local_notes.
  assert.equal(
    evaluateHydrationHint({
      notes: [{ ...note(ID(2), "Detail sentence. ".repeat(30)), ring: "core", tier: 2 }],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
    }),
    "hydrate_local_notes",
  );
  // Contradictions, max_hops == 3, procedural_detail_required, or external pointer -> hydrate_external_source.
  assert.equal(
    evaluateHydrationHint({
      notes: [coreHit],
      contradictions: 1,
      maxDepth: 1,
      ambiguous: false,
    }),
    "hydrate_external_source",
  );
  // LFC-5 follow-up (a): max_hops == 3 alone no longer routes upstream; the
  // depth-3 frontier must hold a lossy/procedural projected card.
  assert.equal(
    evaluateHydrationHint({
      notes: [coreHit],
      contradictions: 0,
      maxDepth: 3,
      ambiguous: false,
    }),
    evaluateHydrationHint({ notes: [coreHit], contradictions: 0, maxDepth: 0, ambiguous: false }),
  );
  assert.equal(
    evaluateHydrationHint({
      notes: [coreHit],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
      proceduralDetailRequired: true,
    }),
    // LFC-4: procedural detail routes upstream only when a procedural projected
    // card is in context; over local notes there is nothing upstream to fetch.
    "sufficient_at_index",
  );
  assert.equal(
    evaluateHydrationHint({
      notes: [{ ...coreHit, external_ref_id: "process:onboarding-v2" }],
      contradictions: 0,
      maxDepth: 0,
      ambiguous: false,
    }),
    "hydrate_external_source",
  );
});

test("packHydratedNotes respects token_budget, truncates or omits overflow, and reports savings", () => {
  const n1 = {
    note_id: ID(1),
    content: "alpha ".repeat(100).trim(),
    summary: "Alpha",
    ring: "core" as const,
    effective_tier: 2 as const,
    external_ref_id: null,
    source_uri: null,
    blocked: false,
  };
  const n2 = {
    ...n1,
    note_id: ID(2),
    content: "beta ".repeat(200).trim(),
  };
  const n3 = {
    ...n1,
    note_id: ID(3),
    content: "gamma short note",
  };
  const full = packHydratedNotes([n1, n2, n3], 1200);
  assert.equal(full.notes.length, 3);
  assert.deepEqual(full.omitted_note_ids, []);
  assert.equal(full.tokens_saved_vs_full, 0);

  const bounded = packHydratedNotes([n1, n2, n3], 220);
  assert.equal(bounded.notes.length, 2);
  assert.equal(bounded.notes[0]?.truncated, false);
  assert.equal(bounded.notes[1]?.truncated, true);
  assert.ok(bounded.notes[1]?.content.endsWith("…"));
  assert.deepEqual(bounded.omitted_note_ids, [ID(3)]);
  assert.ok(bounded.estimated_tokens <= 220);
  assert.ok(bounded.tokens_saved_vs_full > 0);
});
