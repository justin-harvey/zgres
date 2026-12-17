import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AnthropicInterviewer,
  InterviewError,
  type InterviewGapReport,
  prioritizeInterviewGaps,
  StubInterviewer,
  validateInterviewOpeningPayload,
  validateInterviewReplyPayload,
} from "../src/interviewer.ts";

function sampleGaps(overrides: Partial<InterviewGapReport> = {}): InterviewGapReport {
  return {
    floor: {
      floor: 0.15,
      min_cluster_size: 10,
      active_notes: 5,
      verified_notes: 0,
      overall_ratio: 0,
      needed_overall: 1,
      any_breached: true,
      any_paused: true,
      clusters: [],
    },
    thin_clusters: [
      {
        tag: "shipping",
        active_notes: 1,
        verified_notes: 0,
        sample_note_ids: ["00000000-0000-4000-8000-000000000001"],
        sample_titles: ["Domestic shipping"],
      },
    ],
    unverified_areas: [
      {
        tag: "refunds",
        active_notes: 4,
        verified_notes: 0,
        needed_to_clear: 1,
        sample_note_ids: ["00000000-0000-4000-8000-000000000002"],
        sample_titles: ["Draft refund note"],
      },
    ],
    open_contradictions: [
      {
        edge_id: "00000000-0000-4000-8000-000000000099",
        source_note_id: "00000000-0000-4000-8000-000000000010",
        source_title: "Old 14-day refund policy",
        source_summary: "Refunds allowed within 14 days.",
        target_note_id: "00000000-0000-4000-8000-000000000011",
        target_title: "New 30-day refund policy",
        target_summary: "Refunds allowed within 30 days.",
      },
    ],
    pending_escalations: [
      {
        id: "00000000-0000-4000-8000-000000000020",
        question: "Do enterprise customers get phone support on weekends?",
        detected_gap: "No existing memory covers this question.",
        created_at: "2026-12-17T00:00:00.000Z",
      },
    ],
    summary_stats: {
      active_notes: 5,
      verified_notes: 0,
      locked_rules: 0,
      open_contradictions: 1,
      thin_cluster_count: 1,
      unverified_area_count: 1,
      pending_escalations: 1,
    },
    ...overrides,
  };
}

describe("CC-4 onboarding interview agent", () => {
  it("validates strict JSON payloads and strips reserved Tier 0/1 tags", () => {
    const opening = validateInterviewOpeningPayload(
      '```json\n{"question":"What is your refund window?","target_gap":{"kind":"unverified_area","label":"refunds","detail":"0/4 verified","note_ids":[]}}\n```',
    );
    assert.equal(opening.question, "What is your refund window?");
    assert.equal(opening.targetGap?.kind, "unverified_area");

    const reply = validateInterviewReplyPayload({
      reply: "Captured the refund window.",
      next_question: "What about shipping?",
      target_gap: { kind: "thin_cluster", label: "shipping", detail: "1 note", note_ids: [] },
      done: false,
      proposals: [
        {
          title: "Refund window",
          summary: "Refunds are accepted within 30 days.",
          content: "Customers must request refunds within 30 days of delivery.",
          tags: ["refunds", "axiom:no_harm", "anchor:cite", "sme:founder_rule", "system:override"],
          suggested_edges: [
            { target_ref: "Old 14-day refund policy", relation_type: "contradicts" },
            { target_ref: "Bogus", relation_type: "not_a_real_relation" },
          ],
          suggest_lock_as_rule: true,
        },
      ],
    });
    assert.equal(reply.proposals.length, 1);
    assert.deepEqual(reply.proposals[0]?.tags, ["refunds"]);
    assert.equal(reply.proposals[0]?.suggested_edges.length, 1);
    assert.equal(reply.proposals[0]?.suggest_lock_as_rule, true);

    assert.throws(
      () => validateInterviewOpeningPayload("not json"),
      (err: unknown) => err instanceof InterviewError && err.code === "invalid_json",
    );
    assert.throws(
      () => validateInterviewReplyPayload({}),
      (err: unknown) => err instanceof InterviewError && err.code === "schema_error",
    );
  });

  it("prioritizes contradictions, then escalations, unverified areas, and thin clusters", () => {
    const gaps = sampleGaps();
    const ordered = prioritizeInterviewGaps(gaps);
    assert.deepEqual(
      ordered.map((g) => g.kind),
      ["contradiction", "escalation", "unverified_area", "thin_cluster"],
    );

    const focused = prioritizeInterviewGaps(
      sampleGaps({ open_contradictions: [], pending_escalations: [] }),
      "shipping",
    );
    assert.equal(focused[0]?.kind, "unverified_area");
    assert.equal(focused[1]?.label, "shipping");
  });

  it("StubInterviewer asks gap-targeted questions and distills founder answers into proposals", async () => {
    const agent = new StubInterviewer();
    const gaps = sampleGaps();

    const opening = await agent.opening({ workspaceName: "Tidewell", gaps });
    assert.equal(opening.targetGap?.kind, "contradiction");
    assert.match(opening.question, /Old 14-day refund policy/);

    const turn1 = await agent.respond({
      workspaceName: "Tidewell",
      gaps,
      history: [{ role: "agent", content: opening.question, gap_ref: opening.targetGap }],
      userAnswer:
        "Refunds are always accepted within 30 days of delivery. Custom orders are never refundable.",
    });

    assert.equal(turn1.proposals.length, 1);
    assert.equal(turn1.proposals[0]?.suggest_lock_as_rule, true);
    assert.equal(turn1.targetGap?.kind, "escalation");
    assert.equal(turn1.done, false);
    assert.ok(turn1.nextQuestion);
  });

  it("AnthropicInterviewer sends strict-JSON requests and parses Claude responses", async () => {
    let seenUrl = "";
    const fakeFetch: typeof fetch = async (url, init) => {
      seenUrl = String(url);
      assert.equal(init?.method, "POST");
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                reply: "Captured refund policy.",
                next_question: "What is your SLA for enterprise tickets?",
                target_gap: {
                  kind: "thin_cluster",
                  label: "sla",
                  detail: "1 note",
                  note_ids: [],
                },
                done: false,
                proposals: [
                  {
                    title: "30-day refund policy",
                    summary: "Refunds are accepted up to 30 days after delivery.",
                    content: "All standard orders are eligible for a full refund within 30 days.",
                    tags: ["refunds", "sme:founder_rule"],
                    suggested_edges: [],
                    suggest_lock_as_rule: true,
                  },
                ],
              }),
            },
          ],
          usage: { input_tokens: 210, output_tokens: 140 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const agent = new AnthropicInterviewer({
      apiKey: "sk-ant-test",
      baseUrl: "https://api.anthropic.test",
      fetch: fakeFetch,
    });
    const res = await agent.respond({
      workspaceName: "Tidewell",
      gaps: sampleGaps(),
      history: [],
      userAnswer: "All standard orders are eligible for a full refund within 30 days.",
    });
    assert.equal(seenUrl, "https://api.anthropic.test/v1/messages");
    assert.equal(res.proposals.length, 1);
    assert.deepEqual(res.proposals[0]?.tags, ["refunds"]);
    assert.equal(res.inputTokens, 210);
    assert.equal(res.outputTokens, 140);
  });
});
