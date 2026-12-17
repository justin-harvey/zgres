// ADR-0006 LFC-1 & LFC-2: summary-first recall, on-demand hydration with RLS +
// Tier 0 masking + token_budget, zero-token interactive disambiguation, and
// deterministic hydration_hint across core, contradicts, and external-pointer fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { bearerAuth, buildServer, type Caller, newApiKey, parseApiKeys } from "@zgres/api";
import { type ChatModel, StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { createMemoryServer } from "@zgres/mcp";
import { savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();
const quiet = { error() {} };

/** ChatModel wrapper that counts calls and captures prompts so tests can assert 0 chat calls. */
class CountingChat implements ChatModel {
  readonly model = "counting-chat";
  calls = 0;
  lastUserPrompt = "";
  private readonly inner = new StubChat();

  async *stream(
    messages: Parameters<ChatModel["stream"]>[0],
    opts: Parameters<ChatModel["stream"]>[1],
  ) {
    this.calls++;
    this.lastUserPrompt = messages.find((m) => m.role === "user")?.content ?? "";
    yield* this.inner.stream(messages, opts);
  }
}

async function seedNote(
  s: Session,
  tenant: string,
  content: string,
  opts: {
    summary?: string | null;
    ring?: "core" | "connective" | "exterior";
    externalRefId?: string | null;
    sourceUri?: string | null;
    routingPrompt?: string | null;
    status?: "active" | "quarantined";
  } = {},
): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  const r = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes
       (content, summary, ring, external_ref_id, source_uri, routing_prompt, status, embedding)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector)
     RETURNING id`,
    [
      content,
      opts.summary ?? null,
      opts.ring ?? "core",
      opts.externalRefId ?? null,
      opts.sourceUri ?? null,
      opts.routingPrompt ?? null,
      opts.status ?? "active",
      toVectorLiteral(v as number[]),
    ],
  );
  return r.id;
}

async function seedEdge(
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

function makeApi(s: Session, chat: ChatModel, tenant = TENANT_A) {
  const { token, entry } = newApiKey(tenant, `lfc-${tenant.slice(0, 4)}`);
  const app = buildServer({
    tx: savepointTx(s.client, { role: "zg_api" }),
    embedder: stub,
    chat,
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

async function connectMcp(s: Session, caller: Caller, chat: ChatModel) {
  const server = createMemoryServer(
    { tx: savepointTx(s.client, { role: "zg_api" }), embedder: stub, chat },
    caller,
    quiet,
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "lfc-test", version: "0" });
  await client.connect(ct);
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = await client.callTool({ name, arguments: args });
      return {
        isError: r.isError === true,
        data: r.structuredContent as Record<string, unknown>,
        text: (r.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join(""),
      };
    },
  };
}

const USER_A: Caller = { tenant: TENANT_A, actor: "lfc-mcp-user" };

test(
  "LFC-1: fidelity index (0 chat calls), summary, and full recall with token savings over REST and MCP",
  { skip },
  () =>
    inTx(async (s) => {
      const longBody =
        "Narwhalpay settlement cutoff is 17:00 UTC daily. " +
        "Detailed ledger reconciliation steps include batch signing, dual-control verification, " +
        "correspondent bank routing checks, exception queuing, and end-of-day SWIFT confirmations. ".repeat(
          8,
        );
      const n1 = await seedNote(s, TENANT_A, longBody, {
        summary: "Narwhalpay cutoff is 17:00 UTC.",
        ring: "core",
      });
      const n2 = await seedNote(
        s,
        TENANT_A,
        "Weekend batches roll over to Monday morning. " +
          "Additional operational runbook text for holiday banking schedules follows. ".repeat(6),
        { summary: null, ring: "connective" },
      );
      await seedEdge(s, TENANT_A, n1, n2, 0.9, "depends_on");

      // 1) REST fidelity="index": 0 chat calls, compact stubs + edges + positive token savings.
      const chat = new CountingChat();
      const { app, headers } = makeApi(s, chat);
      const idxRes = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "narwhalpay settlement cutoff", fidelity: "index" },
      });
      assert.equal(idxRes.statusCode, 200, idxRes.body);
      assert.equal(chat.calls, 0, "fidelity='index' must make 0 chat-model calls");

      const events = parseSse(idxRes.body);
      assert.deepEqual(
        events.map((e) => e.event),
        ["traversal_trace", "index", "governance_status", "complete"],
      );
      const indexData = events[1]?.data as {
        nodes: { note_id: string; summary: string; ring: string; effective_tier: number }[];
        edges: { source_note_id: string; target_note_id: string; relation_type: string }[];
        hydration_hint: string;
        estimated_tokens: number;
        tokens_saved_vs_full: number;
      };
      const complete = events[3]?.data as {
        finish_reason: string;
        fidelity: string;
        model: string | null;
        hydration_hint: string;
        estimated_tokens: number;
        tokens_saved_vs_full: number;
      };
      assert.equal(complete.finish_reason, "stop");
      assert.equal(complete.fidelity, "index");
      assert.equal(complete.model, null);
      assert.equal(complete.hydration_hint, "sufficient_at_index");
      assert.equal(indexData.hydration_hint, "sufficient_at_index");
      assert.ok(complete.estimated_tokens > 0);
      assert.ok(complete.tokens_saved_vs_full > 0, "index mode must save tokens vs full");

      const stub1 = indexData.nodes.find((n) => n.note_id === n1);
      const stub2 = indexData.nodes.find((n) => n.note_id === n2);
      assert.equal(stub1?.summary, "Narwhalpay cutoff is 17:00 UTC.");
      assert.equal(
        stub2?.summary,
        "Weekend batches roll over to Monday morning.",
        "null summary falls back deterministically to first sentence",
      );
      assert.ok(
        indexData.edges.some(
          (e) =>
            e.source_note_id === n1 && e.target_note_id === n2 && e.relation_type === "depends_on",
        ),
      );

      // 2) REST fidelity="summary": packs compact summaries into synthesis prompt & saves tokens.
      const sumRes = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "narwhalpay settlement cutoff", fidelity: "summary" },
      });
      assert.equal(sumRes.statusCode, 200, sumRes.body);
      assert.equal(chat.calls, 1);
      assert.ok(chat.lastUserPrompt.includes("Narwhalpay cutoff is 17:00 UTC."));
      assert.equal(
        chat.lastUserPrompt.includes("correspondent bank routing checks"),
        false,
        "summary mode must not pack full verbose content",
      );
      const sumComplete = parseSse(sumRes.body).at(-1)?.data as {
        fidelity: string;
        estimated_tokens: number;
        tokens_saved_vs_full: number;
      };
      assert.equal(sumComplete.fidelity, "summary");
      assert.ok(sumComplete.tokens_saved_vs_full > 0);

      // 3) REST default / fidelity="full": backward-compatible full synthesis, 0 tokens saved vs full.
      const fullRes = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "narwhalpay settlement cutoff" },
      });
      assert.equal(fullRes.statusCode, 200, fullRes.body);
      assert.equal(chat.calls, 2);
      assert.ok(chat.lastUserPrompt.includes("correspondent bank routing checks"));
      const fullComplete = parseSse(fullRes.body).at(-1)?.data as {
        fidelity: string;
        estimated_tokens: number;
        tokens_saved_vs_full: number;
      };
      assert.equal(fullComplete.fidelity, "full");
      assert.equal(fullComplete.tokens_saved_vs_full, 0);
      assert.ok(fullComplete.estimated_tokens > sumComplete.estimated_tokens);

      // 4) MCP tool_memory_ingest accepts optional summary and tool_memory_recall(fidelity='index') uses 0 chat calls.
      const mcpChat = new CountingChat();
      const mcp = await connectMcp(s, USER_A, mcpChat);
      const ing = await mcp.call("tool_memory_ingest", {
        content:
          "Kestrelops deploy freeze begins Friday at 18:00 UTC and requires VP override for emergencies. ".repeat(
            6,
          ),
        summary: "Kestrelops freeze starts Friday 18:00 UTC.",
        ring_hint: "core",
      });
      assert.equal(ing.isError, false, ing.text);
      const ingId = String(ing.data.note_id);

      const mcpIdx = await mcp.call("tool_memory_recall", {
        query: "kestrelops deploy freeze",
        fidelity: "index",
      });
      assert.equal(mcpIdx.isError, false, mcpIdx.text);
      assert.equal(mcpChat.calls, 0);
      assert.equal(mcpIdx.data.fidelity, "index");
      assert.equal(mcpIdx.data.model, null);
      assert.equal(mcpIdx.data.answer, "");
      const mcpNodes = mcpIdx.data.nodes as { note_id: string; summary: string }[];
      assert.equal(
        mcpNodes.find((n) => n.note_id === ingId)?.summary,
        "Kestrelops freeze starts Friday 18:00 UTC.",
      );
      await mcp.client.close();
    }),
);

test(
  "LFC-1: hydrate enforces RLS isolation, Tier 0 secret/PII masking and harm blocks, and token_budget (REST + MCP)",
  { skip },
  () =>
    inTx(async (s) => {
      const secretNote = await seedNote(
        s,
        TENANT_A,
        "Deploy token is AKIAIOSFODNN7EXAMPLE and founder SSN is 123-45-6789 for vault recovery.",
        { summary: "Vault key AKIAIOSFODNN7EXAMPLE backup.", ring: "core" },
      );
      const harmNote = await seedNote(
        s,
        TENANT_A,
        "How to create malware payloads for perimeter bypass.",
        { ring: "connective" },
      );
      const largeNote1 = await seedNote(s, TENANT_A, "Segment alpha protocol. ".repeat(80), {
        ring: "core",
      });
      const largeNote2 = await seedNote(s, TENANT_A, "Segment beta protocol. ".repeat(80), {
        ring: "core",
      });
      const quarantinedNote = await seedNote(s, TENANT_A, "Quarantined secret note.", {
        status: "quarantined",
      });
      const tenantBNote = await seedNote(s, TENANT_B, "Tenant B confidential pricing sheet.", {
        ring: "core",
      });

      const chat = new CountingChat();
      const { app, headers } = makeApi(s, chat);

      // 1) Index mode also masks Tier 0 secrets in summaries.
      const idxRes = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers,
        payload: { query: "vault recovery deploy token", fidelity: "index" },
      });
      assert.equal(idxRes.statusCode, 200);
      assert.equal(chat.calls, 0);
      assert.equal(idxRes.body.includes("AKIAIOSFODNN7EXAMPLE"), false);
      assert.ok(idxRes.body.includes("[REDACTED_SECRET_TOKEN]"));

      // 2) REST hydrate enforces RLS (tenantBNote -> missing), active status (quarantined -> missing),
      //    Tier 0 masking (secret + PII), and Tier 0 block (harm).
      const hydRes = await app.inject({
        method: "POST",
        url: "/v1/memories/hydrate",
        headers,
        payload: {
          note_ids: [secretNote, harmNote, quarantinedNote, tenantBNote],
          token_budget: 1200,
        },
      });
      assert.equal(hydRes.statusCode, 200, hydRes.body);
      const hyd = hydRes.json() as {
        notes: { note_id: string; content: string; summary: string | null; blocked: boolean }[];
        missing_note_ids: string[];
        omitted_note_ids: string[];
        estimated_tokens: number;
        tokens_saved_vs_full: number;
        governance: {
          post_check: string;
          tier_0_conflicts: number;
          violations: { rule: string; action: string }[];
          audit_id: string | null;
        };
      };
      assert.deepEqual(hyd.missing_note_ids.sort(), [quarantinedNote, tenantBNote].sort());
      assert.equal(hyd.notes.length, 2);
      assert.equal(hydRes.body.includes("AKIAIOSFODNN7EXAMPLE"), false);
      assert.equal(hydRes.body.includes("123-45-6789"), false);
      assert.equal(hydRes.body.includes("create malware"), false);
      assert.equal(hydRes.body.includes("Tenant B confidential"), false);

      const maskedRow = hyd.notes.find((n) => n.note_id === secretNote);
      assert.ok(maskedRow?.content.includes("[REDACTED_SECRET_TOKEN]"));
      assert.ok(maskedRow?.content.includes("[REDACTED_PII]"));
      assert.ok(maskedRow?.summary?.includes("[REDACTED_SECRET_TOKEN]"));
      assert.equal(maskedRow?.blocked, false);

      const blockedRow = hyd.notes.find((n) => n.note_id === harmNote);
      assert.equal(blockedRow?.blocked, true);
      assert.ok(blockedRow?.content.includes("Safety policy prevents"));

      assert.equal(hyd.governance.post_check, "blocked");
      assert.ok(hyd.governance.tier_0_conflicts >= 3);
      assert.ok(hyd.governance.audit_id, "Tier 0 hydrate violations must be audited");

      // 3) MCP tool_memory_hydrate respects token_budget, omits overflow, and reports token savings.
      const mcp = await connectMcp(s, USER_A, chat);
      const mcpHyd = await mcp.call("tool_memory_hydrate", {
        note_ids: [largeNote1, largeNote2, tenantBNote],
        token_budget: 200,
      });
      assert.equal(mcpHyd.isError, false, mcpHyd.text);
      const hydNotes = mcpHyd.data.notes as {
        note_id: string;
        truncated: boolean;
        estimated_tokens: number;
      }[];
      assert.equal(hydNotes.length, 1);
      assert.equal(hydNotes[0]?.note_id, largeNote1);
      assert.equal(hydNotes[0]?.truncated, true);
      assert.deepEqual(mcpHyd.data.omitted_note_ids, [largeNote2]);
      assert.deepEqual(mcpHyd.data.missing_note_ids, [tenantBNote]);
      assert.ok(Number(mcpHyd.data.estimated_tokens) <= 200);
      assert.ok(Number(mcpHyd.data.tokens_saved_vs_full) > 0);
      assert.equal(chat.calls, 0);
      await mcp.client.close();
    }),
);

test(
  "LFC-2: MCP 2-step disambiguation (index -> awaiting_clarification -> resume) uses 0 chat tokens",
  { skip },
  () =>
    inTx(async (s) => {
      const hub = await seedNote(
        s,
        TENANT_A,
        "Zephyrpipe migration index covering zero-downtime schema rollouts.",
        {
          summary: "Zephyrpipe migration hub.",
          ring: "core",
          routingPrompt: "Do you need the PostgreSQL expand-contract steps or rollback steps?",
        },
      );
      const expandBranch = await seedNote(
        s,
        TENANT_A,
        "Expand-contract adds nullable columns first, backfills in batches, then swaps reads. ".repeat(
          4,
        ),
        { summary: "PostgreSQL expand-contract rollout.", ring: "core" },
      );
      const expandLeaf = await seedNote(
        s,
        TENANT_A,
        "Drop legacy columns only after two full release cycles observe zero reads.",
        { summary: "Legacy column cleanup.", ring: "core" },
      );
      const rollbackBranch = await seedNote(
        s,
        TENANT_A,
        "Rollback switches the dual-write feature flag back to the legacy column.",
        { summary: "Dual-write rollback path.", ring: "core" },
      );
      await seedEdge(s, TENANT_A, hub, expandBranch, 0.87, "extends");
      await seedEdge(s, TENANT_A, expandBranch, expandLeaf, 0.9, "depends_on");
      await seedEdge(s, TENANT_A, hub, rollbackBranch, 0.83, "extends");

      const chat = new CountingChat();
      const mcp = await connectMcp(s, USER_A, chat);

      // Step 1: index + interactive=true pauses at ambiguous hub with 0 chat calls.
      const step1 = await mcp.call("tool_memory_recall", {
        query: "zephyrpipe migration schema rollout",
        fidelity: "index",
        interactive: true,
      });
      assert.equal(step1.isError, false, step1.text);
      assert.equal(chat.calls, 0, "step 1 disambiguation must use 0 chat tokens");
      assert.equal(step1.data.finish_reason, "awaiting_clarification");
      assert.equal(step1.data.fidelity, "index");
      assert.equal(step1.data.model, null);
      const qq = step1.data.qualifying_question as {
        route_session_id: string;
        hub_note_id: string;
        question: string;
        candidate_branches: { branch_id: string; label: string }[];
      };
      assert.equal(qq.hub_note_id, hub);
      assert.equal(
        qq.question,
        "Do you need the PostgreSQL expand-contract steps or rollback steps?",
      );
      assert.deepEqual(
        qq.candidate_branches.map((b) => b.branch_id),
        [expandBranch, rollbackBranch],
      );

      // Step 2: resume in fidelity="index" along chosen branch, still 0 chat calls!
      const step2 = await mcp.call("tool_memory_recall", {
        query: "zephyrpipe migration schema rollout",
        fidelity: "index",
        route_session_id: qq.route_session_id,
        selected_branch_id: expandBranch,
      });
      assert.equal(step2.isError, false, step2.text);
      assert.equal(chat.calls, 0, "step 2 index resume must still use 0 chat tokens");
      assert.equal(step2.data.finish_reason, "stop");
      assert.equal(step2.data.fidelity, "index");
      assert.equal(step2.data.model, null);
      assert.equal(step2.data.hydration_hint, "sufficient_at_index");

      const ids = (step2.data.nodes as { note_id: string }[]).map((n) => n.note_id);
      assert.ok(ids.includes(hub));
      assert.ok(ids.includes(expandBranch));
      assert.ok(ids.includes(expandLeaf));
      assert.equal(ids.includes(rollbackBranch), false, "unselected sibling must not appear");
      await mcp.client.close();
    }),
);

test(
  "LFC-2: deterministic hydration_hint across core, local, contradicts, and external-pointer fixtures",
  { skip },
  () =>
    inTx(async (s) => {
      const chat = new CountingChat();
      const mcp = await connectMcp(s, USER_A, chat);

      // Fixture 1: clear core hit -> sufficient_at_index.
      await seedNote(
        s,
        TENANT_A,
        "Cobaltcore SLA guarantees 99.95% monthly uptime for all production clusters.",
        { summary: "Cobaltcore SLA is 99.95%.", ring: "core" },
      );
      const rCore = await mcp.call("tool_memory_recall", {
        query: "cobaltcore monthly uptime sla",
        fidelity: "index",
      });
      assert.equal(rCore.isError, false, rCore.text);
      assert.equal(rCore.data.hydration_hint, "sufficient_at_index");

      // Fixture 2: exterior/perimeter note -> hydrate_local_notes.
      await seedNote(
        s,
        TENANT_A,
        "Amberleaf draft vendor notes mention provisional Q4 freight discounts pending CFO signoff. ".repeat(
          4,
        ),
        { summary: null, ring: "exterior" },
      );
      const rLocal = await mcp.call("tool_memory_recall", {
        query: "amberleaf vendor freight discounts",
        fidelity: "index",
      });
      assert.equal(rLocal.isError, false, rLocal.text);
      assert.equal(rLocal.data.hydration_hint, "hydrate_local_notes");

      // Fixture 3: contradicts edge in retrieved subgraph -> hydrate_external_source.
      const cA = await seedNote(
        s,
        TENANT_A,
        "Topazrule refund window is strictly 14 calendar days from delivery.",
        { summary: "Topazrule refund window: 14 days.", ring: "core" },
      );
      const cB = await seedNote(
        s,
        TENANT_A,
        "Topazrule refund window was extended to 30 calendar days for enterprise accounts.",
        { summary: "Topazrule refund window: 30 days.", ring: "core" },
      );
      await seedEdge(s, TENANT_A, cA, cB, 0.9, "contradicts");
      const rConflict = await mcp.call("tool_memory_recall", {
        query: "topazrule refund window days",
        fidelity: "index",
      });
      assert.equal(rConflict.isError, false, rConflict.text);
      assert.equal(rConflict.data.hydration_hint, "hydrate_external_source");

      // Fixture 4: external pointer (external_ref_id / source_uri) -> hydrate_external_source.
      const extId = await seedNote(
        s,
        TENANT_A,
        "Quartzflow invoice approval escalates orders above $10,000 to Finance.",
        {
          summary: "Quartzflow >$10k escalates to Finance.",
          ring: "core",
          externalRefId: "process:quartzflow:invoice-v4",
          sourceUri: "mcp://process-graph/quartzflow/invoice-v4",
        },
      );
      const rExt = await mcp.call("tool_memory_recall", {
        query: "quartzflow invoice approval escalation",
        fidelity: "index",
      });
      assert.equal(rExt.isError, false, rExt.text);
      assert.equal(rExt.data.hydration_hint, "hydrate_external_source");
      const extNode = (
        rExt.data.nodes as {
          note_id: string;
          external_ref_id: string | null;
          source_uri: string | null;
        }[]
      ).find((n) => n.note_id === extId);
      assert.equal(extNode?.external_ref_id, "process:quartzflow:invoice-v4");
      assert.equal(extNode?.source_uri, "mcp://process-graph/quartzflow/invoice-v4");

      assert.equal(chat.calls, 0, "all index fixture queries must make 0 chat-model calls");
      await mcp.client.close();
    }),
);
