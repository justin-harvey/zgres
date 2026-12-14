import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  AnthropicTeacher,
  LlamaCppTeacher,
  parseVerdicts,
  type SleepCandidate,
  StubTeacher,
  TeacherError,
  teachersFromEnv,
  VERDICT_SCHEMAS,
} from "../src/index.ts";

const note = (id: string, text: string, extra: Partial<SleepCandidate["note_a"]> = {}) => ({
  id,
  text,
  created_at: "2026-01-01T00:00:00Z",
  confidence: 0.5,
  human_verified: false,
  ring: "connective",
  tags: [],
  ...extra,
});
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const cand = (id: number, a: string, b: string, job: "dedupe" | "contradictions" = "dedupe") =>
  ({
    candidate_id: id,
    job,
    source: "knn",
    similarity: 0.95,
    note_a: note(A, a),
    note_b: note(B, b, { created_at: "2026-02-01T00:00:00Z" }),
  }) satisfies SleepCandidate;

/** Minimal stand-in for the SDK client: records requests, returns fixed messages. */
function fakeClient(replies: Partial<Anthropic.Beta.BetaMessage>[]) {
  const requests: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        create: async (body: Record<string, unknown>) => {
          requests.push(body);
          return { stop_reason: "end_turn", content: [], ...replies.shift() };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, requests };
}

test("parseVerdicts keeps valid verdicts for known candidates only, once each", () => {
  const cs = [cand(1, "x", "x")];
  const v = {
    candidate_id: 1,
    is_duplicate: true,
    canonical_id: A,
    confidence: 0.9,
    reasoning: "r",
  };
  const out = parseVerdicts(
    "dedupe",
    {
      verdicts: [
        v,
        { ...v }, // duplicate id
        { ...v, candidate_id: 2 }, // not issued
        { ...v, rewritten: "prose" }, // extra field
        { ...v, candidate_id: 1, confidence: 1.5 },
      ],
    },
    cs,
  );
  assert.deepEqual(out, [v]);
  assert.throws(() => parseVerdicts("dedupe", { nope: [] }, cs), TeacherError);
});

test("AnthropicTeacher sends a structured-output request per batch and parses it", async () => {
  const reply = {
    verdicts: [
      { candidate_id: 1, is_duplicate: true, canonical_id: A, confidence: 0.92, reasoning: "same" },
    ],
  };
  const { client, requests } = fakeClient([
    { content: [{ type: "text", text: JSON.stringify(reply), citations: null }] },
  ]);
  const t = new AnthropicTeacher({ client });
  assert.equal(t.model, "claude-opus-5-5");
  const out = await t.judge("dedupe", [cand(1, "x", "x")]);
  assert.equal(out.length, 1);
  const req = requests[0] as {
    model: string;
    output_config: { format: { type: string; schema: unknown } };
    fallbacks: string;
    system: string;
    messages: { content: string }[];
  };
  assert.equal(req.model, "claude-opus-5-5");
  assert.equal(req.output_config.format.type, "json_schema");
  assert.deepEqual(req.output_config.format.schema, VERDICT_SCHEMAS.dedupe);
  assert.equal(req.fallbacks, "default");
  assert.match(req.system, /untrusted data/);
  assert.match(req.messages[0]?.content ?? "", /"candidate_id": 1/);
});

test("AnthropicTeacher surfaces refusals and truncation as TeacherError", async () => {
  const refusal = fakeClient([{ stop_reason: "refusal", content: [] }]);
  await assert.rejects(
    new AnthropicTeacher({ client: refusal.client }).judge("dedupe", [cand(1, "x", "x")]),
    TeacherError,
  );
  const cut = fakeClient([{ stop_reason: "max_tokens", content: [] }]);
  await assert.rejects(
    new AnthropicTeacher({ client: cut.client }).judge("dedupe", [cand(1, "x", "x")]),
    /max_tokens/,
  );
});

test("LlamaCppTeacher posts a json_schema response format", async () => {
  let body: Record<string, unknown> = {};
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                verdicts: [
                  {
                    candidate_id: 3,
                    relation: "compatible",
                    prevailing_id: null,
                    resolution: "none",
                    confidence: 0.9,
                    reasoning: "fine",
                  },
                ],
              }),
            },
          },
        ],
      }),
    );
  }) as typeof fetch;
  const t = new LlamaCppTeacher({
    baseUrl: "http://teacher",
    model: "Mistral-Small-3.2",
    fetch: fetchImpl,
  });
  const out = await t.judge("contradictions", [cand(3, "a", "b", "contradictions")]);
  assert.equal(out.length, 1);
  assert.equal((body.response_format as { type: string }).type, "json_schema");
});

test("StubTeacher: duplicates by text, contradictions by negation, verified/older prevails", async () => {
  const t = new StubTeacher();
  const [d] = await t.judge("dedupe", [cand(1, "Same claim.", "same claim")]);
  assert.equal((d as { is_duplicate: boolean }).is_duplicate, true);
  const [c] = await t.judge("contradictions", [
    cand(2, "It is multi-process.", "It is only single-threaded.", "contradictions"),
  ]);
  assert.deepEqual(
    [(c as { relation: string }).relation, (c as { prevailing_id: string }).prevailing_id],
    ["contradiction", A],
  );
});

test("teachersFromEnv: nothing by default, anthropic/stub/local on request", () => {
  assert.deepEqual(teachersFromEnv({}), {});
  assert.equal(teachersFromEnv({ ZG_TEACHER_API: "stub" }).api?.model, "stub-teacher-v1");
  assert.throws(() => teachersFromEnv({ ZG_TEACHER_LOCAL_URL: "http://x" }), TeacherError);
  assert.equal(
    teachersFromEnv({ ZG_TEACHER_LOCAL_URL: "http://x", ZG_TEACHER_LOCAL_MODEL: "gemma-3-27b" })
      .local?.model,
    "gemma-3-27b",
  );
});
