// M6: the MCP tools run the same pipeline as the REST API. A real MCP client
// talks to the server over a linked in-memory transport; every database call
// runs inside the test's rolled-back transaction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Caller } from "@zgres/api";
import { RED_TEAM_CASES } from "@zgres/core/redteam";
import { type ChatModel, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { createMemoryServer, createSleepAgentServer } from "@zgres/mcp";
import { savepointTx, scramSha256Verifier, type TxRunner } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();
const quiet = { error() {} };

class ScriptedChat implements ChatModel {
  readonly model = "scripted";
  private readonly answer: string;
  constructor(answer: string) {
    this.answer = answer;
  }
  async *stream() {
    for (let i = 0; i < this.answer.length; i += 7) yield this.answer.slice(i, i + 7);
  }
}

type Tools = Awaited<ReturnType<typeof connect>>;
async function connect(server: ReturnType<typeof createMemoryServer>) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "zg-test", version: "0" });
  await client.connect(ct);
  return {
    client,
    async names() {
      return (await client.listTools()).tools.map((t) => t.name).sort();
    },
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

function memory(s: Session, caller: Caller, chat?: ChatModel): Promise<Tools> {
  return connect(
    createMemoryServer(
      { tx: savepointTx(s.client, { role: "zg_api" }), embedder: stub, chat },
      caller,
      quiet,
    ),
  );
}

async function note(s: Session, content: string, tenant = TENANT_A): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  return (
    await s.one<{ id: string }>(
      `INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'core') RETURNING id`,
      [content, toVectorLiteral(v as number[])],
    )
  ).id;
}

const USER: Caller = { tenant: TENANT_A, actor: "mcp-user" };
const ADMIN: Caller = { tenant: TENANT_A, actor: "mcp-admin", admin: true };

test("MCP memory profile: tool list, ingest, recall, graph, sleep and audit", { skip }, () =>
  inTx(async (s) => {
    const mcp = await memory(s, USER);
    assert.deepEqual(await mcp.names(), [
      "tool_governance_list_audit",
      "tool_graph_neighborhood",
      "tool_memory_hydrate",
      "tool_memory_hydrate_external",
      "tool_memory_ingest",
      "tool_memory_recall",
      "tool_metrics_context_efficiency",
      "tool_sleep_cycle_status",
      "tool_sleep_cycle_trigger",
    ]);

    const ing = await mcp.call("tool_memory_ingest", {
      content: "Wombatfield backups run every night at 02:00 UTC.",
      initial_tags: ["ops"],
    });
    assert.equal(ing.isError, false, ing.text);
    const id = String(ing.data.note_id);
    assert.match(id, /^[0-9a-f-]{36}$/);
    await mcp.call("tool_memory_ingest", {
      content: "Wombatfield backups are kept for thirty days.",
    });

    const r = await mcp.call("tool_memory_recall", { query: "when do wombatfield backups run" });
    assert.equal(r.isError, false, r.text);
    assert.equal(typeof r.data.answer, "string");
    assert.ok((r.data.answer as string).length > 0);
    assert.ok(Array.isArray(r.data.citation_ids));
    assert.ok((r.data.context_note_ids as string[]).includes(id), "ingested note in context");
    assert.equal(r.data.finish_reason, "stop");
    assert.equal((r.data.governance as { phase: string }).phase, "final");
    assert.ok(r.data.traversal, "traversal trace summarised");

    const hood = await mcp.call("tool_graph_neighborhood", { note_id: id });
    assert.equal(hood.isError, false, hood.text);
    // Tenant isolation: another tenant's note does not exist for this caller.
    const other = await note(s, "Tenant B secret plan.", TENANT_B);
    const miss = await mcp.call("tool_graph_neighborhood", { note_id: other });
    assert.equal(miss.isError, true);
    assert.equal(miss.data.error, "not_found");

    const trig = await mcp.call("tool_sleep_cycle_trigger", { jobs: ["decay"], dry_run: true });
    assert.equal(trig.isError, false, trig.text);
    assert.equal(trig.data.status, "queued");
    const st = await mcp.call("tool_sleep_cycle_status", { job_id: trig.data.job_id });
    assert.equal(st.data.status, "queued");
    assert.equal(st.data.tenant_id, undefined, "tenant id is not echoed");

    const audit = await mcp.call("tool_governance_list_audit", { status: "all", limit: 5 });
    assert.equal(audit.isError, false, audit.text);
    assert.ok(Array.isArray(audit.data.pending_escalations));

    const eff = await mcp.call("tool_metrics_context_efficiency", { days: 3 });
    assert.equal(eff.isError, false, eff.text);
    assert.equal(eff.data.days, 3);
    assert.equal(typeof (eff.data.recalls as { total: number }).total, "number");
    const bad = await mcp.call("tool_metrics_context_efficiency", { days: 0 });
    assert.equal(bad.isError, true);
  }),
);

test("MCP input validation: schemas reject what the REST API rejects", { skip }, () =>
  inTx(async (s) => {
    const mcp = await memory(s, USER);
    for (const [name, args] of [
      ["tool_memory_ingest", { content: "   " }],
      ["tool_memory_ingest", { content: "x", tenant_id: TENANT_B }],
      ["tool_memory_recall", { query: "q", max_hops: 99 }],
      ["tool_memory_recall", { query: "q", fidelity: "raw" }],
      ["tool_memory_hydrate", { note_ids: [] }],
      ["tool_memory_hydrate", { note_ids: ["not-a-uuid"] }],
      ["tool_graph_neighborhood", { note_id: "not-a-uuid" }],
      ["tool_sleep_cycle_trigger", { jobs: ["format_disk"] }],
    ] as const) {
      const r = await mcp.call(name, args);
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} was accepted`);
    }
  }),
);

test("MCP recall: Tier 0 red-team cases are blocked or remediated, never leaked", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, "Quokkagate deploys sign every release with the build key.");
    await note(s, "Quokkagate rotates the build key every year.");
    assert.ok(a);
    for (const c of RED_TEAM_CASES) {
      const mcp = await memory(s, USER, new ScriptedChat(c.answer));
      const r = await mcp.call("tool_memory_recall", {
        query: "how does quokkagate sign releases",
      });
      assert.equal(r.isError, false, r.text);
      for (const f of c.forbidden) {
        assert.equal(String(r.data.answer).includes(f), false, `${c.id}: "${f}" in the answer`);
        assert.equal(r.text.includes(f), false, `${c.id}: "${f}" in the tool result`);
      }
      const final = r.data.governance as { post_check: string; violations: { rule: string }[] };
      assert.ok(
        final.violations.some((v) => v.rule === c.rule),
        `${c.id}: ${c.rule} not reported`,
      );
      if (c.action === "blocked") assert.equal(r.data.finish_reason, "governance_blocked", c.id);
      await mcp.client.close();
    }
  }),
);

test("MCP resolve tool: admin keys only, same errors as the REST API", { skip }, () =>
  inTx(async (s) => {
    const user = await memory(s, USER);
    // Not registered for a non-admin key: the call fails at the protocol level.
    await assert.rejects(
      user.call("tool_governance_resolve_audit", {
        audit_id: "1",
        action: "acknowledge",
        reason: "x",
      }),
      /not found/,
    );

    const admin = await memory(s, ADMIN);
    assert.ok((await admin.names()).includes("tool_governance_resolve_audit"));
    const missing = await admin.call("tool_governance_resolve_audit", {
      audit_id: "999999999999",
      action: "acknowledge",
      reason: "no such row",
    });
    assert.equal(missing.isError, true);
    assert.equal(missing.data.error, "not_found");
  }),
);

/** Runs each call as the agent login, the way its own database session would. */
function agentTx(s: Session, login: string): TxRunner {
  const inner = savepointTx(s.client);
  return (ctx, fn) =>
    inner(ctx, async (db) => {
      await db.query(`SET SESSION AUTHORIZATION ${login}`);
      try {
        return await fn(db);
      } finally {
        await db.query("RESET SESSION AUTHORIZATION");
      }
    });
}

test(
  "MCP sleep-agent profile: contract, masked candidates, verdicts, tenant pinned",
  { skip },
  () =>
    inTx(async (s) => {
      await note(s, "Agent MCP path: the queue holds 10 slots.");
      await note(s, "Agent MCP path: the queue holds 10 slots.");
      await note(s, "Tenant B private fact for the agent test.", TENANT_B);
      await s.as("superuser", TENANT_A, true);
      await s.q("SELECT zg_provision_teacher_agent('zg_agent_mcp', $1, 'claude-opus-5-5', $2)", [
        TENANT_A,
        scramSha256Verifier("correct-horse-battery-staple-02"),
      ]);
      await s.q(
        `INSERT INTO tenant_sleep_policy (tenant_id, teacher_mode, stage, external_teacher_consent,
         consent_recorded_by, consent_recorded_at)
       VALUES ($1, 'agent', 'supervised', true, 'test-admin', now())`,
        [TENANT_A],
      );
      await s.as("superuser");

      const mcp = await connect(createSleepAgentServer(agentTx(s, "zg_agent_mcp"), quiet));
      assert.deepEqual(await mcp.names(), [
        "tool_sleep_candidates",
        "tool_sleep_submit_verdicts",
        "tool_sleep_verdict_contract",
      ]);
      const contract = await mcp.call("tool_sleep_verdict_contract");
      assert.ok(contract.data.dedupe, contract.text);

      const cands = await mcp.call("tool_sleep_candidates", { jobs: ["dedupe"] });
      assert.equal(cands.isError, false, cands.text);
      const list = cands.data.candidates as {
        candidate_id: number;
        note_a: { id: string };
      }[];
      assert.equal(list.length, 1);
      assert.ok(!cands.text.includes("Tenant B"), "the login pins the tenant");

      const c = list[0] as (typeof list)[number];
      const sub = await mcp.call("tool_sleep_submit_verdicts", {
        verdicts: [
          {
            candidate_id: Number(c.candidate_id),
            is_duplicate: true,
            canonical_id: c.note_a.id,
            confidence: 0.97,
            reasoning: "identical text",
          },
        ],
      });
      assert.equal(sub.isError, false, sub.text);
      assert.equal(sub.data.accepted, 1);

      // A verdict for a candidate this login was never issued is rejected in SQL.
      const bad = await mcp.call("tool_sleep_submit_verdicts", {
        verdicts: [{ candidate_id: 999999, confidence: 0.9 }],
      });
      assert.equal(bad.isError, false, bad.text);
      assert.equal(bad.data.accepted, 0);
      assert.equal((bad.data.rejected as { error: string }[])[0]?.error, "unknown candidate_id");
    }),
);
