import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatTraceparent,
  MetricsRegistry,
  parseTraceparent,
  Tracer,
} from "../src/observability.ts";

test("MetricsRegistry renders valid Prometheus text format for counters, gauges, and histograms", () => {
  const reg = new MetricsRegistry();
  reg.httpRequests.inc({ method: "POST", route: "/v1/memories/recall", status: "200" }, 3);
  reg.recallDurationMs.observe(32, { route: "/v1/memories/recall" });
  reg.recallDurationMs.observe(180, { route: "/v1/memories/recall" });
  reg.gateVerdicts.inc({ outcome: "passed" });
  reg.ringNotes.set(42, { tenant: "t1", ring: "core" });
  reg.sleepLagMinutes.set(12.5, { tenant: "t1" });

  const text = reg.renderPrometheus();
  assert.match(text, /# TYPE zgres_http_requests_total counter/);
  assert.match(
    text,
    /zgres_http_requests_total\{method="POST",route="\/v1\/memories\/recall",status="200"\} 3/,
  );
  assert.match(text, /# TYPE zgres_recall_duration_ms histogram/);
  assert.match(text, /zgres_recall_duration_ms_bucket\{le="45",route="\/v1\/memories\/recall"\} 1/);
  assert.match(
    text,
    /zgres_recall_duration_ms_bucket\{le="\+Inf",route="\/v1\/memories\/recall"\} 2/,
  );
  assert.match(text, /zgres_recall_duration_ms_sum\{route="\/v1\/memories\/recall"\} 212/);
  assert.match(text, /zgres_ring_notes\{ring="core",tenant="t1"\} 42/);
  assert.match(text, /zgres_sleep_lag_minutes\{tenant="t1"\} 12\.5/);
});

test("W3C traceparent parsing, formatting, and OTLP span payload generation", () => {
  const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const parsed = parseTraceparent(valid);
  assert.ok(parsed);
  assert.equal(parsed.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(parsed.spanId, "00f067aa0ba902b7");
  assert.equal(formatTraceparent(parsed), valid);

  assert.equal(parseTraceparent("invalid"), null);
  assert.equal(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), null);

  const tracer = new Tracer({ serviceName: "zettel-api-test", otlpEndpoint: null });
  const span = tracer.startSpan("recall", {
    parent: parsed,
    attributes: { "zgres.max_hops": 3, "zgres.escalated": false },
  });
  span.setAttribute("zgres.context_notes", 5);
  span.setStatus("OK");
  const finished = span.end();
  assert.ok(finished);
  assert.equal(finished.traceId, parsed.traceId);
  assert.equal(finished.parentSpanId, parsed.spanId);
  assert.equal(tracer.recentSpans(10).length, 1);

  const otlp = tracer.toOtlpPayload([finished]) as {
    resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
  };
  assert.equal(otlp.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.name, "recall");
});
