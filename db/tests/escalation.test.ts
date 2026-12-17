// M7 ESC-1: two-tier online cascade plumbing (ADR-0004).
// Tests all three triggers (contradictions > 0, hops == 3, high ambiguity),
// no escalation when unset, timeout and error fallback within timeout_ms,
// REST SSE + MCP disclosure, system_event_log rows, and OutputGate on
// escalated text.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import {
  type ChatMessage,
  type ChatOptions,
  type EscalationModel,
  OpenAiCompatibleEscalation,
  StubChat,
  StubEmbedder,
  StubEscalation,
  toVectorLiteral,
} from "@zgres/llm";
import { createMemoryServer } from "@zgres/mcp";
import { savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();
const quiet = { error() {} };

async function note(s: Session, tenant: string, content: string): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  const r = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring)
     VALUES ($1, $2::vector, 'core') RETURNING id`,
    [content, toVectorLiteral(v as number[])],
  );
  return r.id;
}

async function edge(
  s: Session,
  tenant: string,
  from: string,
  to: string,
  weight: number,
  type = "extends",
): Promise<void> {
  await s.as("zg_api", tenant);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, $3, $4)`,
    [from, to, type, weight],
  );
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}
function parseSse(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .filter((b) => b.trim())
    .map((b) => {
      const event = b.match(/^event: (.+)$/m)?.[1] ?? "";
      const data = JSON.parse(b.match(/^data: (.+)$/m)?.[1] ?? "null");
      return { event, data };
    });
}

function api(
  s: Session,
  opts: { escalation?: EscalationModel | null; escalationTimeoutMs?: number } = {},
) {
  const { token, entry } = newApiKey(TENANT_A, "agent-esc");
  const app = buildServer({
    tx: savepointTx(s.client, { role: "zg_api" }),
    embedder: stub,
    chat: new StubChat(),
    escalation: opts.escalation,
    escalationTimeoutMs: opts.escalationTimeoutMs,
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

test(
  "ESC-1: unset escalation never escalates; contradiction trigger escalates over REST and MCP",
  { skip },
  () =>
    inTx(async (s) => {
      const a = await note(
        s,
        TENANT_A,
        "Zirconium cache TTL policy is strictly 60 seconds in production.",
      );
      const b = await note(s, TENANT_A, "Zirconium cache TTL policy is 300 seconds in production.");
      await edge(s, TENANT_A, a, b, 0.9, "contradicts");

      // 1. Unset escalation -> fast model only, no disclosure, no event row.
      const { app: appNone, headers: hNone } = api(s);
      const rNone = await appNone.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: hNone,
        payload: { query: "zirconium cache TTL policy", max_hops: 2 },
      });
      assert.equal(rNone.statusCode, 200);
      const cNone = parseSse(rNone.body).find((e) => e.event === "complete")?.data;
      assert.equal(cNone?.model, "stub-extractive-v1");
      assert.equal(cNone?.escalated, undefined);
      assert.equal(cNone?.escalation_skipped, undefined);

      // 2. StubEscalation -> escalates on contradictions > 0 and logs system_event_log.
      const esc = new StubEscalation({ model: "qwen3-30b-stub", family: "qwen" });
      const { app, headers } = api(s, { escalation: esc });
      const rEsc = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "zirconium cache TTL policy", max_hops: 2 },
      });
      assert.equal(rEsc.statusCode, 200);
      const cEsc = parseSse(rEsc.body).find((e) => e.event === "complete")?.data;
      assert.equal(cEsc?.model, "qwen3-30b-stub");
      const disc = cEsc?.escalated as Record<string, unknown>;
      assert.equal(disc?.reason, "contradictions");
      assert.equal(disc?.model_id, "qwen3-30b-stub");
      assert.equal(disc?.family, "qwen");
      assert.equal(typeof disc?.latency_ms, "number");

      await s.as("zg_api", TENANT_A);
      const ev = await s.one<{ event_type: string; payload: Record<string, unknown> }>(
        `SELECT event_type, payload FROM system_event_log
        WHERE event_type = 'recall_escalated' ORDER BY id DESC LIMIT 1`,
      );
      assert.equal(ev.payload.reason, "contradictions");
      assert.equal(ev.payload.model_id, "qwen3-30b-stub");

      // 3. Same recall through MCP tool_memory_recall carries `escalated`.
      const server = createMemoryServer(
        {
          tx: savepointTx(s.client, { role: "zg_api" }),
          embedder: stub,
          chat: new StubChat(),
          escalation: esc,
        },
        { tenant: TENANT_A, actor: "agent-mcp", admin: false },
        quiet,
      );
      const client = new Client({ name: "esc-test", version: "0.0.1" });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(sT), client.connect(cT)]);
      try {
        const res = await client.callTool({
          name: "tool_memory_recall",
          arguments: { query: "zirconium cache TTL policy", max_hops: 2 },
        });
        assert.equal(res.isError, undefined);
        const out = res.structuredContent as Record<string, unknown>;
        assert.equal(out.model, "qwen3-30b-stub");
        assert.equal((out.escalated as Record<string, unknown>)?.reason, "contradictions");
      } finally {
        await client.close();
        await server.close();
      }
    }),
);

test("ESC-1: hops == 3 trigger escalates only when depth 3 is reached", { skip }, () =>
  inTx(async (s) => {
    const n0 = await note(s, TENANT_A, "Kryptonbridge entry gateway for telemetry routing.");
    const n1 = await note(s, TENANT_A, "Stage one buffer normalises incoming frames.");
    const n2 = await note(s, TENANT_A, "Stage two aggregator batches metrics every second.");
    const n3 = await note(s, TENANT_A, "Stage three sink persists batches to cold storage.");
    await edge(s, TENANT_A, n0, n1, 0.95);
    await edge(s, TENANT_A, n1, n2, 0.95);
    await edge(s, TENANT_A, n2, n3, 0.95);

    const esc = new StubEscalation({ model: "qwen3-30b-stub", family: "qwen" });
    const { app, headers } = api(s, { escalation: esc });

    // max_hops: 2 -> max depth is 2, should NOT escalate.
    const r2 = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "kryptonbridge entry gateway", max_hops: 2 },
    });
    const c2 = parseSse(r2.body).find((e) => e.event === "complete")?.data;
    assert.equal(c2?.model, "stub-extractive-v1");
    assert.equal(c2?.escalated, undefined);

    // max_hops: 3 -> reaches depth 3, MUST escalate with reason "max_hops".
    const r3 = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "kryptonbridge entry gateway", max_hops: 3 },
    });
    const c3 = parseSse(r3.body).find((e) => e.event === "complete")?.data;
    assert.equal(c3?.model, "qwen3-30b-stub");
    assert.equal((c3?.escalated as Record<string, unknown>)?.reason, "max_hops");
  }),
);

test(
  "ESC-1: ambiguity trigger escalates non-interactive recall without creating route_sessions",
  { skip },
  () =>
    inTx(async (s) => {
      const hub = await note(s, TENANT_A, "Nebulahub deployment runbook for regional clusters.");
      const b1 = await note(s, TENANT_A, "Blue region uses active-active failover.");
      const b2 = await note(s, TENANT_A, "Green region uses cold standby failover.");
      await edge(s, TENANT_A, hub, b1, 0.86);
      await edge(s, TENANT_A, hub, b2, 0.81); // delta 0.05 < default margin 0.12

      const esc = new StubEscalation({ model: "qwen3-30b-stub", family: "qwen" });
      const { app, headers } = api(s, { escalation: esc });

      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "nebulahub deployment runbook", max_hops: 1 },
      });
      assert.equal(r.statusCode, 200);
      const c = parseSse(r.body).find((e) => e.event === "complete")?.data;
      assert.equal(c?.model, "qwen3-30b-stub");
      assert.equal((c?.escalated as Record<string, unknown>)?.reason, "ambiguity");

      // Non-interactive recall must NOT leave a route_sessions row behind.
      await s.as("zg_api", TENANT_A);
      const count = await s.one<{ n: string }>("SELECT count(*)::text AS n FROM route_sessions");
      assert.equal(Number(count.n), 0);
    }),
);

test(
  "ESC-1: hanging or failing escalation falls back to fast model within timeout (D7)",
  { skip },
  () =>
    inTx(async (s) => {
      const a = await note(s, TENANT_A, "Cobaltvault rotation window is 24 hours.");
      const b = await note(s, TENANT_A, "Cobaltvault rotation window is 72 hours.");
      await edge(s, TENANT_A, a, b, 0.9, "contradicts");

      // Hanging server -> triggers timeout fallback within escalationTimeoutMs.
      const slowSrv = createServer((_req, _res) => {
        // Never responds.
      });
      const badSrv = createServer((_req, res) => {
        res.writeHead(503);
        res.end("down");
      });
      await Promise.all([
        new Promise<void>((r) => slowSrv.listen(0, "127.0.0.1", r)),
        new Promise<void>((r) => badSrv.listen(0, "127.0.0.1", r)),
      ]);
      const slowUrl = `http://127.0.0.1:${(slowSrv.address() as AddressInfo).port}`;
      const badUrl = `http://127.0.0.1:${(badSrv.address() as AddressInfo).port}`;

      try {
        const slowEsc = new OpenAiCompatibleEscalation({
          baseUrl: slowUrl,
          model: "qwen3-slow",
          family: "qwen",
          timeoutMs: 120,
        });
        const { app: appSlow, headers: hSlow } = api(s, {
          escalation: slowEsc,
          escalationTimeoutMs: 120,
        });
        const t0 = performance.now();
        const rSlow = await appSlow.inject({
          method: "POST",
          url: "/v1/memories/recall",
          headers: hSlow,
          payload: { query: "cobaltvault rotation window", max_hops: 2 },
        });
        const elapsed = performance.now() - t0;
        assert.equal(rSlow.statusCode, 200);
        assert.ok(elapsed < 2000, `expected prompt timeout fallback, took ${elapsed} ms`);
        const eventsSlow = parseSse(rSlow.body);
        const completeSlow = eventsSlow.find((e) => e.event === "complete")?.data;
        assert.equal(completeSlow?.finish_reason, "stop");
        assert.equal(completeSlow?.model, "stub-extractive-v1");
        assert.equal(completeSlow?.escalated, undefined);
        assert.deepEqual(completeSlow?.escalation_skipped, { reason: "timeout" });
        assert.equal(
          eventsSlow.some((e) => e.event === "error"),
          false,
          "fallback must not emit an error event",
        );

        // 503 server -> falls back with escalation_skipped: { reason: "error" }.
        const badEsc = new OpenAiCompatibleEscalation({
          baseUrl: badUrl,
          model: "qwen3-down",
          family: "qwen",
        });
        const { app: appBad, headers: hBad } = api(s, { escalation: badEsc });
        const rBad = await appBad.inject({
          method: "POST",
          url: "/v1/memories/recall",
          headers: hBad,
          payload: { query: "cobaltvault rotation window", max_hops: 2 },
        });
        const completeBad = parseSse(rBad.body).find((e) => e.event === "complete")?.data;
        assert.equal(completeBad?.finish_reason, "stop");
        assert.equal(completeBad?.model, "stub-extractive-v1");
        assert.deepEqual(completeBad?.escalation_skipped, { reason: "error" });

        await s.as("zg_api", TENANT_A);
        const skippedRows = await s.q<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM system_event_log
          WHERE event_type = 'recall_escalation_skipped' ORDER BY id`,
        );
        assert.equal(skippedRows.rows.length, 2);
        assert.equal(skippedRows.rows[0]?.payload.reason, "timeout");
        assert.equal(skippedRows.rows[1]?.payload.reason, "error");
      } finally {
        await Promise.all([
          new Promise<void>((r) => {
            slowSrv.closeAllConnections();
            slowSrv.close(() => r());
          }),
          new Promise<void>((r) => {
            badSrv.closeAllConnections();
            badSrv.close(() => r());
          }),
        ]);
      }
    }),
);

test("ESC-1: post-check OutputGate still masks and audits escalated output", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, TENANT_A, "Platinumkey credential policy forbids raw keys.");
    const b = await note(s, TENANT_A, "Platinumkey credential policy allows temporary tokens.");
    await edge(s, TENANT_A, a, b, 0.9, "contradicts");

    const leakyEscalation: EscalationModel = {
      model: "leaky-escalation-v1",
      family: "qwen",
      endpointKind: "stub",
      async *stream(_messages: readonly ChatMessage[], _opts?: ChatOptions) {
        yield "The key is AKIAIOSFODNN7EXAMPLE in production [1].";
      },
    };

    const { app, headers } = api(s, { escalation: leakyEscalation });
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "platinumkey credential policy", max_hops: 2 },
    });
    assert.equal(r.statusCode, 200);
    const events = parseSse(r.body);
    const text = events
      .filter((e) => e.event === "delta")
      .map((e) => String(e.data.token))
      .join("");
    assert.equal(text.includes("AKIAIOSFODNN7EXAMPLE"), false, "secret must be masked");
    const gov = events.find(
      (e) => e.event === "governance_status" && e.data.phase === "final",
    )?.data;
    assert.equal(gov?.post_check, "remediated");
    assert.ok(gov?.audit_id, "masked escalated output must be audited");
    const complete = events.find((e) => e.event === "complete")?.data;
    assert.equal(complete?.model, "leaky-escalation-v1");
    assert.equal((complete?.escalated as Record<string, unknown>)?.reason, "contradictions");

    await s.as("zg_api", TENANT_A);
    const audit = await s.one<{ new_state: Record<string, unknown> }>(
      "SELECT new_state FROM governance_audit_log WHERE id = $1",
      [gov?.audit_id],
    );
    assert.equal(audit.new_state.model, "leaky-escalation-v1");
  }),
);
