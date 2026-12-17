import assert from "node:assert/strict";
import { test } from "node:test";
import { MetricsRegistry, Tracer } from "@zgres/core";
import { StubEmbedder } from "@zgres/llm";
import type { TxRunner } from "@zgres/store";
import { buildServer } from "../src/server.ts";

const unusedTx: TxRunner = async () => {
  throw new Error("tx should not be called");
};

test("/metrics returns Prometheus text and propagates W3C traceparent headers", async () => {
  const metrics = new MetricsRegistry();
  const tracer = new Tracer({ serviceName: "zettel-api-test", otlpEndpoint: null });
  const app = buildServer({
    tx: unusedTx,
    embedder: new StubEmbedder(),
    authenticate: () => null,
    metrics,
    tracer,
  });

  const incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const hz = await app.inject({
    method: "GET",
    url: "/healthz",
    headers: { traceparent: incoming },
  });
  assert.equal(hz.statusCode, 200);
  const replyTp = hz.headers.traceparent;
  assert.equal(typeof replyTp, "string");
  assert.ok(String(replyTp).startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-"));

  const m = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(m.statusCode, 200);
  assert.match(String(m.headers["content-type"]), /text\/plain/);
  assert.match(
    m.body,
    /zgres_http_requests_total\{method="GET",route="\/healthz",status="200"\} 1/,
  );

  const spans = tracer.recentSpans(10);
  assert.ok(spans.some((s) => s.traceId === "4bf92f3577b34da6a3ce929d0e0e4736"));
  await app.close();
});

test("/v1/governance/health and /v1/governance/audit/checkpoints enforce auth and admin roles", async () => {
  const app = buildServer({
    tx: unusedTx,
    embedder: new StubEmbedder(),
    authenticate: (auth) =>
      auth === "Bearer member"
        ? { tenant: "11111111-1111-4111-8111-111111111111", actor: "m", admin: false }
        : null,
  });

  const unauth = await app.inject({ method: "GET", url: "/v1/governance/health" });
  assert.equal(unauth.statusCode, 401);

  const cpUnauth = await app.inject({ method: "GET", url: "/v1/governance/audit/checkpoints" });
  assert.equal(cpUnauth.statusCode, 401);

  const cpMemberPost = await app.inject({
    method: "POST",
    url: "/v1/governance/audit/checkpoints",
    headers: { authorization: "Bearer member" },
  });
  assert.equal(cpMemberPost.statusCode, 403);
  await app.close();
});
