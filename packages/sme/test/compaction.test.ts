import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clusterByCosineDistance,
  compileSopMarkdown,
  cosineDistance,
  DEFAULT_DEDUPE_DISTANCE,
  detectClusterContradiction,
  detectDeterministicContradiction,
  detectNumericConflict,
  normalizeTagName,
  pairWithNearestEstablished,
  parseVectorLiteral,
  pickDomainSlug,
} from "../src/index.ts";

describe("SME-4 Flow D compaction pure helpers", () => {
  it("names wiki pages from subject tags, never machine tags", () => {
    assert.equal(pickDomainSlug(["artifact:doc", "refund-policy"]), "refund-policy");
    assert.equal(pickDomainSlug(["platform:clickup", "artifact:ticket"]), "general-operations");
    assert.equal(
      pickDomainSlug(["artifact:doc", "folder:ch-16-productionizing"]),
      "ch-16-productionizing",
    );
    assert.equal(pickDomainSlug(["sme:x", "axiom:y", "anchor:z"]), "general-operations");
    assert.equal(pickDomainSlug([]), "general-operations");
  });

  it("normalizes tag variations to canonical hyphenated slugs", () => {
    assert.equal(normalizeTagName("#Refund_Policy"), "refund-policy");
    assert.equal(normalizeTagName("  Shipping & Handling  "), "shipping-handling");
    assert.equal(normalizeTagName("##PTO__Rules"), "pto-rules");
    assert.equal(normalizeTagName("sme:founder_rule"), "sme:founder-rule");
  });

  it("parses pgvector literals and clusters items within 0.33 cosine distance", () => {
    const v1 = parseVectorLiteral("[1,0,0]");
    const v2 = parseVectorLiteral("[0.95,0.31,0]");
    const v3 = parseVectorLiteral("[0,1,0]");
    assert.ok(cosineDistance(v1, v2) <= 0.33);
    assert.ok(cosineDistance(v1, v3) > 0.33);

    const clusters = clusterByCosineDistance(
      [
        { id: "a", embedding: v1 },
        { id: "b", embedding: v2 },
        { id: "c", embedding: v3 },
      ],
      0.33,
    );
    assert.equal(clusters.length, 2);
    const sizes = clusters.map((c) => c.length).sort();
    assert.deepEqual(sizes, [1, 2]);
  });

  it("pairs a perimeter note with its nearest established note within the gate", () => {
    const established = [
      { id: "core", embedding: [1, 0, 0] },
      { id: "near", embedding: [0.99, 0.14, 0] },
      { id: "far", embedding: [0, 0, 1] },
    ];
    const perimeter = [
      { id: "dup", embedding: [0.98, 0.2, 0] },
      { id: "new", embedding: [0, 1, 0] },
    ];
    const pairs = pairWithNearestEstablished(perimeter, established, 0.33);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0]?.note.id, "dup");
    assert.equal(pairs[0]?.target.id, "near");
    assert.ok((pairs[0]?.distance ?? 1) <= 0.33);
  });

  it("flags a changed number between near-identical notes, not added detail", () => {
    const established =
      "New workspaces get a 14 day free trial of the Team plan, with no card required.";
    assert.equal(
      detectNumericConflict(
        "New workspaces get a 30 day free trial of the Team plan.",
        established,
      ),
      true,
    );
    assert.equal(detectNumericConflict("The free trial lasts 14 days.", established), false);
    assert.equal(detectNumericConflict("Trials need no card.", established), false);
  });

  it("flags a number swap between two perimeter notes, not a number one of them adds", () => {
    const trial = "New workspaces get a 14 day free trial of the Team plan.";
    assert.equal(
      detectClusterContradiction(trial, "New workspaces get a 30 day free trial of the Team plan."),
      true,
    );
    assert.equal(
      detectClusterContradiction(
        "Refunds above 500 dollars must be approved by the billing lead.",
        "Ticket 4512 confirmed it: a refund over 500 dollars needs the billing lead's approval.",
      ),
      false,
    );
    assert.equal(
      detectClusterContradiction(trial, "New workspaces can try the Team plan free for 14 days."),
      false,
    );
    assert.equal(
      detectClusterContradiction(
        "Guests are never billed as seats.",
        "Guests are billed as seats.",
      ),
      true,
    );
    assert.equal(DEFAULT_DEDUPE_DISTANCE, 0.14);
  });

  it("detects negation asymmetry deterministically", () => {
    assert.equal(
      detectDeterministicContradiction(
        "Refunds above $500 require founder approval.",
        "Refunds above $500 do not require founder approval.",
      ),
      true,
    );
    assert.equal(
      detectDeterministicContradiction(
        "Refunds above $500 require founder approval.",
        "Refunds over $500 need founder sign-off.",
      ),
      false,
    );
  });

  it("compiles a structured Living SOP Markdown document with verified sources", () => {
    const sop = compileSopMarkdown("refund-policy", [
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Refund Cap",
        content: "Refunds above $500 require founder approval.",
        ring_tier: "core",
        mention_count: 5,
        touch_count: 10,
        explicit_priority: 4,
        human_verified: true,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Refund SLA",
        content: "Process approved refunds within 3 business days.",
        ring_tier: "active",
        mention_count: 4,
        touch_count: 2,
        explicit_priority: null,
        human_verified: false,
      },
    ]);

    assert.equal(sop.title, "Refund Policy SOP");
    assert.deepEqual(sop.sourceNoteIds, [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    assert.ok(sop.markdownBody.includes("## Canonical Rules (Core Memory)"));
    assert.ok(sop.markdownBody.includes("## Operational Guidance (Active Memory)"));
    assert.ok(sop.markdownBody.includes("## Verified Sources"));
    assert.ok(sop.markdownBody.includes("11111111-1111-4111-8111-111111111111"));
  });
});
