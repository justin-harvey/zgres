// M7: interactive decision-tree routing (route_sessions, qualifying_question,
// 15-minute TTL, HTTP 410 on expiry, REST + MCP resume, worker sweep).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { createMemoryServer } from "@zgres/mcp";
import { expireRouteSessions, savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();
const quiet = { error() {} };

async function note(
  s: Session,
  tenant: string,
  content: string,
  opts: { summary?: string; routingPrompt?: string } = {},
): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  const r = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, summary, routing_prompt, embedding, ring)
     VALUES ($1, $2, $3, $4::vector, 'core') RETURNING id`,
    [content, opts.summary ?? null, opts.routingPrompt ?? null, toVectorLiteral(v as number[])],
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

function api(s: Session, tenant = TENANT_A) {
  const { token, entry } = newApiKey(tenant, `agent-${tenant.slice(0, 4)}`);
  const app = buildServer({
    tx: savepointTx(s.client, { role: "zg_api" }),
    embedder: stub,
    chat: new StubChat(),
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

/** Builds a hub with two branches (and a leaf under branch 1) for Tenant A. */
async function buildAmbiguousGraph(s: Session, w1 = 0.86, w2 = 0.81, routingPrompt?: string) {
  const hub = await note(
    s,
    TENANT_A,
    "Quasarhub index covering recursive cycle prevention in pgvector.",
    { routingPrompt },
  );
  const sqlBranch = await note(
    s,
    TENANT_A,
    "SQL CTE cycle guard uses an ARRAY path accumulator in PostgreSQL.",
    { summary: "SQL CTE Cycle Guard" },
  );
  const sqlLeaf = await note(
    s,
    TENANT_A,
    "Path arrays check WHERE target_id <> ALL(path) to stop cycles cleanly.",
  );
  const appBranch = await note(
    s,
    TENANT_A,
    "Application-level graph traversal tracks visited IDs in a Set.",
    { summary: "Client-side Visited Set" },
  );
  await edge(s, TENANT_A, hub, sqlBranch, w1);
  await edge(s, TENANT_A, sqlBranch, sqlLeaf, 0.9);
  await edge(s, TENANT_A, hub, appBranch, w2);
  return { hub, sqlBranch, sqlLeaf, appBranch };
}

test(
  "interactive=true pauses at ambiguous hub, emits qualifying_question, and resumes along chosen branch",
  { skip },
  async () => {
    await inTx(async (s) => {
      const { hub, sqlBranch, sqlLeaf, appBranch } = await buildAmbiguousGraph(
        s,
        0.86,
        0.81,
        "Are you targeting SQL CTE cycle prevention or client-side traversal?",
      );
      const { app, headers } = api(s);

      // Step 1: interactive recall pauses and persists a pending route_session.
      const pauseRes = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "quasarhub recursive cycle prevention", interactive: true },
      });
      assert.equal(pauseRes.statusCode, 200, pauseRes.body);
      const pauseEvents = parseSse(pauseRes.body);
      assert.deepEqual(
        pauseEvents.map((e) => e.event),
        ["traversal_trace", "qualifying_question", "complete"],
      );
      assert.equal(pauseEvents[0]?.data.interactive, "paused");
      assert.equal(pauseEvents[0]?.data.hub_note_id, hub);

      const q = pauseEvents[1]?.data as {
        route_session_id: string;
        hub_note_id: string;
        question: string;
        candidate_branches: { branch_id: string; label: string; score: number }[];
        confidence_delta: number;
        expires_at: string;
      };
      assert.equal(q.hub_note_id, hub);
      assert.equal(
        q.question,
        "Are you targeting SQL CTE cycle prevention or client-side traversal?",
      );
      assert.equal(q.confidence_delta, 0.05);
      assert.deepEqual(
        q.candidate_branches.map((b) => [b.branch_id, b.label, b.score]),
        [
          [sqlBranch, "SQL CTE Cycle Guard", 0.86],
          [appBranch, "Client-side Visited Set", 0.81],
        ],
      );
      assert.equal(pauseEvents[2]?.data.finish_reason, "awaiting_clarification");
      assert.equal(pauseEvents[2]?.data.route_session_id, q.route_session_id);

      // Invalid branch returns 400 and leaves the session pending.
      const badBranch = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: {
          query: "quasarhub recursive cycle prevention",
          route_session_id: q.route_session_id,
          selected_branch_id: sqlLeaf,
        },
      });
      assert.equal(badBranch.statusCode, 400);
      assert.deepEqual(badBranch.json(), { error: "invalid_branch_id" });

      // Step 2: resume along sqlBranch; walks hub -> sqlBranch -> sqlLeaf, excluding appBranch.
      const resumeRes = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: {
          query: "quasarhub recursive cycle prevention",
          route_session_id: q.route_session_id,
          selected_branch_id: sqlBranch,
        },
      });
      assert.equal(resumeRes.statusCode, 200, resumeRes.body);
      const resumeEvents = parseSse(resumeRes.body);
      const trace = resumeEvents.find((e) => e.event === "traversal_trace")?.data;
      const complete = resumeEvents.find((e) => e.event === "complete")?.data as {
        finish_reason: string;
        context_note_ids: string[];
      };
      assert.equal(trace?.interactive, "resumed");
      assert.equal(trace?.route_session_id, q.route_session_id);
      assert.equal(trace?.selected_branch_id, sqlBranch);
      assert.equal(complete.finish_reason, "stop");
      assert.ok(complete.context_note_ids.includes(hub));
      assert.ok(complete.context_note_ids.includes(sqlBranch));
      assert.ok(complete.context_note_ids.includes(sqlLeaf));
      assert.ok(!complete.context_note_ids.includes(appBranch));

      // Reusing a resolved session returns 409.
      const again = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: {
          query: "quasarhub recursive cycle prevention",
          route_session_id: q.route_session_id,
          selected_branch_id: sqlBranch,
        },
      });
      assert.equal(again.statusCode, 409);
      assert.deepEqual(again.json(), { error: "route_session_already_resolved" });
    });
  },
);

test("interactive=false auto-walks and clear margin does not pause", { skip }, async () => {
  await inTx(async (s) => {
    await buildAmbiguousGraph(s, 0.86, 0.81);
    const { app, headers } = api(s);

    // interactive=false bypasses pausing even when branches are close.
    const autoRes = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "quasarhub recursive cycle prevention", interactive: false },
    });
    assert.equal(autoRes.statusCode, 200);
    const autoEvents = parseSse(autoRes.body);
    assert.ok(!autoEvents.some((e) => e.event === "qualifying_question"));
    assert.equal(autoEvents.at(-1)?.data.finish_reason, "stop");

    // No route_sessions row was written.
    await s.as("zg_api", TENANT_A);
    const count = await s.one<{ n: string }>("SELECT count(*) AS n FROM route_sessions");
    assert.equal(Number(count.n), 0);

    // Raise margin gap: 0.90 vs 0.60 (delta 0.30 >= 0.12) does not pause even with interactive=true.
    const hub2 = await note(s, TENANT_A, "Vortexhub clear winner test hub.");
    const strong = await note(s, TENANT_A, "Strong branch fact.");
    const weak = await note(s, TENANT_A, "Weak branch fact.");
    await edge(s, TENANT_A, hub2, strong, 0.9);
    await edge(s, TENANT_A, hub2, weak, 0.6);

    const clearRes = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "vortexhub clear winner", interactive: true },
    });
    assert.equal(clearRes.statusCode, 200);
    const clearEvents = parseSse(clearRes.body);
    assert.ok(!clearEvents.some((e) => e.event === "qualifying_question"));
    assert.equal(clearEvents[0]?.data.interactive, "clear");
    assert.equal(clearEvents.at(-1)?.data.finish_reason, "stop");
  });
});

test(
  "expired route session returns HTTP 410, RLS isolates tenants, and worker sweep cleans up",
  { skip },
  async () => {
    await inTx(async (s) => {
      const { sqlBranch } = await buildAmbiguousGraph(s, 0.85, 0.82);
      const a = api(s, TENANT_A);
      const b = api(s, TENANT_B);

      const pauseRes = await a.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: a.headers,
        payload: { query: "quasarhub recursive cycle prevention", interactive: true },
      });
      const q = parseSse(pauseRes.body).find((e) => e.event === "qualifying_question")?.data as {
        route_session_id: string;
        question: string;
      };
      // Without hub routing_prompt, deterministic question lists the branch labels.
      assert.ok(q.question.includes("SQL CTE Cycle Guard"));
      assert.ok(q.question.includes("Client-side Visited Set"));

      // Tenant B cannot see or resume Tenant A's session (RLS -> 404).
      const cross = await b.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: b.headers,
        payload: {
          query: "quasarhub recursive cycle prevention",
          route_session_id: q.route_session_id,
          selected_branch_id: sqlBranch,
        },
      });
      assert.equal(cross.statusCode, 404);
      assert.deepEqual(cross.json(), { error: "route_session_not_found" });

      // Backdate expires_at past now -> resume returns HTTP 410 and persists status = 'expired'.
      await s.as("superuser");
      await s.q(
        "UPDATE route_sessions SET expires_at = clock_timestamp() - interval '1 minute' WHERE session_id = $1",
        [q.route_session_id],
      );

      const expiredRes = await a.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: a.headers,
        payload: {
          query: "quasarhub recursive cycle prevention",
          route_session_id: q.route_session_id,
          selected_branch_id: sqlBranch,
        },
      });
      assert.equal(expiredRes.statusCode, 410);
      assert.deepEqual(expiredRes.json(), { error: "route_session_expired" });

      await s.as("zg_api", TENANT_A);
      const row = await s.one<{ status: string }>(
        "SELECT status FROM route_sessions WHERE session_id = $1",
        [q.route_session_id],
      );
      assert.equal(row.status, "expired");

      // Create a second overdue pending session and verify the worker sweep expires it
      // without deleting recently expired rows, then deletes rows older than retention.
      const pause2 = await a.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: a.headers,
        payload: { query: "quasarhub recursive cycle prevention", interactive: true },
      });
      const q2 = parseSse(pause2.body).find((e) => e.event === "qualifying_question")?.data as {
        route_session_id: string;
      };
      await s.as("superuser");
      await s.q(
        "UPDATE route_sessions SET expires_at = clock_timestamp() - interval '2 minutes' WHERE session_id = $1",
        [q2.route_session_id],
      );
      await s.q(
        "UPDATE route_sessions SET expires_at = clock_timestamp() - interval '30 hours' WHERE session_id = $1",
        [q.route_session_id],
      );

      const swept = await expireRouteSessions(
        { tx: savepointTx(s.client, { role: "zg_worker" }) },
        24,
      );
      assert.equal(swept.expired, 1);
      assert.equal(swept.deleted, 1);

      // Recently expired q2 is still present (returns 410); 30h-old q1 was pruned (404).
      const still410 = await a.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: a.headers,
        payload: {
          query: "quasarhub recursive cycle prevention",
          route_session_id: q2.route_session_id,
          selected_branch_id: sqlBranch,
        },
      });
      assert.equal(still410.statusCode, 410);
    });
  },
);

test("MCP tool_memory_recall pauses with qualifying_question and resumes", { skip }, async () => {
  await inTx(async (s) => {
    const { sqlBranch, sqlLeaf, appBranch } = await buildAmbiguousGraph(s, 0.87, 0.83);
    const server = createMemoryServer(
      { tx: savepointTx(s.client, { role: "zg_api" }), embedder: stub, chat: new StubChat() },
      { tenant: TENANT_A, actor: "mcp-agent", admin: false },
      quiet,
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "zg-route-test", version: "0" });
    await client.connect(ct);

    const paused = await client.callTool({
      name: "tool_memory_recall",
      arguments: { query: "quasarhub recursive cycle prevention", interactive: true },
    });
    assert.notEqual(paused.isError, true);
    const pData = paused.structuredContent as {
      finish_reason: string;
      qualifying_question: {
        route_session_id: string;
        candidate_branches: { branch_id: string }[];
      };
    };
    assert.equal(pData.finish_reason, "awaiting_clarification");
    assert.equal(pData.qualifying_question.candidate_branches.length, 2);

    const resumed = await client.callTool({
      name: "tool_memory_recall",
      arguments: {
        query: "quasarhub recursive cycle prevention",
        route_session_id: pData.qualifying_question.route_session_id,
        selected_branch_id: sqlBranch,
      },
    });
    assert.notEqual(resumed.isError, true);
    const rData = resumed.structuredContent as {
      finish_reason: string;
      context_note_ids: string[];
    };
    assert.equal(rData.finish_reason, "stop");
    assert.ok(rData.context_note_ids.includes(sqlBranch));
    assert.ok(rData.context_note_ids.includes(sqlLeaf));
    assert.ok(!rData.context_note_ids.includes(appBranch));

    // Reusing resolved session via MCP returns isError with route_session_already_resolved.
    const dup = await client.callTool({
      name: "tool_memory_recall",
      arguments: {
        query: "quasarhub recursive cycle prevention",
        route_session_id: pData.qualifying_question.route_session_id,
        selected_branch_id: sqlBranch,
      },
    });
    assert.equal(dup.isError, true);
    assert.equal(
      (dup.structuredContent as { error: string }).error,
      "route_session_already_resolved",
    );
  });
});
