import assert from "node:assert/strict";
import { test } from "node:test";
import {
  branchLabel,
  buildContext,
  buildQualifyingQuestion,
  type CandidateBranch,
  detectBranchAmbiguity,
  estimateTokens,
  hopWeight,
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
