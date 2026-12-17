// ADR-0006 LFC-4 exit test: against a mock upstream high-fidelity MCP server
// (real Streamable HTTP on 127.0.0.1), routine queries make 0 upstream calls,
// procedural and contradiction queries fetch only 1-2 targeted upstream nodes,
// and Tier 0 masking + `lfc:external_hydration` audit chain rows are enforced.
// Plus: pointer handoff fields, federation config guard (egress consent),
// refusals (allow-list, disabled, not projected, RLS, read-only, > 2 ids), MCP tool.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import {
  createMcpHandler,
  fromJsonSchema,
  InMemoryTransport,
  McpServer,
} from "@modelcontextprotocol/server";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { buildRefundProcessGraph, projectionRefPrefix, stepId } from "@zgres/core";
import { StubEmbedder } from "@zgres/llm";
import { createMemoryServer } from "@zgres/mcp";
import { savepointTx, syncExternalGraph, upsertTenantSecret } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const PREFIX = projectionRefPrefix("acme-process-maps", "refunds/v3");
const UPSTREAM_TOKEN = "upstream-test-token-7f3a";
const LEAKY_NODE = stepId(9);
const SECRET = "AKIAIOSFODNN7EXAMPLE";
const stub = new StubEmbedder();

interface UpstreamCall {
  graph_id: string;
  node_id: string;
  auth: string | undefined;
}

/** A tiny high-fidelity upstream: get_node returns the node's full detail. */
async function startUpstream(): Promise<{
  url: string;
  calls: UpstreamCall[];
  close(): Promise<void>;
}> {
  const graph = buildRefundProcessGraph() as {
    nodes: { id: string; title: string; summary?: string; detail?: string }[];
  };
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const calls: UpstreamCall[] = [];
  let currentAuth: string | undefined;
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: "mock-process-maps", version: "0.0.0" },
      {
        capabilities: { tools: {} },
      },
    );
    server.registerTool(
      "get_node",
      {
        description: "Full high-fidelity node",
        inputSchema: fromJsonSchema<{ graph_id: string; node_id: string }>({
          type: "object",
          properties: { graph_id: { type: "string" }, node_id: { type: "string" } },
          required: ["graph_id", "node_id"],
          additionalProperties: false,
        }),
      },
      async ({ graph_id, node_id }) => {
        calls.push({ graph_id, node_id, auth: currentAuth });
        const n = byId.get(node_id);
        if (!n) return { isError: true, content: [{ type: "text", text: "no such node" }] };
        const extra =
          node_id === LEAKY_NODE
            ? `\nConsole service key ${SECRET} and escalation contact SSN 123-45-6789.\u0007`
            : "";
        return {
          content: [
            {
              type: "text",
              text: `# ${n.title}\n${n.summary ?? ""}\n${n.detail ?? ""}${extra}`,
            },
          ],
        };
      },
    );
    return server;
  });
  const http: Server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${UPSTREAM_TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    currentAuth = req.headers.authorization;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const r = await handler.fetch(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        ...(body && req.method !== "GET" ? { body } : {}),
      }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    if (r.body) for await (const c of r.body) res.write(c);
    res.end();
  });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((ok) => {
        http.closeAllConnections();
        http.close(() => ok());
      }),
  };
}

function sse(body: string): Map<string, Record<string, unknown>[]> {
  const out = new Map<string, Record<string, unknown>[]>();
  for (const block of body.split("\n\n")) {
    const ev = block.match(/^event: (.+)$/m)?.[1];
    const data = block.match(/^data: (.+)$/m)?.[1];
    if (!ev || !data) continue;
    const list = out.get(ev) ?? [];
    list.push(JSON.parse(data));
    out.set(ev, list);
  }
  return out;
}

async function noteIdOf(s: Session, nodeId: string): Promise<string> {
  await s.as("superuser");
  const r = await s.one<{ id: string }>(
    "SELECT id FROM atomic_notes WHERE tenant_id = $1 AND external_ref_id = $2 AND status = 'active'",
    [TENANT_A, `${PREFIX}${encodeURIComponent(nodeId)}`],
  );
  return r.id;
}

async function auditRows(s: Session) {
  await s.as("superuser");
  const r = await s.q<{ new_state: Record<string, unknown>; requires_review: boolean }>(
    `SELECT new_state, requires_review FROM governance_audit_log
      WHERE tenant_id = $1 AND action = 'lfc:external_hydration' ORDER BY id`,
    [TENANT_A],
  );
  return r.rows;
}

type Targets = { note_id: string; federable: boolean; procedural: boolean; reason: string }[];

test(
  "LFC-4 exit: routine 0 upstream calls, procedural/contradiction 1-2 targeted fetches, Tier 0 masking + audit",
  { skip },
  async () => {
    const upstream = await startUpstream();
    const prevEnv = process.env.ZG_TEST_UPSTREAM_TOKEN;
    process.env.ZG_TEST_UPSTREAM_TOKEN = UPSTREAM_TOKEN;
    try {
      await inTx(async (s) => {
        const tx = savepointTx(s.client, { role: "zg_api" });
        const ctx = { tenant: TENANT_A, actor: "test:lfc4" };
        const synced = await syncExternalGraph(
          { tx, embedder: stub },
          ctx,
          buildRefundProcessGraph(),
        );
        await tx(ctx, (db) =>
          upsertTenantSecret(
            db,
            {
              tenantId: TENANT_A,
              name: "process-maps-token",
              envVarName: "ZG_TEST_UPSTREAM_TOKEN",
            },
            null,
          ),
        );
        // A plain local note, no upstream pointer.
        await s.as("zg_api", TENANT_A);
        const [v] = await stub.embed(["Office wifi password rotates every quarter."]);
        await s.q(
          "INSERT INTO atomic_notes (content, ring, embedding) VALUES ($1, 'core', $2::vector)",
          ["Office wifi password rotates every quarter.", `[${(v as number[]).join(",")}]`],
        );

        const calls: { node_id: string }[] = [];
        const { token, entry } = newApiKey(TENANT_A, "lfc4");
        const adminKey = newApiKey(TENANT_A, "lfc4-admin", { admin: true });
        const keyB = newApiKey(TENANT_B, "lfc4-b");
        const auth = bearerAuth(parseApiKeys(`${entry},${adminKey.entry},${keyB.entry}`));
        const deps = {
          tx,
          embedder: stub,
          dbRole: "zg_api",
          federationAllowedHosts: ["127.0.0.1"],
          federationCallHook: (c: { node_id: string }) => calls.push(c),
          authenticate: auth,
        };
        const app = buildServer(deps);
        const H = { authorization: `Bearer ${token}` };
        const ADMIN = { authorization: `Bearer ${adminKey.token}` };
        const sourceId = synced.source_id;

        // --- Federation config: hosted endpoint needs consent; local does not.
        const hosted = await app.inject({
          method: "PUT",
          url: `/api/v1/projections/${sourceId}/federation`,
          headers: ADMIN,
          payload: { url: "https://maps.example.test/mcp", enabled: true },
        });
        assert.equal(hosted.statusCode, 409, hosted.body);
        assert.equal(hosted.json().error, "egress_consent_required");
        const plainHttp = await app.inject({
          method: "PUT",
          url: `/api/v1/projections/${sourceId}/federation`,
          headers: ADMIN,
          payload: { url: "http://maps.example.test/mcp" },
        });
        assert.equal(plainHttp.statusCode, 400, plainHttp.body);
        const member = await app.inject({
          method: "PUT",
          url: `/api/v1/projections/${sourceId}/federation`,
          headers: H,
          payload: { enabled: false },
        });
        assert.equal(member.statusCode, 403);
        const cfg = await app.inject({
          method: "PUT",
          url: `/api/v1/projections/${sourceId}/federation`,
          headers: ADMIN,
          payload: {
            url: upstream.url,
            tool: "get_node",
            secret_name: "process-maps-token",
            timeout_ms: 5000,
            enabled: true,
          },
        });
        assert.equal(cfg.statusCode, 200, cfg.body);
        assert.equal(cfg.json().federation_enabled, true);

        const recall = async (payload: Record<string, unknown>) => {
          const r = await app.inject({
            method: "POST",
            url: "/v1/memories/recall",
            headers: H,
            payload,
          });
          assert.equal(r.statusCode, 200, r.body);
          const ev = sse(r.body);
          return {
            body: r.body,
            index: ev.get("index")?.[0] as Record<string, unknown>,
            complete: ev.get("complete")?.[0] as Record<string, unknown>,
            external: ev.get("external_hydration")?.[0] as Record<string, unknown> | undefined,
          };
        };

        // --- 1. Routine queries: 0 upstream calls, even with federate on.
        const routine1 = await recall({
          query: "office wifi password rotation",
          fidelity: "index",
          external_hydration: "federate",
        });
        assert.notEqual(routine1.complete.hydration_hint, "hydrate_external_source");
        assert.equal(routine1.complete.upstream_calls, 0);
        assert.equal(routine1.external, undefined);
        const routine2 = await recall({
          query: "Who owns the step to verify the refund in the billing console?",
          fidelity: "index",
          max_hops: 1,
          external_hydration: "federate",
        });
        assert.equal(routine2.complete.procedural_detail_required, false);
        assert.equal(routine2.complete.upstream_calls, 0, JSON.stringify(routine2.complete));
        assert.equal(calls.length, 0);
        assert.equal(upstream.calls.length, 0);

        // --- 2. Procedural query: pointer handoff (default) makes no calls...
        const q = "How do I process a customer refund? Walk me through the steps.";
        const pointer = await recall({ query: q, fidelity: "index" });
        assert.equal(pointer.complete.procedural_detail_required, true);
        assert.equal(pointer.complete.hydration_hint, "hydrate_external_source");
        assert.ok(
          (pointer.complete.hydration_reasons as string[]).includes("procedural_detail_required"),
        );
        const handoff = pointer.complete.external_hydration as {
          mode: string;
          targets: Targets;
          external_ref_ids: string[];
          source_uris: string[];
        };
        assert.equal(handoff.mode, "pointer");
        assert.ok(handoff.targets.length >= 1 && handoff.targets.length <= 2);
        assert.ok(handoff.targets.every((t) => t.procedural && t.federable));
        assert.ok(handoff.external_ref_ids.every((r) => r.startsWith(PREFIX)));
        assert.equal(handoff.source_uris.length, handoff.targets.length);
        assert.deepEqual(pointer.index.external_hydration, handoff);
        assert.equal(calls.length, 0, "pointer mode never calls upstream");

        // ...and federate fetches exactly the targeted 1-2 nodes.
        const fed = await recall({ query: q, fidelity: "index", external_hydration: "federate" });
        const fedTargets = (fed.complete.external_hydration as { targets: Targets }).targets;
        assert.equal(fed.complete.upstream_calls, fedTargets.length);
        assert.equal(upstream.calls.length, fedTargets.length);
        assert.ok(upstream.calls.length >= 1 && upstream.calls.length <= 2);
        assert.ok(upstream.calls.every((c) => c.auth === `Bearer ${UPSTREAM_TOKEN}`));
        assert.ok(upstream.calls.every((c) => c.graph_id === "refunds/v3"));
        const ext = fed.external as {
          nodes: { note_id: string; status: string; content: string }[];
          upstream_calls: number;
          governance: { audit_ids: string[] };
        };
        assert.equal(ext.upstream_calls, fedTargets.length);
        assert.deepEqual(
          ext.nodes.map((n) => n.note_id),
          fedTargets.map((t) => t.note_id),
        );
        // Every fetched node is the upstream payload (headed "# <title>").
        assert.ok(ext.nodes.every((n) => n.status === "ok" && n.content.startsWith("# ")));
        assert.ok(
          upstream.calls.every(
            (c) =>
              c.node_id === "process" ||
              c.node_id.startsWith("step-") ||
              c.node_id.startsWith("exc-"),
          ),
          "procedural fetches target procedural nodes only",
        );
        assert.equal(ext.governance.audit_ids.length, 1);
        let rows = await auditRows(s);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.new_state.trigger, "recall");
        assert.equal(rows[0]?.new_state.upstream_calls, fedTargets.length);
        assert.ok(
          !JSON.stringify(rows[0]?.new_state).includes("Sub-step"),
          "audit never holds text",
        );

        // --- 3. Contradiction: a contradicts edge between the policy card and
        //        step 10 routes upstream for both sides.
        const policy = await noteIdOf(s, "policy-limit");
        const step10 = await noteIdOf(s, stepId(10));
        await s.as("superuser", TENANT_A, true);
        await s.q(
          `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
           VALUES ($1, $2, $3, 'contradicts', 0.8, 'test:lfc4')`,
          [TENANT_A, step10, policy],
        );
        const before = upstream.calls.length;
        const contra = await recall({
          query: "Refunds above 500 EUR need a manager. Approve the customer email.",
          fidelity: "index",
          max_hops: 1,
        });
        assert.equal(contra.complete.hydration_hint, "hydrate_external_source");
        assert.ok((contra.complete.hydration_reasons as string[]).includes("contradictions"));
        const ch = contra.complete.external_hydration as {
          conflict_note_ids: string[];
          targets: Targets;
        };
        assert.ok(ch.conflict_note_ids.includes(policy) && ch.conflict_note_ids.includes(step10));
        assert.ok(ch.targets.length >= 1 && ch.targets.length <= 2);
        const explicit = await app.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: ch.targets.filter((t) => t.federable).map((t) => t.note_id) },
        });
        assert.equal(explicit.statusCode, 200, explicit.body);
        assert.equal(upstream.calls.length - before, explicit.json().upstream_calls);
        assert.ok(explicit.json().upstream_calls >= 1 && explicit.json().upstream_calls <= 2);

        // --- 4. Tier 0: upstream secret/PII is masked, control chars stripped, audited for review.
        const leaky = await noteIdOf(s, LEAKY_NODE);
        const masked = await app.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: [leaky] },
        });
        assert.equal(masked.statusCode, 200, masked.body);
        assert.equal(masked.body.includes(SECRET), false);
        assert.equal(masked.body.includes("123-45-6789"), false);
        assert.equal(masked.body.includes("\\u0007"), false);
        const mj = masked.json();
        assert.ok(mj.nodes[0].content.includes("[REDACTED_SECRET_TOKEN]"));
        assert.ok(mj.nodes[0].content.includes("[REDACTED_PII]"));
        assert.ok(mj.governance.tier_0_conflicts >= 2);
        rows = await auditRows(s);
        assert.equal(rows.at(-1)?.requires_review, true);
        assert.equal(JSON.stringify(rows.at(-1)?.new_state).includes(SECRET), false);
        const chain = await s.one<{ bad: string | null }>("SELECT zg_verify_audit_chain() AS bad");
        assert.equal(chain.bad, null);

        // --- 5. Refusals, all before any network call.
        const n0 = upstream.calls.length;
        const local = await s.one<{ id: string }>(
          "SELECT id FROM atomic_notes WHERE tenant_id = $1 AND content LIKE 'Office wifi%'",
          [TENANT_A],
        );
        const three = await app.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: [policy, step10, leaky] },
        });
        assert.equal(three.statusCode, 400, "at most 2 upstream nodes per call");
        const notProjected = await app.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: [local.id] },
        });
        assert.equal(notProjected.json().nodes[0].reason, "not_projected");
        const otherTenant = await app.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: { authorization: `Bearer ${keyB.token}` },
          payload: { note_ids: [leaky] },
        });
        assert.equal(otherTenant.json().nodes[0].reason, "missing");
        const offList = buildServer({ ...deps, federationAllowedHosts: [] });
        const off = await offList.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: [leaky] },
        });
        assert.equal(off.json().nodes[0].reason, "host_not_allowed");
        const ro = buildServer({ ...deps, readOnly: true });
        const roRes = await ro.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: [leaky] },
        });
        assert.equal(roRes.statusCode, 403, "read-only demo refuses the route");
        await app.inject({
          method: "PUT",
          url: `/api/v1/projections/${sourceId}/federation`,
          headers: ADMIN,
          payload: { enabled: false },
        });
        const disabled = await app.inject({
          method: "POST",
          url: "/v1/memories/hydrate-external",
          headers: H,
          payload: { note_ids: [leaky] },
        });
        assert.equal(disabled.json().nodes[0].reason, "federation_disabled");
        assert.equal(upstream.calls.length, n0, "refusals never reach upstream");
        assert.equal(
          (
            await app.inject({
              method: "POST",
              url: "/v1/memories/recall",
              headers: H,
              payload: { query: "x", fidelity: "full", external_hydration: "federate" },
            })
          ).statusCode,
          400,
          "federate requires index fidelity",
        );

        // --- 6. MCP tool_memory_hydrate_external over the same pipeline.
        await app.inject({
          method: "PUT",
          url: `/api/v1/projections/${sourceId}/federation`,
          headers: ADMIN,
          payload: { enabled: true },
        });
        const mcpServer = createMemoryServer(
          { tx, embedder: stub, dbRole: "zg_api", federationAllowedHosts: ["127.0.0.1"] },
          { tenant: TENANT_A, actor: "lfc4-mcp" },
          { error() {} },
        );
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(st);
        const client = new Client({ name: "lfc4-test", version: "0" });
        await client.connect(ct);
        const r = await client.callTool({
          name: "tool_memory_hydrate_external",
          arguments: { note_ids: [policy] },
        });
        assert.notEqual(r.isError, true);
        const sc = r.structuredContent as { upstream_calls: number; nodes: { status: string }[] };
        assert.equal(sc.upstream_calls, 1);
        assert.equal(sc.nodes[0]?.status, "ok");
        await client.close();
        await app.close();
        await offList.close();
        await ro.close();
      });
    } finally {
      if (prevEnv === undefined) delete process.env.ZG_TEST_UPSTREAM_TOKEN;
      else process.env.ZG_TEST_UPSTREAM_TOKEN = prevEnv;
      await upstream.close();
    }
  },
);
