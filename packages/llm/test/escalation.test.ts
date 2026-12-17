import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  EscalationError,
  escalationFromEnv,
  OpenAiCompatibleEscalation,
  StubEscalation,
} from "../src/index.ts";

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = "";
  for await (const p of it) s += p;
  return s;
}

async function serve(
  handler: (
    req: { url: string; headers: IncomingHttpHeaders; body: unknown },
    res: ServerResponse,
  ) => void,
) {
  const seen: { url: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const entry = {
        url: req.url ?? "",
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      };
      seen.push(entry);
      handler(entry, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

const delta = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

test("StubEscalation exposes metadata and quotes context blocks deterministically", async () => {
  const esc = new StubEscalation({ model: "qwen3-stub", family: "qwen" });
  assert.equal(esc.model, "qwen3-stub");
  assert.equal(esc.family, "qwen");
  assert.equal(esc.endpointKind, "stub");
  const user =
    "Memory notes:\n\n[1] (core ring, tier 2, anchor)\nEscalation works. Extra.\n\nQuestion: x";
  const out = await collect(esc.stream([{ role: "user", content: user }]));
  assert.equal(out, "Escalation works. [1]");
});

test("OpenAiCompatibleEscalation streams SSE, sends Bearer auth, and handles /v1 base URLs", async () => {
  const s = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(delta("Answer "));
    res.write(delta("[1]"));
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const esc = new OpenAiCompatibleEscalation({
      baseUrl: `${s.url}/v1`,
      model: "qwen3-30b-a3b",
      family: "qwen",
      apiKey: "secret-key",
    });
    assert.equal(esc.endpointKind, "openai_compatible");
    const out = await collect(esc.stream([{ role: "user", content: "hi" }], { maxTokens: 128 }));
    assert.equal(out, "Answer [1]");
    assert.equal(s.seen[0]?.url, "/v1/chat/completions");
    assert.equal(s.seen[0]?.headers.authorization, "Bearer secret-key");
    const body = s.seen[0]?.body as { model: string; stream: boolean; max_tokens: number };
    assert.equal(body.model, "qwen3-30b-a3b");
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 128);
  } finally {
    await s.close();
  }
});

test("OpenAiCompatibleEscalation refuses redirects and surfaces HTTP errors and timeouts", async () => {
  const redir = await serve((_req, res) => {
    res.writeHead(302, { location: "http://127.0.0.1:1/evil" });
    res.end();
  });
  const bad = await serve((_req, res) => {
    res.writeHead(503);
    res.end("overloaded");
  });
  const slow = await serve((_req, _res) => {
    // Intentionally never responds.
  });
  try {
    const escRedir = new OpenAiCompatibleEscalation({
      baseUrl: redir.url,
      model: "m",
      family: "qwen",
    });
    await assert.rejects(
      collect(escRedir.stream([{ role: "user", content: "q" }])),
      (err: unknown) => err instanceof EscalationError && err.code === "network_error",
    );

    const escBad = new OpenAiCompatibleEscalation({
      baseUrl: bad.url,
      model: "m",
      family: "qwen",
    });
    await assert.rejects(
      collect(escBad.stream([{ role: "user", content: "q" }])),
      (err: unknown) => err instanceof EscalationError && err.code === "http_error",
    );

    const escSlow = new OpenAiCompatibleEscalation({
      baseUrl: slow.url,
      model: "m",
      family: "qwen",
      timeoutMs: 80,
    });
    const t0 = performance.now();
    await assert.rejects(
      collect(escSlow.stream([{ role: "user", content: "q" }])),
      (err: unknown) => err instanceof EscalationError && err.code === "timeout",
    );
    assert.ok(performance.now() - t0 < 1000, "timeout must abort promptly");
  } finally {
    await Promise.all([redir.close(), bad.close(), slow.close()]);
  }
});

test("escalationFromEnv returns null when unset, stub when 'stub', and OpenAI-compat for URLs", () => {
  assert.equal(escalationFromEnv({}), null);

  const stub = escalationFromEnv({
    ZG_ESCALATION_URL: "stub",
    ZG_ESCALATION_MODEL: "custom-stub",
    ZG_ESCALATION_FAMILY: "qwen",
    ZG_ESCALATION_TIMEOUT_MS: "2500",
  });
  assert.ok(stub instanceof StubEscalation);
  assert.equal(stub.model, "custom-stub");
  assert.equal(stub.family, "qwen");
  assert.equal(stub.timeoutMs, 2500);

  const remote = escalationFromEnv({
    ZG_ESCALATION_URL: "http://127.0.0.1:8083",
    ZG_ESCALATION_MODEL: "qwen3-30b-a3b",
    ZG_ESCALATION_FAMILY: "qwen",
    ZG_ESCALATION_API_KEY: "k",
    ZG_ESCALATION_TIMEOUT_MS: "5000",
  });
  assert.ok(remote instanceof OpenAiCompatibleEscalation);
  assert.equal(remote.model, "qwen3-30b-a3b");
  assert.equal(remote.family, "qwen");
  assert.equal(remote.timeoutMs, 5000);
});
