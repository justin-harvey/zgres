import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertMusiqueItems, loadEvalDataset } from "../musique-loader.ts";

// Shaped like musique_ans_v1.0 rows: 2-hop and 3-hop items that share one paragraph.
const shared = {
  title: "Grant Green",
  paragraph_text: "Grant Green was an American jazz guitarist who recorded for Blue Note Records.",
};

function para(idx: number, title: string, text: string, supporting = false) {
  return { idx, title, paragraph_text: text, is_supporting: supporting };
}

const twoHop = {
  id: "2hop__1_2",
  question: "Which label released the debut album of the guitarist?",
  answerable: true,
  paragraphs: [
    para(0, "Grant's First Stand", "Grant's First Stand is the debut album by Grant Green.", true),
    para(1, shared.title, shared.paragraph_text, true),
    para(2, "Distractor", "An unrelated paragraph about rivers in Portugal."),
  ],
  question_decomposition: [
    {
      id: 1,
      question: "Grant's First Stand >> performer",
      answer: "Grant Green",
      paragraph_support_idx: 0,
    },
    { id: 2, question: "#1 >> record label", answer: "Blue Note", paragraph_support_idx: 1 },
  ],
};

const threeHop = {
  id: "3hop1__1_2_3",
  question: "Who founded the label of the guitarist on the 1961 album?",
  answerable: true,
  paragraphs: [
    para(0, "Blue Note Records", "Blue Note Records was founded by Alfred Lion in 1939.", true),
    para(1, shared.title, shared.paragraph_text, true),
    para(2, "Sunday Mornin'", "Sunday Mornin' is a 1961 album by Grant Green.", true),
    para(3, "Distractor Two", "A paragraph about Alpine glaciers."),
  ],
  question_decomposition: [
    {
      id: 1,
      question: "Sunday Mornin' >> performer",
      answer: "Grant Green",
      paragraph_support_idx: 2,
    },
    { id: 2, question: "#1 >> record label", answer: "Blue Note", paragraph_support_idx: 1 },
    { id: 3, question: "who founded #2", answer: "Alfred Lion", paragraph_support_idx: 0 },
  ],
};

const unanswerable = { ...twoHop, id: "2hop__x", answerable: false };

test("converts questions, dedupes shared paragraphs and maps hop kinds", () => {
  const ds = convertMusiqueItems([twoHop, threeHop, unanswerable], { limit: 0 });
  assert.equal(ds.queries.length, 2, "unanswerable items are skipped");
  // 3 + 4 paragraphs, one shared -> 6 unique docs
  assert.equal(ds.docs.length, 6);
  const q2 = ds.queries.find((q) => q.id === "2hop__1_2");
  const q3 = ds.queries.find((q) => q.id === "3hop1__1_2_3");
  assert.equal(q2?.kind, "two_hop");
  assert.equal(q3?.kind, "three_hop");
  assert.equal(q2?.required_keys.length, 2);
  assert.equal(q3?.required_keys.length, 3);
  // The shared paragraph is the same doc key in both questions
  const sharedKey = ds.docs.find((d) => d.content.startsWith("Grant Green:"))?.key;
  assert.ok(sharedKey);
  assert.ok(q2?.required_keys.includes(sharedKey));
  assert.ok(q3?.required_keys.includes(sharedKey));
  assert.equal(ds.meta?.gold_bridge_edges_total, 3);
});

test("oracle mode builds exactly the #k decomposition edges", () => {
  const ds = convertMusiqueItems([twoHop, threeHop], { limit: 0, edges: "oracle" });
  const keyOf = (prefix: string) => ds.docs.find((d) => d.content.startsWith(prefix))?.key;
  const first = keyOf("Grant's First Stand:");
  const green = keyOf("Grant Green:");
  const sunday = keyOf("Sunday Mornin':");
  const blueNote = keyOf("Blue Note Records:");
  const pairs = ds.edges.map((e) => `${e.from}->${e.to}`).sort();
  assert.deepEqual(
    pairs,
    [`${first}->${green}`, `${green}->${blueNote}`, `${sunday}->${green}`].sort(),
  );
  assert.equal(ds.meta?.gold_bridge_coverage_pct, 100);
  assert.ok(ds.edges.every((e) => e.relation === "depends_on"));
});

test("entity mode links by text only, never via the gold decomposition", () => {
  const ds = convertMusiqueItems([twoHop, threeHop], { limit: 0, edges: "entity" });
  const keyOf = (prefix: string) => ds.docs.find((d) => d.content.startsWith(prefix))?.key;
  const first = keyOf("Grant's First Stand:");
  const green = keyOf("Grant Green:");
  const distractor = keyOf("Distractor:");
  const has = (a?: string, b?: string) => ds.edges.some((e) => e.from === a && e.to === b);
  // "Grant's First Stand" text mentions the "Grant Green" title
  assert.ok(has(first, green));
  assert.ok(has(green, first));
  // The distractor shares nothing, so it stays isolated
  assert.ok(!ds.edges.some((e) => e.from === distractor || e.to === distractor));
  assert.equal(ds.meta?.edge_mode, "entity");
});

test("limit samples round-robin across hop counts", () => {
  const items = [
    { ...twoHop, id: "a2" },
    { ...twoHop, id: "b2" },
    { ...twoHop, id: "c2" },
    { ...threeHop, id: "a3" },
  ];
  const ds = convertMusiqueItems(items, { limit: 3, hops: [2, 3] });
  assert.deepEqual(
    ds.queries.map((q) => q.id),
    ["a2", "a3", "b2"],
  );
  const only3 = convertMusiqueItems(items, { limit: 10, hops: [3] });
  assert.deepEqual(
    only3.queries.map((q) => q.id),
    ["a3"],
  );
});

test("loadEvalDataset reads MuSiQue JSONL and round-trips an exported dataset", () => {
  const dir = mkdtempSync(join(tmpdir(), "zg-musique-"));
  const jsonl = join(dir, "sample.jsonl");
  writeFileSync(jsonl, `${JSON.stringify(twoHop)}\n${JSON.stringify(threeHop)}\n`);
  const ds = loadEvalDataset(jsonl, { limit: 0 });
  assert.equal(ds.queries.length, 2);
  assert.match(ds.name, /^sample\.jsonl:entity:n2$/);

  // JSONL without the .jsonl extension is still detected
  const noExt = join(dir, "sample.txt");
  writeFileSync(noExt, `${JSON.stringify(twoHop)}\n${JSON.stringify(threeHop)}\n`);
  assert.equal(loadEvalDataset(noExt, { limit: 0 }).queries.length, 2);

  // --export-dataset output loads back unchanged
  const exported = join(dir, "exported.json");
  writeFileSync(exported, `${JSON.stringify(ds, null, 2)}\n`);
  assert.deepEqual(loadEvalDataset(exported), ds);
});
