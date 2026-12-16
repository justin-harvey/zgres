import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ChannelEvent,
  ChannelOutboundAction,
  evaluatePassiveMessage,
  normalizeExplicitPriority,
  ringToSmeTier,
  SimulatorAdapter,
  smeTierToRing,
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
