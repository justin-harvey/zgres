import assert from "node:assert/strict";
import test from "node:test";
import { walkPathIds } from "../src/governance.ts";

// anchor a -> b -> c (cited); anchor d (cited, 0-hop); e walked from d, uncited.
const notes = [
  { id: "a", parent_id: null },
  { id: "b", parent_id: "a" },
  { id: "c", parent_id: "b" },
  { id: "d", parent_id: null },
  { id: "e", parent_id: "d" },
];
const ctx = ["a", "b", "c", "d", "e"];

test("walkPathIds: credits the anchor and hops before a cited note, not the note itself", () => {
  assert.deepEqual(walkPathIds(notes, ["c"], ctx), ["a", "b"]);
});

test("walkPathIds: a cited 0-hop anchor and uncited branches add nothing", () => {
  assert.deepEqual(walkPathIds(notes, ["d"], ctx), []);
});

test("walkPathIds: a cited note on another cited note's path is not a path citation", () => {
  assert.deepEqual(walkPathIds(notes, ["b", "c"], ctx), ["a"]);
});

test("walkPathIds: only context notes count, and the climb continues past a gap", () => {
  assert.deepEqual(walkPathIds(notes, ["c"], ["a", "c"]), ["a"]);
  // A cited id outside the context (the model cited something it was not shown) adds nothing.
  assert.deepEqual(walkPathIds(notes, ["c"], ["a", "b"]), []);
});

test("walkPathIds: system notes are skipped and a parent cycle terminates", () => {
  const sys = [
    { id: "s", parent_id: null, system: true },
    { id: "x", parent_id: "s" },
    { id: "p", parent_id: "q" },
    { id: "q", parent_id: "p" },
  ];
  assert.deepEqual(walkPathIds(sys, ["x"], ["s", "x"]), []);
  assert.deepEqual(walkPathIds(sys, ["p"], ["p", "q"]), ["q"]);
});
