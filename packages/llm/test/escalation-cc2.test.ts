import assert from "node:assert/strict";
import test from "node:test";
import {
  AnthropicEscalation,
  checkModelFamilyConsistency,
  isLocalEscalationEndpoint,
  parseAllowedEscalationHosts,
  StubEscalation,
  testEscalationConnection,
  validateEscalationEndpoint,
} from "../src/index.ts";

test("endpoint allow-list: permits loopback and compose hosts, blocks arbitrary external hosts", () => {
  const defaults = parseAllowedEscalationHosts(undefined);
  assert.equal(validateEscalationEndpoint("http://127.0.0.1:8083", defaults).ok, true);
  assert.equal(validateEscalationEndpoint("http://localhost:11434/v1", defaults).ok, true);
  assert.equal(validateEscalationEndpoint("http://ollama:11434/v1", defaults).ok, true);

  const blocked = validateEscalationEndpoint("https://api.openai.com/v1", defaults);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, "host_not_allowed");

  const withHosted = parseAllowedEscalationHosts("api.openai.com, *.mistral.ai");
  const openai = validateEscalationEndpoint("https://api.openai.com/v1", withHosted);
  assert.equal(openai.ok, true);
  if (openai.ok) assert.equal(openai.isLocal, false);

  const wildcard = validateEscalationEndpoint("https://eu.mistral.ai/v1", withHosted);
  assert.equal(wildcard.ok, true);

  const creds = validateEscalationEndpoint("https://user:pass@api.openai.com/v1", withHosted);
  assert.equal(creds.ok, false);
  if (!creds.ok) assert.equal(creds.reason, "embedded_credentials");

  const scheme = validateEscalationEndpoint("file:///etc/passwd", withHosted);
  assert.equal(scheme.ok, false);
  if (!scheme.ok) assert.equal(scheme.reason, "disallowed_scheme");
});

test("isLocalEscalationEndpoint distinguishes loopback/compose from hosted URLs", () => {
  assert.equal(isLocalEscalationEndpoint("http://127.0.0.1:8083"), true);
  assert.equal(isLocalEscalationEndpoint("http://vllm:8000/v1"), true);
  assert.equal(isLocalEscalationEndpoint("https://api.openai.com/v1"), false);
  assert.equal(isLocalEscalationEndpoint("https://api.anthropic.com"), false);
});

test("checkModelFamilyConsistency flags mismatched model IDs and declared families", () => {
  assert.equal(checkModelFamilyConsistency("Qwen3-30B-A3B", "qwen").ok, true);
  assert.equal(checkModelFamilyConsistency("claude-sonnet-4-5", "claude").ok, true);
  assert.equal(checkModelFamilyConsistency("custom-internal-v1", "acme").ok, true);

  const mismatch = checkModelFamilyConsistency("claude-sonnet-4-5", "qwen");
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.detectedFamily, "claude");
});

test("AnthropicEscalation streams text_delta events and refuses redirects", async () => {
  let capturedInit: RequestInit | undefined;
  let capturedUrl = "";
  const encoder = new TextEncoder();
  const sseBody = [
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world [n1]."}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");

  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sseBody));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const model = new AnthropicEscalation({
    model: "claude-sonnet-4-5",
    apiKey: "sk-ant-test",
    fetch: fakeFetch,
  });
  const chunks: string[] = [];
  for await (const c of model.stream([
    { role: "system", content: "Be concise." },
    { role: "user", content: "Say hi." },
  ])) {
    chunks.push(c);
  }
  assert.equal(chunks.join(""), "Hello world [n1].");
  assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(capturedInit?.redirect, "error");
  assert.equal((capturedInit?.headers as Record<string, string>)["x-api-key"], "sk-ant-test");
});

test("testEscalationConnection measures streaming canary against StubEscalation", async () => {
  const res = await testEscalationConnection(
    new StubEscalation({ model: "stub-esc", family: "stub" }),
  );
  assert.equal(res.ok, true);
  assert.equal(res.streaming, true);
  assert.equal(res.model_id, "stub-esc");
  assert.equal(res.family, "stub");
  assert.ok(res.ttft_ms !== null && res.ttft_ms >= 0);
  assert.ok(res.total_ms >= 1);
  assert.ok(res.output_preview.length > 0);
});
