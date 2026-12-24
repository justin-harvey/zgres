import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StubChat } from "@zgres/llm";
import {
  ChannelEvent,
  ChannelOutboundAction,
  evaluateConfidenceGate,
  evaluatePassiveMessage,
  MAX_GRAPH_SEEDS,
  type MatchedMemoryNode,
  normalizeExplicitPriority,
  ringToSmeTier,
  SimulatorAdapter,
  selectGraphSeeds,
  smeTierToRing,
  synthesizeSmeAnswer,
  type TraversedEdgeNode,
} from "../src/index.ts";

const TENANT = "aaaaaaaa-0000-4000-8000-000000000001";

describe("SME contracts and ring mapping", () => {
  it("maps storage rings to SME tiers and back", () => {
    assert.equal(ringToSmeTier("exterior"), "perimeter");
    assert.equal(ringToSmeTier("connective"), "active");
    assert.equal(ringToSmeTier("core"), "core");
    assert.equal(smeTierToRing("perimeter"), "exterior");
    assert.equal(smeTierToRing("active"), "connective");
    assert.equal(smeTierToRing("core"), "core");
  });

  it("normalizes workflow priority and severity into 1..4", () => {
    assert.equal(
      normalizeExplicitPriority({
        artifact_type: "ticket",
        external_id: "cu-1",
        list_or_folder: "Ops",
        priority: "urgent",
      }),
      4,
    );
    assert.equal(
      normalizeExplicitPriority({
        artifact_type: "ticket",
        external_id: "cu-2",
        list_or_folder: "Ops",
        severity: "sev2",
      }),
      3,
    );
    assert.equal(
      normalizeExplicitPriority({
        artifact_type: "ticket",
        external_id: "cu-3",
        list_or_folder: "Ops",
        priority: "normal",
      }),
      2,
    );
    assert.equal(
      normalizeExplicitPriority({
        artifact_type: "ticket",
        external_id: "cu-4",
        list_or_folder: "Ops",
        priority: "low",
      }),
      1,
    );
    assert.equal(normalizeExplicitPriority(null), null);
  });

  it("validates canonical ChannelEvent and ChannelOutboundAction", () => {
    const ev = ChannelEvent.parse({
      event_id: "evt_1",
      tenant_id: TENANT,
      platform: "slack",
      channel_id: "C123",
      thread_id: "1700000000.000100",
      platform_user_id: "U123",
      resolved_role: "founder",
      event_type: "passive_message",
      text: "Refunds above $500 always require founder approval.",
      timestamp: "2026-12-16T13:00:00.000Z",
    });
    assert.equal(ev.platform, "slack");

    const out = ChannelOutboundAction.parse({
      action_type: "thread_reply",
      target_platform: "discord",
      channel_id: "D123",
      thread_id: "T123",
      body_markdown: "Approved: refunds above $500 require founder sign-off.",
      citations: [
        {
          node_id: "bbbbbbbb-0000-4000-8000-000000000001",
          title: "Refund Cap",
          ring_tier: "core",
        },
      ],
    });
    assert.equal(out.citations?.length, 1);
  });
});

describe("Flow A passive noise gate", () => {
  const baseEvent: ChannelEvent = {
    event_id: "evt_gate",
    tenant_id: TENANT,
    platform: "slack",
    channel_id: "C1",
    thread_id: null,
    platform_user_id: "U1",
    resolved_role: "founder",
    event_type: "passive_message",
    text: "Refunds above $500 always require founder approval #refund-policy",
    timestamp: "2026-12-16T13:00:00.000Z",
  };

  it("captures substantive founder directives and extracts tags", () => {
    const r = evaluatePassiveMessage(baseEvent);
    assert.equal(r.capture, true);
    assert.ok(r.extractedTags.includes("platform:slack"));
    assert.ok(r.extractedTags.includes("refund-policy"));
  });

  it("drops employee and external passive messages (prompt-injection gate)", () => {
    assert.equal(
      evaluatePassiveMessage({ ...baseEvent, resolved_role: "employee" }).reason,
      "non_leadership_role",
    );
    assert.equal(
      evaluatePassiveMessage({ ...baseEvent, resolved_role: "external" }).reason,
      "non_leadership_role",
    );
  });

  it("drops trivial acknowledgments and short chatter", () => {
    assert.equal(
      evaluatePassiveMessage({ ...baseEvent, text: "sounds good!" }).reason,
      "trivial_acknowledgment",
    );
    assert.equal(
      evaluatePassiveMessage({ ...baseEvent, text: "see you at 3" }).reason,
      "too_short_non_substantive",
    );
  });

  it("captures workflow artifact directives with normalized explicit priority", () => {
    const r = evaluatePassiveMessage({
      ...baseEvent,
      platform: "clickup",
      text: "Hold shipment until QA signs off.",
      artifact_context: {
        artifact_type: "ticket",
        external_id: "cu-99",
        list_or_folder: "Fulfillment Ops",
        priority: "urgent",
      },
    });
    assert.equal(r.capture, true);
    assert.equal(r.explicitPriority, 4);
    assert.ok(r.extractedTags.includes("folder:fulfillment-ops"));
    assert.ok(r.extractedTags.includes("priority:urgent"));
  });
});

describe("SimulatorAdapter", () => {
  it("verifies bearer tokens, normalizes minimal payloads, and logs outbound actions", async () => {
    const adapter = new SimulatorAdapter({ token: "sim-secret" });
    assert.equal(
      await adapter.verifySignature({
        headers: { authorization: "Bearer sim-secret" },
        rawBody: "",
        body: {},
      }),
      true,
    );
    assert.equal(
      await adapter.verifySignature({
        headers: { authorization: "Bearer wrong" },
        rawBody: "",
        body: {},
      }),
      false,
    );

    const ev = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: { tenant_id: TENANT, text: "What is our refund cap?" },
    });
    assert.equal(ev.platform, "simulator");
    assert.ok(ev.event_id.startsWith("sim_"));
    assert.ok(ev.thread_id?.startsWith("sim_thread_"));

    const delivery = await adapter.dispatchOutbound({
      action_type: "thread_reply",
      target_platform: "simulator",
      channel_id: ev.channel_id,
      thread_id: ev.thread_id,
      body_markdown: "Refunds above $500 require founder approval.",
    });
    assert.ok(delivery.delivery_id.startsWith("sim_out_"));
    assert.equal(adapter.outboundLog.length, 1);
  });
});

describe("SME-2 deterministic confidence gate and synthesis", () => {
  const baseMatch = (overrides: Partial<MatchedMemoryNode> = {}): MatchedMemoryNode => ({
    id: "11111111-0000-4000-8000-000000000001",
    title: "Refund Cap Policy",
    content: "Refunds above $500 always require founder approval.",
    ring_tier: "core",
    effective_tier: 1,
    human_verified: true,
    confidence: 1.0,
    touch_count: 3,
    mention_count: 2,
    explicit_priority: null,
    cosine_similarity: 0.78,
    final_score: 1.21,
    has_contradiction: false,
    ...overrides,
  });

  const baseEdge = (overrides: Partial<TraversedEdgeNode> = {}): TraversedEdgeNode => ({
    note_id: "22222222-0000-4000-8000-000000000002",
    via_edge_id: "33333333-0000-4000-8000-000000000003",
    from_note_id: "11111111-0000-4000-8000-000000000001",
    relation_type: "supports",
    hebbian_weight: 0.8,
    hop_depth: 1,
    title: "Enterprise Refund Exception",
    content: "Enterprise annual contracts follow the MSA refund schedule.",
    ring_tier: "active",
    effective_tier: 2,
    human_verified: false,
    confidence: 0.9,
    ...overrides,
  });

  it("passes on core/active match with cosine >= 0.70 without contradictions and includes supporting hops", () => {
    const decision = evaluateConfidenceGate([baseMatch()], [baseEdge()]);
    assert.equal(decision.pass, true);
    assert.equal(decision.reason, "high_confidence");
    assert.equal(decision.authoritativeNodes.length, 2);
    assert.equal(decision.authoritativeNodes[1]?.title, "Enterprise Refund Exception");
  });

  it("fails when no matches exist", () => {
    const decision = evaluateConfidenceGate([], []);
    assert.equal(decision.pass, false);
    assert.equal(decision.reason, "no_matching_policy");
  });

  it("fails when top match is perimeter-only even with high score", () => {
    const decision = evaluateConfidenceGate(
      [baseMatch({ ring_tier: "perimeter", cosine_similarity: 0.95, final_score: 0.95 })],
      [],
    );
    assert.equal(decision.pass, false);
    assert.equal(decision.reason, "perimeter_only");
  });

  it("fails when top cosine is below threshold", () => {
    const decision = evaluateConfidenceGate([baseMatch({ cosine_similarity: 0.69 })], []);
    assert.equal(decision.pass, false);
    assert.equal(decision.reason, "low_confidence");
    assert.equal(decision.topScore, 0.69);
  });

  it("gates on cosine, not the ring-weighted final_score (P2 6, ADR-0003 D9)", () => {
    // A core note at cosine 0.60 ranks at 0.60 x 1.5 x 1.05 = 0.945: above the old
    // 0.85 final_score gate, which answered it. The bounded cosine gate escalates it.
    const blended = evaluateConfidenceGate(
      [baseMatch({ cosine_similarity: 0.6, final_score: 0.945 })],
      [],
    );
    assert.equal(blended.pass, false);
    assert.equal(blended.reason, "low_confidence");
    assert.equal(blended.topScore, 0.6);

    // And the threshold means a cosine for every ring: an active note at 0.72 passes.
    const active = evaluateConfidenceGate(
      [baseMatch({ ring_tier: "active", cosine_similarity: 0.72, final_score: 0.864 })],
      [],
    );
    assert.equal(active.pass, true);
    assert.equal(active.topScore, 0.72);

    // An explicit threshold still applies to the cosine.
    const strict = evaluateConfidenceGate([baseMatch()], [], { confidenceThreshold: 0.8 });
    assert.equal(strict.pass, false);
  });

  it("fails when top node or traversed edge has a contradiction", () => {
    const direct = evaluateConfidenceGate([baseMatch({ has_contradiction: true })], []);
    assert.equal(direct.pass, false);
    assert.equal(direct.reason, "contradiction_detected");

    const viaHop = evaluateConfidenceGate(
      [baseMatch()],
      [baseEdge({ relation_type: "contradicts" })],
    );
    assert.equal(viaHop.pass, false);
    assert.equal(viaHop.reason, "contradiction_detected");
    assert.ok(viaHop.candidateNoteIds.includes("22222222-0000-4000-8000-000000000002"));
  });

  it("synthesizes a cited markdown answer with StubChat", async () => {
    const chat = new StubChat();
    const res = await synthesizeSmeAnswer(chat, "What is our refund cap?", [
      {
        id: "11111111-0000-4000-8000-000000000001",
        title: "Refund Cap Policy",
        content: "Refunds above $500 always require founder approval.",
        ring_tier: "core",
      },
    ]);
    assert.equal(res.citations.length, 1);
    assert.equal(res.citations[0]?.ring_tier, "core");
    assert.match(res.bodyMarkdown, /\[1\]/);
    assert.match(res.bodyMarkdown, /\*\*Sources:\*\*/);
    assert.match(res.bodyMarkdown, /11111111-0000-4000-8000-000000000001/);
  });
});

describe("ADR-0003 D10 graph seeds", () => {
  const m = (id: string, cosine: number, final: number): MatchedMemoryNode => ({
    id,
    title: id,
    content: id,
    ring_tier: "core",
    effective_tier: 2,
    human_verified: false,
    confidence: 1,
    touch_count: 0,
    mention_count: 0,
    explicit_priority: null,
    cosine_similarity: cosine,
    final_score: final,
    has_contradiction: false,
  });

  it("seeds the top match plus matches whose cosine reaches the floor; the rank score is ignored", () => {
    // b: core note at cosine 0.55, rank score 0.83, seeded under the old final_score >= 0.75.
    const matches = [m("a", 0.62, 0.93), m("b", 0.55, 0.83), m("c", 0.72, 0.72), m("d", 0.7, 0.7)];
    assert.deepEqual(selectGraphSeeds(matches, 0.7), ["a", "c", "d"]);
    assert.deepEqual(selectGraphSeeds(matches, 0.5), ["a", "b", "c", "d"]);
    assert.deepEqual(selectGraphSeeds(matches, 1), ["a"], "the top match always seeds");
    assert.deepEqual(selectGraphSeeds([], 0.7), []);
  });

  it("caps the seeds at MAX_GRAPH_SEEDS in rank order", () => {
    const many = Array.from({ length: 8 }, (_, i) => m(`n${i}`, 0.9, 1.3));
    assert.equal(MAX_GRAPH_SEEDS, 5);
    assert.deepEqual(selectGraphSeeds(many, 0.7), ["n0", "n1", "n2", "n3", "n4"]);
  });
});
