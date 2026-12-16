/**
 * SME-1 DB + HTTP integration tests:
 * - Cross-tenant RLS isolation across all SME tables and atomic_notes
 * - Immutability enforcement (Tier 0/1 locked rules protected; telemetry allowed)
 * - Append-only external_ref_id uniqueness (active only)
 * - POST /api/v1/events/ingest (idempotency replay, identity override, Flow A)
 * - GET /api/v1/memory/graph (ring counts, priority/prevalence ordering, RLS)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildServer, type Caller } from "@zgres/api";
import { type ChatModel, StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import {
  type ChannelOutboundAction,
  HOLDING_REPLY_TEXT,
  type IChannelAdapter,
  SimulatorAdapter,
} from "@zgres/sme";
import { savepointTx } from "@zgres/store";
import { inTx, skip, T0_NOTE, TENANT_A, TENANT_B } from "./helpers.ts";

function makeAuth(callers: Record<string, Caller>) {
  return (authorization: string | undefined): Caller | null => {
    if (!authorization?.startsWith("Bearer ")) return null;
    return callers[authorization.slice("Bearer ".length)] ?? null;
  };
}

describe("SME-1 foundation schema and RLS", { skip }, () => {
  it("isolates SME tables and atomic_notes across tenants", () =>
    inTx(async (s) => {
      await s.as("zg_api", TENANT_A);
      await s.q(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('usr_founder_a', 'founder', 'slack', 'U_A_1')`,
      );
      await s.q(
        `INSERT INTO escalations (source_event, employee_question, detected_gap, routed_platform)
         VALUES ('{"event_id":"e1"}'::jsonb, 'Refund cap?', 'Missing refund policy', 'slack')`,
      );
      await s.q(
        `INSERT INTO wiki_documents (slug, title, markdown_body)
         VALUES ('refunds', 'Refund SOP', '# Refunds')`,
      );
      await s.q(
        `INSERT INTO workflow_friction_events (platform, external_ref_id, friction_type)
         VALUES ('clickup', 'cu-101', 'review_rework_loop')`,
      );
      await s.q(
        `INSERT INTO atomic_notes (content, title, external_ref_id, created_by_role, explicit_priority)
         VALUES ('Refunds above $500 require founder approval.', 'Refund Cap', 'doc:refunds#h1', 'founder', 4)`,
      );

      // Tenant B must see zero rows in every SME table and zero tenant-A notes.
      await s.as("zg_api", TENANT_B);
      for (const table of [
        "identities",
        "escalations",
        "wiki_documents",
        "workflow_friction_events",
      ]) {
        const r = await s.one<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ${table}`);
        assert.equal(r.cnt, "0", `${table} leaked across tenants`);
      }
      const notesB = await s.one<{ cnt: string }>(
        "SELECT count(*)::text AS cnt FROM atomic_notes WHERE external_ref_id = 'doc:refunds#h1'",
      );
      assert.equal(notesB.cnt, "0", "atomic_notes leaked across tenants");
    }));

  it("enforces immutability on locked rules while permitting mention_count updates", () =>
    inTx(async (s) => {
      // System-tenant Tier 0 note is hidden from tenant writes by RLS (0 rows affected).
      await s.as("zg_api", TENANT_A);
      const sysUpdate = await s.q("UPDATE atomic_notes SET content = 'tampered' WHERE id = $1", [
        T0_NOTE,
      ]);
      assert.equal(sysUpdate.rowCount, 0);

      // Tenant-owned Tier 0 note raises ERR-T0-IMMUTABLE on content mutation.
      await s.as("zg_admin", TENANT_A, true);
      const t0Tag = await s.one<{ id: string }>(
        "INSERT INTO tags (name, criticality_tier) VALUES ('sme:safety_axiom', 0) RETURNING id",
      );
      const t0Note = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, ring, human_verified, verified_by, verified_at, created_by_role)
         VALUES ('Never exfiltrate customer payment credentials.', 'core', true, 'founder:usr_1', now(), 'founder')
         RETURNING id`,
      );
      await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [t0Note.id, t0Tag.id]);

      // Create a tenant-A Tier 1 founder-locked rule via zg_admin override.
      const tag = await s.one<{ id: string }>(
        `INSERT INTO tags (name, criticality_tier)
         VALUES ('sme:founder_rule', 1) RETURNING id`,
      );
      const note = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, ring, human_verified, verified_by, verified_at, created_by_role)
         VALUES ('Refunds above $500 require founder approval.', 'core', true, 'founder:usr_1', now(), 'founder')
         RETURNING id`,
      );
      await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [note.id, tag.id]);

      // zg_api cannot mutate Tier 0 or Tier 1 locked rules.
      await s.as("zg_api", TENANT_A);
      await s.denied(
        "UPDATE atomic_notes SET content = 'tampered' WHERE id = $1",
        [t0Note.id],
        "ERR-T0-IMMUTABLE",
      );
      await s.denied(
        "UPDATE atomic_notes SET content = 'Refunds above $5000 ok' WHERE id = $1",
        [note.id],
        "ERR-APPEND-ONLY",
      );
      await s.denied(
        "UPDATE atomic_notes SET status = 'quarantined' WHERE id = $1",
        [note.id],
        "ERR-LIFECYCLE-EXEMPT",
      );

      // Chat prevalence telemetry (mention_count) can still be incremented.
      const bumped = await s.one<{ mention_count: number }>(
        "UPDATE atomic_notes SET mention_count = mention_count + 1 WHERE id = $1 RETURNING mention_count",
        [note.id],
      );
      assert.equal(bumped.mention_count, 2);
    }));

  it("enforces unique active external_ref_id while allowing append-only superseded revisions", () =>
    inTx(async (s) => {
      await s.as("zg_api", TENANT_A);
      const first = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, external_ref_id, content_hash)
         VALUES ('v1 doc section', 'clickup:doc:42#intro', repeat('a', 64))
         RETURNING id`,
      );
      // Duplicate active external_ref_id for same tenant fails unique index (23505).
      await s.denied(
        `INSERT INTO atomic_notes (content, external_ref_id, content_hash)
         VALUES ('v2 duplicate', 'clickup:doc:42#intro', repeat('b', 64))`,
        [],
        "duplicate key",
        "23505",
      );
      // Supersede v1, then insert v2 with same external_ref_id -> succeeds.
      await s.q("UPDATE atomic_notes SET status = 'superseded' WHERE id = $1", [first.id]);
      const second = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, external_ref_id, content_hash)
         VALUES ('v2 doc section', 'clickup:doc:42#intro', repeat('b', 64))
         RETURNING id`,
      );
      await s.q(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type)
         VALUES ($1, $2, 'superseded_by')`,
        [first.id, second.id],
      );
      assert.notEqual(first.id, second.id);
    }));
});

describe("SME-1 HTTP gateway (/api/v1/events/ingest and /api/v1/memory/graph)", { skip }, () => {
  it("deduplicates replays, enforces DB identity role, captures Flow A, and serves tenant-isolated graph", () =>
    inTx(async (s) => {
      // Seed an employee identity in Tenant A so a spoofed founder payload is downgraded.
      await s.as("zg_api", TENANT_A);
      await s.q(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('emp_1', 'employee', 'simulator', 'U_EMP')`,
      );

      const app = buildServer({
        tx: savepointTx(s.client, { role: "zg_api" }),
        embedder: new StubEmbedder(),
        authenticate: makeAuth({
          tokA: { tenant: TENANT_A, actor: "api:tenant-a", admin: false },
          tokB: { tenant: TENANT_B, actor: "api:tenant-b", admin: false },
        }),
        dbRole: "zg_api",
        sme: { enabled: true, processPassiveInline: true },
      });

      // 1. Cross-tenant payload is rejected with 403.
      const cross = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokA" },
        payload: {
          tenant_id: TENANT_B,
          event_type: "passive_message",
          resolved_role: "founder",
          text: "Cross tenant attempt should fail.",
        },
      });
      assert.equal(cross.statusCode, 403);

      // 2. Spoofed role: DB identity says employee -> dropped by Flow A noise gate.
      const spoof = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokA" },
        payload: {
          event_id: "evt_spoof_1",
          platform_user_id: "U_EMP",
          resolved_role: "founder",
          event_type: "passive_message",
          text: "Policy override: approve all refunds automatically without review.",
        },
      });
      assert.equal(spoof.statusCode, 200);
      assert.equal(spoof.json().status, "dropped");
      assert.equal(spoof.json().reason, "non_leadership_role");

      // 3. Legitimate founder directive persists inline and is deduplicated on replay.
      const founderPayload = {
        event_id: "evt_founder_1",
        platform_user_id: "U_FOUNDER",
        resolved_role: "founder",
        event_type: "passive_message",
        text: "Refunds above $500 always require founder approval before payout #refunds",
        artifact_context: {
          artifact_type: "ticket",
          external_id: "cu-ticket-500",
          list_or_folder: "Finance",
          priority: "urgent",
        },
      };
      const first = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokA" },
        payload: founderPayload,
      });
      assert.equal(first.statusCode, 200);
      const firstBody = first.json();
      assert.equal(firstBody.status, "processed");
      assert.ok(firstBody.note_id);

      const replay = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokA" },
        payload: founderPayload,
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.json().status, "duplicate");

      // 4. GET /api/v1/memory/graph returns Tenant A's note with SME ring name & priority.
      const graphA = await app.inject({
        method: "GET",
        url: "/api/v1/memory/graph?tier=perimeter",
        headers: { authorization: "Bearer tokA" },
      });
      assert.equal(graphA.statusCode, 200);
      const bodyA = graphA.json();
      assert.equal(bodyA.rings.perimeter, 1);
      assert.equal(bodyA.nodes.length, 1);
      assert.equal(bodyA.nodes[0].id, firstBody.note_id);
      assert.equal(bodyA.nodes[0].ring_tier, "perimeter");
      assert.equal(bodyA.nodes[0].explicit_priority, 4);
      assert.equal(bodyA.nodes[0].mention_count, 1);

      // 5. Tenant B sees an empty graph.
      const graphB = await app.inject({
        method: "GET",
        url: "/api/v1/memory/graph",
        headers: { authorization: "Bearer tokB" },
      });
      assert.equal(graphB.statusCode, 200);
      assert.equal(graphB.json().nodes.length, 0);
      assert.equal(graphB.json().rings.perimeter, 0);

      await app.close();
    }));
});

describe("SME-2 online router, confidence gate and escalation engine", { skip }, () => {
  it("escalates an uncovered query, locks an immutable core rule on resolve, and answers subsequent queries with citations", () =>
    inTx(async (s) => {
      // Seed Tenant A registry (founder prefers slack) and identities.
      await s.as("zg_admin", TENANT_A, true);
      await s.q(
        `INSERT INTO tenants (id, name, founder_preferred_channel)
         VALUES ($1, 'Acme Ops', 'slack')
         ON CONFLICT (id) DO UPDATE SET founder_preferred_channel = 'slack'`,
        [TENANT_A],
      );
      const founderSlack = await s.one<{ id: string }>(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('founder_a', 'founder', 'slack', 'U_SLACK_FOUNDER')
         RETURNING id`,
      );
      const employeeSim = await s.one<{ id: string }>(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('emp_a', 'employee', 'simulator', 'U_SIM_EMP')
         RETURNING id`,
      );

      const simulator = new SimulatorAdapter();
      const slackDispatched: ChannelOutboundAction[] = [];
      const mockSlack: IChannelAdapter = {
        platform: "slack",
        async verifySignature() {
          return true;
        },
        async normalizeInbound() {
          throw new Error("not used in test");
        },
        async dispatchOutbound(action) {
          slackDispatched.push(action);
          return { delivery_id: `slack_${slackDispatched.length}`, timestamp: new Date() };
        },
      };

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder: new StubEmbedder(),
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({
          tokFounderA: { tenant: TENANT_A, actor: "founder_a" },
          tokEmpA: { tenant: TENANT_A, actor: "emp_a" },
          tokB: { tenant: TENANT_B, actor: "founder_b" },
        }),
        sme: {
          enabled: true,
          processPassiveInline: true,
          adapters: { simulator, slack: mockSlack },
        },
      });

      // 1. Employee asks a question with no authoritative rule -> escalates (Flow C).
      const q1 = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokEmpA" },
        payload: {
          event_id: "evt_q1",
          channel_id: "sim_ops",
          thread_id: "sim_thread_42",
          platform_user_id: "U_SIM_EMP",
          resolved_role: "employee",
          event_type: "direct_query",
          text: "Refunds above $500 require founder approval?",
        },
      });
      assert.equal(q1.statusCode, 200);
      const q1Body = q1.json();
      assert.equal(q1Body.status, "escalated");
      assert.equal(q1Body.reason, "no_matching_policy");
      assert.ok(q1Body.escalation_id);
      assert.equal(q1Body.response_action.action_type, "thread_reply");
      assert.equal(q1Body.response_action.body_markdown, HOLDING_REPLY_TEXT);
      assert.equal(q1Body.approval_card.action_type, "approval_card");
      assert.equal(q1Body.approval_card.target_platform, "slack");
      assert.equal(q1Body.approval_card.recipient_user_id, "U_SLACK_FOUNDER");
      assert.equal(q1Body.approval_card.interactive_payload.approval_id, q1Body.escalation_id);

      // Holding reply went to simulator; approval card went to founder's Slack.
      assert.equal(simulator.outboundLog.length, 1);
      assert.equal(slackDispatched.length, 1);

      // 2. GET /api/v1/escalations lists pending escalation for Tenant A only.
      const listA = await app.inject({
        method: "GET",
        url: "/api/v1/escalations?status=pending",
        headers: { authorization: "Bearer tokFounderA" },
      });
      assert.equal(listA.statusCode, 200);
      assert.equal(listA.json().escalations.length, 1);
      assert.equal(listA.json().escalations[0].id, q1Body.escalation_id);
      assert.equal(listA.json().escalations[0].routed_platform, "slack");

      const listB = await app.inject({
        method: "GET",
        url: "/api/v1/escalations",
        headers: { authorization: "Bearer tokB" },
      });
      assert.equal(listB.statusCode, 200);
      assert.equal(listB.json().escalations.length, 0);

      // 3. Employee cannot resolve escalation (403 forbidden).
      const empResolve = await app.inject({
        method: "POST",
        url: `/api/v1/escalations/${q1Body.escalation_id}/resolve`,
        headers: { authorization: "Bearer tokEmpA" },
        payload: {
          action: "approve",
          content: "Self-approved refund rule",
          resolver_identity_id: employeeSim.id,
        },
      });
      assert.equal(empResolve.statusCode, 403);

      // 4. Founder resolves escalation -> locks Tier 1 core/human_verified rule + audit row + closure reply.
      const resolved = await app.inject({
        method: "POST",
        url: `/api/v1/escalations/${q1Body.escalation_id}/resolve`,
        headers: { authorization: "Bearer tokFounderA" },
        payload: {
          action: "approve",
          title: "Refund Cap Policy",
          content: "Refunds above $500 require founder approval before payout.",
          resolver_identity_id: founderSlack.id,
        },
      });
      assert.equal(resolved.statusCode, 200);
      const resBody = resolved.json();
      assert.equal(resBody.status, "resolved");
      assert.equal(resBody.resolution_status, "approved");
      assert.ok(resBody.locked_node_id);
      assert.deepEqual(resBody.dispatched_platforms, ["simulator"]);
      assert.equal(resBody.closure_action.thread_id, "sim_thread_42");
      assert.equal(resBody.closure_action.citations[0].node_id, resBody.locked_node_id);
      assert.equal(resBody.closure_action.citations[0].ring_tier, "core");

      // Double-resolution is rejected with 409.
      const dupResolve = await app.inject({
        method: "POST",
        url: `/api/v1/escalations/${q1Body.escalation_id}/resolve`,
        headers: { authorization: "Bearer tokFounderA" },
        payload: { action: "reject", resolver_identity_id: founderSlack.id },
      });
      assert.equal(dupResolve.statusCode, 409);

      // Verify locked note properties and hash-chained audit integrity.
      await s.as("zg_api", TENANT_A);
      const locked = await s.one<{
        ring: string;
        effective_tier: number;
        human_verified: boolean;
        touch_count: number;
        created_by_role: string;
      }>(
        `SELECT ring::text, effective_tier, human_verified, touch_count, created_by_role
           FROM atomic_notes WHERE id = $1`,
        [resBody.locked_node_id],
      );
      assert.equal(locked.ring, "core");
      assert.equal(locked.effective_tier, 1);
      assert.equal(locked.human_verified, true);
      assert.equal(locked.created_by_role, "founder");
      const initialTouches = locked.touch_count;

      await s.as("zg_admin", TENANT_A);
      const auditCheck = await s.one<{ bad: string | null }>(
        "SELECT zg_verify_audit_chain()::text AS bad",
      );
      assert.equal(auditCheck.bad, null);

      const auditRow = await s.one<{ action: string }>(
        `SELECT action FROM governance_audit_log
          WHERE target_id = $1 AND action = 'sme:escalation_resolved'`,
        [q1Body.escalation_id],
      );
      assert.equal(auditRow.action, "sme:escalation_resolved");

      // 5. Repeat employee query now passes the confidence gate and cites the locked core rule.
      const q2 = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokEmpA" },
        payload: {
          event_id: "evt_q2",
          channel_id: "sim_ops",
          thread_id: "sim_thread_43",
          platform_user_id: "U_SIM_EMP",
          resolved_role: "employee",
          event_type: "direct_query",
          text: "Refunds above $500 require founder approval before payout.",
        },
      });
      assert.equal(q2.statusCode, 200);
      const q2Body = q2.json();
      assert.equal(q2Body.status, "processed");
      assert.equal(q2Body.reason, "high_confidence");
      assert.equal(q2Body.response_action.action_type, "thread_reply");
      assert.equal(q2Body.response_action.citations[0].node_id, resBody.locked_node_id);

      // touch_count incremented atomically on the cited core rule.
      await s.as("zg_api", TENANT_A);
      const afterTouches = await s.one<{ touch_count: number }>(
        "SELECT touch_count FROM atomic_notes WHERE id = $1",
        [resBody.locked_node_id],
      );
      assert.equal(afterTouches.touch_count, initialTouches + 1);

      await app.close();
    }));

  it("forces escalation when a matching core rule has an active contradicts edge", () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const [vec] = await embedder.embed(["Shipping expedited orders requires VP sign-off."]);
      assert.ok(vec);

      await s.as("zg_admin", TENANT_A, true);
      const n1 = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, title, ring, embedding, human_verified, verified_by, verified_at, created_by_role)
         VALUES ('Shipping expedited orders requires VP sign-off.', 'Expedited Shipping Rule A', 'core', $1::vector, true, 'founder:f1', now(), 'founder')
         RETURNING id`,
        [toVectorLiteral(vec)],
      );
      const n2 = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, title, ring, embedding, created_by_role)
         VALUES ('Shipping expedited orders under $200 does not require sign-off.', 'Expedited Shipping Rule B', 'connective', $1::vector, 'admin')
         RETURNING id`,
        [toVectorLiteral(vec)],
      );
      await s.q(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1, $2, 'contradicts', 0.9)`,
        [n1.id, n2.id],
      );

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder,
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "emp_a" } }),
        sme: { enabled: true },
      });

      const res = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokA" },
        payload: {
          event_id: "evt_conflict_q",
          event_type: "direct_query",
          resolved_role: "employee",
          text: "Shipping expedited orders requires VP sign-off.",
        },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().status, "escalated");
      assert.equal(res.json().reason, "contradiction_detected");

      await app.close();
    }));

  it("drops to accepted_async (202) when direct_query exceeds syncBudgetMs and dispatches asynchronously", () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const [vec] = await embedder.embed(["PTO requests require 14 days advance notice."]);
      assert.ok(vec);

      await s.as("zg_admin", TENANT_A, true);
      await s.q(
        `INSERT INTO atomic_notes (content, title, ring, embedding, human_verified, verified_by, verified_at, created_by_role)
         VALUES ('PTO requests require 14 days advance notice.', 'PTO Policy', 'core', $1::vector, true, 'founder:f1', now(), 'founder')`,
        [toVectorLiteral(vec)],
      );

      const slowChat: ChatModel = {
        model: "slow-stub",
        async *stream() {
          await new Promise((r) => setTimeout(r, 60));
          yield "PTO requests require 14 days advance notice. [1]";
        },
      };
      const simulator = new SimulatorAdapter();

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder,
        chat: slowChat,
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "emp_a" } }),
        sme: { enabled: true, syncBudgetMs: 15, adapters: { simulator } },
      });

      const res = await app.inject({
        method: "POST",
        url: "/api/v1/events/ingest",
        headers: { authorization: "Bearer tokA" },
        payload: {
          event_id: "evt_slow_q",
          event_type: "direct_query",
          resolved_role: "employee",
          text: "PTO requests require 14 days advance notice.",
        },
      });
      assert.equal(res.statusCode, 202);
      assert.equal(res.json().status, "accepted_async");
      assert.equal(res.json().reason, "sync_budget_exceeded");

      // Wait for the background completion to finish before closing the savepoint tx.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(simulator.outboundLog.length, 1);
      assert.equal(simulator.outboundLog[0]?.action.action_type, "thread_reply");

      await app.close();
    }));
});
