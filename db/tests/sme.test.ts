/**
 * SME-1 DB + HTTP integration tests:
 * - Cross-tenant RLS isolation across all SME tables and atomic_notes
 * - Immutability enforcement (Tier 0/1 locked rules protected; telemetry allowed)
 * - Append-only external_ref_id uniqueness (active only)
 * - POST /api/v1/events/ingest (idempotency replay, identity override, Flow A)
 * - GET /api/v1/memory/graph (ring counts, priority/prevalence ordering, RLS)
 */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import { buildServer, type Caller } from "@zgres/api";
import {
  computeRadarLayout,
  renderMarkdown,
  SmeApiClient,
  startControlCenterServer,
} from "@zgres/control-center";
import { type ChatModel, StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import {
  type ChannelOutboundAction,
  ClickUpAdapter,
  DiscordAdapter,
  HOLDING_REPLY_TEXT,
  type IChannelAdapter,
  SimulatorAdapter,
  SlackAdapter,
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

describe("SME-3 live multi-channel adapters and cross-platform routing", { skip }, () => {
  it("wires cross-platform identities via /api/v1/identities with tenant RLS isolation", () =>
    inTx(async (s) => {
      const app = buildServer({
        tx: savepointTx(s.client),
        embedder: new StubEmbedder(),
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({
          tokA: { tenant: TENANT_A, actor: "admin_a" },
          tokB: { tenant: TENANT_B, actor: "admin_b" },
        }),
        sme: { enabled: true },
      });

      const linkDiscord = await app.inject({
        method: "POST",
        url: "/api/v1/identities",
        headers: { authorization: "Bearer tokA" },
        payload: {
          internal_user_id: "usr_founder",
          role: "founder",
          platform: "discord",
          platform_user_id: "disc_f1",
        },
      });
      assert.equal(linkDiscord.statusCode, 200);
      const discId = linkDiscord.json().identity.id as string;

      const linkSlack = await app.inject({
        method: "POST",
        url: "/api/v1/identities",
        headers: { authorization: "Bearer tokA" },
        payload: {
          internal_user_id: "usr_founder",
          role: "founder",
          platform: "slack",
          platform_user_id: "U_FOUNDER_1",
        },
      });
      assert.equal(linkSlack.statusCode, 200);

      // Tenant A lists both linked accounts for usr_founder
      const listA = await app.inject({
        method: "GET",
        url: "/api/v1/identities?internal_user_id=usr_founder",
        headers: { authorization: "Bearer tokA" },
      });
      assert.equal(listA.statusCode, 200);
      assert.equal(listA.json().identities.length, 2);

      // Tenant B sees zero identities
      const listB = await app.inject({
        method: "GET",
        url: "/api/v1/identities",
        headers: { authorization: "Bearer tokB" },
      });
      assert.equal(listB.statusCode, 200);
      assert.equal(listB.json().identities.length, 0);

      // Tenant B cannot delete Tenant A's identity
      const delCross = await app.inject({
        method: "DELETE",
        url: `/api/v1/identities/${discId}`,
        headers: { authorization: "Bearer tokB" },
      });
      assert.equal(delCross.statusCode, 404);

      // Tenant A can delete its own identity
      const delOwn = await app.inject({
        method: "DELETE",
        url: `/api/v1/identities/${discId}`,
        headers: { authorization: "Bearer tokA" },
      });
      assert.equal(delOwn.statusCode, 200);
      assert.equal(delOwn.json().deleted, true);

      await app.close();
    }));

  it("handles Discord PING, Slack url_verification, and rejects invalid webhook signatures", () =>
    inTx(async (s) => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const spki = publicKey.export({ format: "der", type: "spki" });
      const discordPubHex = spki.subarray(spki.length - 32).toString("hex");
      const slackSecret = "slack-test-secret";
      const nowSec = Math.floor(Date.now() / 1000);

      const discord = new DiscordAdapter({
        publicKey: discordPubHex,
        botToken: "disc-bot",
        tenantId: TENANT_A,
      });
      const slack = new SlackAdapter({
        signingSecret: slackSecret,
        botToken: "xoxb-test",
        tenantId: TENANT_A,
        now: () => nowSec,
      });

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder: new StubEmbedder(),
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "admin_a" } }),
        sme: { enabled: true, adapters: { discord, slack } },
      });

      // Invalid Discord signature -> 401
      const badDisc = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/discord",
        headers: {
          "content-type": "application/json",
          "x-signature-ed25519": "00".repeat(64),
          "x-signature-timestamp": String(nowSec),
        },
        payload: JSON.stringify({ type: 1 }),
      });
      assert.equal(badDisc.statusCode, 401);

      // Valid Discord PING -> PONG { type: 1 }
      const pingBody = JSON.stringify({ type: 1 });
      const pingTs = String(nowSec);
      const pingSig = sign(null, Buffer.from(`${pingTs}${pingBody}`, "utf8"), privateKey).toString(
        "hex",
      );
      const pongRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/discord",
        headers: {
          "content-type": "application/json",
          "x-signature-ed25519": pingSig,
          "x-signature-timestamp": pingTs,
        },
        payload: pingBody,
      });
      assert.equal(pongRes.statusCode, 200);
      assert.deepEqual(pongRes.json(), { type: 1 });

      // Valid Slack url_verification -> { challenge }
      const challengeBody = JSON.stringify({
        type: "url_verification",
        challenge: "challenge_token_123",
      });
      const slackTs = String(nowSec);
      const slackSig = `v0=${createHmac("sha256", slackSecret)
        .update(`v0:${slackTs}:${challengeBody}`)
        .digest("hex")}`;
      const challengeRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/slack",
        headers: {
          "content-type": "application/json",
          "x-slack-signature": slackSig,
          "x-slack-request-timestamp": slackTs,
        },
        payload: challengeBody,
      });
      assert.equal(challengeRes.statusCode, 200);
      assert.deepEqual(challengeRes.json(), { challenge: "challenge_token_123" });

      // Stale Slack timestamp (> 300s) -> 401
      const staleTs = String(nowSec - 600);
      const staleSig = `v0=${createHmac("sha256", slackSecret)
        .update(`v0:${staleTs}:${challengeBody}`)
        .digest("hex")}`;
      const staleRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/slack",
        headers: {
          "content-type": "application/json",
          "x-slack-signature": staleSig,
          "x-slack-request-timestamp": staleTs,
        },
        payload: challengeBody,
      });
      assert.equal(staleRes.statusCode, 401);

      await app.close();
    }));

  it("SME-3 exit: Discord question -> gap escalated to founder Slack DM -> Slack [Approve] -> core rule locked -> cited reply posted to Discord thread", () =>
    inTx(async (s) => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const spki = publicKey.export({ format: "der", type: "spki" });
      const discordPubHex = spki.subarray(spki.length - 32).toString("hex");
      const slackSecret = "slack-e2e-secret";
      const nowSec = Math.floor(Date.now() / 1000);

      // Capture all outbound HTTP calls made by DiscordAdapter and SlackAdapter.
      const discordOutbound: { url: string; body: Record<string, unknown> }[] = [];
      const slackOutbound: { url: string; body: Record<string, unknown> }[] = [];

      const discord = new DiscordAdapter({
        publicKey: discordPubHex,
        botToken: "disc-bot-tok",
        tenantId: TENANT_A,
        botUserId: "BOT_ZGRES",
        fetch: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          discordOutbound.push({ url, body });
          return new Response(JSON.stringify({ id: `disc_msg_${discordOutbound.length}` }), {
            status: 200,
          });
        },
      });

      const slack = new SlackAdapter({
        signingSecret: slackSecret,
        botToken: "xoxb-e2e",
        tenantId: TENANT_A,
        now: () => nowSec,
        fetch: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          slackOutbound.push({ url, body });
          if (url.endsWith("/conversations.open")) {
            return new Response(JSON.stringify({ ok: true, channel: { id: "D_FOUNDER_SLACK" } }), {
              status: 200,
            });
          }
          return new Response(
            JSON.stringify({ ok: true, ts: `170000000${slackOutbound.length}.000100` }),
            { status: 200 },
          );
        },
      });

      // Configure tenant A's founder preferred channel = slack
      await s.as("zg_admin", TENANT_A, true);
      await s.q(
        `INSERT INTO tenants (id, name, founder_preferred_channel)
         VALUES ($1, 'Acme Corp', 'slack')
         ON CONFLICT (id) DO UPDATE SET founder_preferred_channel = 'slack'`,
        [TENANT_A],
      );

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder: new StubEmbedder(),
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "admin_a" } }),
        sme: { enabled: true, adapters: { discord, slack } },
      });

      // Wire cross-platform identities: employee on Discord, founder on Slack
      await app.inject({
        method: "POST",
        url: "/api/v1/identities",
        headers: { authorization: "Bearer tokA" },
        payload: {
          internal_user_id: "usr_emp_1",
          role: "employee",
          platform: "discord",
          platform_user_id: "DISC_EMP_42",
        },
      });
      await app.inject({
        method: "POST",
        url: "/api/v1/identities",
        headers: { authorization: "Bearer tokA" },
        payload: {
          internal_user_id: "usr_founder_1",
          role: "founder",
          platform: "slack",
          platform_user_id: "U_FOUNDER_99",
        },
      });

      // 1. Employee asks an operational question in a Discord thread
      const discordQuestionPayload = JSON.stringify({
        id: "disc_evt_q1",
        channel_id: "chan_ops_1",
        thread_id: "thr_discord_777",
        author: { id: "DISC_EMP_42" },
        content: "<@BOT_ZGRES> What is our contractor equipment reimbursement limit?",
        mentions: [{ id: "BOT_ZGRES" }],
      });
      const discTs = String(nowSec);
      const discSig = sign(
        null,
        Buffer.from(`${discTs}${discordQuestionPayload}`, "utf8"),
        privateKey,
      ).toString("hex");

      const askRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/discord",
        headers: {
          "content-type": "application/json",
          "x-signature-ed25519": discSig,
          "x-signature-timestamp": discTs,
        },
        payload: discordQuestionPayload,
      });
      assert.equal(askRes.statusCode, 200);
      const askBody = askRes.json();
      assert.equal(askBody.status, "escalated");
      const escalationId = askBody.escalation_id as string;
      assert.ok(escalationId);

      // Verify holding reply posted to the original Discord thread
      assert.equal(discordOutbound.length, 1);
      assert.equal(
        discordOutbound[0]?.url,
        "https://discord.com/api/v10/channels/thr_discord_777/messages",
      );
      assert.equal(discordOutbound[0]?.body.content, HOLDING_REPLY_TEXT);

      // Verify approval card appeared in founder's Slack DM with Block Kit buttons
      assert.equal(slackOutbound.length, 2);
      assert.equal(slackOutbound[0]?.url, "https://slack.com/api/conversations.open");
      assert.equal(slackOutbound[0]?.body.users, "U_FOUNDER_99");
      assert.equal(slackOutbound[1]?.url, "https://slack.com/api/chat.postMessage");
      assert.equal(slackOutbound[1]?.body.channel, "D_FOUNDER_SLACK");
      const blocks = slackOutbound[1]?.body.blocks as Array<Record<string, unknown>>;
      const actionsBlock = blocks.find((b) => b.type === "actions");
      assert.ok(actionsBlock, "Slack approval card must include interactive actions block");

      // 2. Founder clicks [Approve] in Slack with authoritative ruling
      const rulingText =
        "Contractor equipment reimbursement is capped at $1,000 per year with receipt.";
      const slackCallbackPayload = {
        type: "block_actions",
        trigger_id: "trig_approve_1",
        user: { id: "U_FOUNDER_99" },
        channel: { id: "D_FOUNDER_SLACK" },
        message: { ts: "1700000002.000100" },
        state: {
          values: {
            [`sme_ruling_input:${escalationId}`]: {
              ruling_text: { value: rulingText },
            },
          },
        },
        actions: [
          {
            action_id: `sme:approve:${escalationId}`,
            value: `sme:approve:${escalationId}`,
            action_ts: "1700000005.000100",
          },
        ],
      };
      const rawForm = `payload=${encodeURIComponent(JSON.stringify(slackCallbackPayload))}`;
      const slackTs = String(nowSec);
      const slackSig = `v0=${createHmac("sha256", slackSecret)
        .update(`v0:${slackTs}:${rawForm}`)
        .digest("hex")}`;

      const approveRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/slack",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-signature": slackSig,
          "x-slack-request-timestamp": slackTs,
        },
        payload: rawForm,
      });
      assert.equal(approveRes.statusCode, 200);
      const approveBody = approveRes.json();
      assert.equal(approveBody.status, "processed");
      assert.equal(approveBody.reason, "escalation_approved");
      assert.ok(approveBody.locked_node_id);

      // Verify rule is locked as immutable Tier 1 core note in DB
      await s.as("zg_api", TENANT_A);
      const lockedNote = await s.one<{
        ring: string;
        effective_tier: number;
        human_verified: boolean;
      }>("SELECT ring, effective_tier, human_verified FROM atomic_notes WHERE id = $1", [
        approveBody.locked_node_id,
      ]);
      assert.equal(lockedNote.ring, "core");
      assert.equal(lockedNote.effective_tier, 1);
      assert.equal(lockedNote.human_verified, true);

      // Verify final cited answer posted back to the original Discord thread!
      assert.equal(discordOutbound.length, 2);
      assert.equal(
        discordOutbound[1]?.url,
        "https://discord.com/api/v10/channels/thr_discord_777/messages",
      );
      assert.ok(
        String(discordOutbound[1]?.body.content).includes(rulingText),
        "Discord thread reply must include approved ruling text",
      );
      assert.ok(
        String(discordOutbound[1]?.body.content).includes(approveBody.locked_node_id),
        "Discord thread reply must cite the locked core memory node",
      );

      // 3. Subsequent Discord question now answers directly from locked core memory
      const followUpPayload = JSON.stringify({
        id: "disc_evt_q2",
        channel_id: "chan_ops_1",
        thread_id: "thr_discord_778",
        author: { id: "DISC_EMP_42" },
        content: `<@BOT_ZGRES> ${rulingText}`,
        mentions: [{ id: "BOT_ZGRES" }],
      });
      const followUpSig = sign(
        null,
        Buffer.from(`${discTs}${followUpPayload}`, "utf8"),
        privateKey,
      ).toString("hex");
      const followUpRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/discord",
        headers: {
          "content-type": "application/json",
          "x-signature-ed25519": followUpSig,
          "x-signature-timestamp": discTs,
        },
        payload: followUpPayload,
      });
      assert.equal(followUpRes.statusCode, 200);
      assert.equal(followUpRes.json().status, "processed");
      assert.equal(discordOutbound.length, 3);
      assert.equal(
        discordOutbound[2]?.url,
        "https://discord.com/api/v10/channels/thr_discord_778/messages",
      );

      await app.close();
    }));
});

describe(
  'SME-4 "Beauty Sleep" compaction, living SOP wiki and deflection metrics',
  { skip },
  () => {
    it("SME-4 exit: 20 overlapping perimeter notes -> compaction deduplicates to active, raises deflection rate, writes compaction_runs diff, and compiles versioned SOP wiki with citations", () =>
      inTx(async (s) => {
        const embedder = new StubEmbedder();
        const app = buildServer({
          tx: savepointTx(s.client),
          embedder,
          chat: new StubChat(),
          dbRole: "zg_api",
          authenticate: makeAuth({
            tokA: { tenant: TENANT_A, actor: "founder_a" },
            tokB: { tenant: TENANT_B, actor: "founder_b" },
          }),
          sme: { enabled: true },
        });

        // Inject 20 overlapping conversational perimeter notes across 2 domains
        // (10 refund notes, 10 onboarding notes) using identical/near-identical topic embeddings
        // plus a messy tag variant (#Refund_Policy) to exercise tag normalization.
        await s.as("zg_api", TENANT_A);
        const refundTag = await s.one<{ id: string }>(
          "INSERT INTO tags (name, criticality_tier) VALUES ('#Refund_Policy', 2) RETURNING id",
        );
        const onboardTag = await s.one<{ id: string }>(
          "INSERT INTO tags (name, criticality_tier) VALUES ('onboarding', 2) RETURNING id",
        );

        const refundBaseText =
          "Customer refund requests above $500 require founder approval within 48 hours.";
        const onboardBaseText =
          "New engineers receive a $2,500 laptop stipend during their first week of onboarding.";
        const [refundVec, onboardVec] = await embedder.embed([refundBaseText, onboardBaseText]);
        assert.ok(refundVec && onboardVec);

        for (let i = 0; i < 10; i++) {
          const note = await s.one<{ id: string }>(
            `INSERT INTO atomic_notes (content, title, ring, embedding, created_by_role)
           VALUES ($1, $2, 'exterior', $3::vector, 'founder')
           RETURNING id`,
            [
              i === 0 ? refundBaseText : `${refundBaseText} (chat note ${i})`,
              `Refund note ${i}`,
              toVectorLiteral(refundVec),
            ],
          );
          await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
            note.id,
            refundTag.id,
          ]);
        }

        for (let i = 0; i < 10; i++) {
          const note = await s.one<{ id: string }>(
            `INSERT INTO atomic_notes (content, title, ring, embedding, created_by_role)
           VALUES ($1, $2, 'exterior', $3::vector, 'founder')
           RETURNING id`,
            [
              i === 0 ? onboardBaseText : `${onboardBaseText} (chat note ${i})`,
              `Onboarding note ${i}`,
              toVectorLiteral(onboardVec),
            ],
          );
          await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
            note.id,
            onboardTag.id,
          ]);
        }

        // Before compaction, querying the perimeter-only notes escalates (0% deflection).
        const preQuery = await app.inject({
          method: "POST",
          url: "/api/v1/events/ingest",
          headers: { authorization: "Bearer tokA" },
          payload: {
            event_id: "evt_pre_compaction_q",
            event_type: "direct_query",
            resolved_role: "employee",
            text: refundBaseText,
          },
        });
        assert.equal(preQuery.statusCode, 200);
        assert.equal(preQuery.json().status, "escalated");

        const metricsBefore = await app.inject({
          method: "GET",
          url: "/api/v1/metrics/deflection?timeframe=7d",
          headers: { authorization: "Bearer tokA" },
        });
        assert.equal(metricsBefore.statusCode, 200);
        assert.equal(metricsBefore.json().deflection_rate, 0);
        assert.equal(metricsBefore.json().total_queries, 1);
        assert.equal(metricsBefore.json().escalations, 1);

        // Trigger Flow D compaction via POST /api/v1/compaction/run
        const runRes = await app.inject({
          method: "POST",
          url: "/api/v1/compaction/run",
          headers: { authorization: "Bearer tokA" },
          payload: { force_full: false },
        });
        assert.equal(runRes.statusCode, 200);
        const runBody = runRes.json();
        assert.equal(runBody.status, "completed");
        assert.equal(runBody.run.nodes_merged, 18); // 20 notes -> 2 canonical active survivors
        assert.equal(runBody.run.nodes_promoted, 2);
        assert.ok(runBody.run.diff_summary.tags_normalized >= 1);
        assert.ok(runBody.run.diff_summary.wiki_slugs_updated.includes("refund-policy"));
        assert.ok(runBody.run.diff_summary.wiki_slugs_updated.includes("onboarding"));

        // GET /api/v1/compaction/latest returns the recorded compaction_runs row
        const latestRes = await app.inject({
          method: "GET",
          url: "/api/v1/compaction/latest",
          headers: { authorization: "Bearer tokA" },
        });
        assert.equal(latestRes.statusCode, 200);
        assert.equal(latestRes.json().run_id, runBody.job_id);
        assert.equal(latestRes.json().nodes_merged, 18);

        // GET /api/v1/wiki lists both compiled SOPs and GET /api/v1/wiki/refund-policy has verified sources
        const wikiList = await app.inject({
          method: "GET",
          url: "/api/v1/wiki",
          headers: { authorization: "Bearer tokA" },
        });
        assert.equal(wikiList.statusCode, 200);
        assert.equal(wikiList.json().documents.length, 2);

        const refundSop = await app.inject({
          method: "GET",
          url: "/api/v1/wiki/refund-policy",
          headers: { authorization: "Bearer tokA" },
        });
        assert.equal(refundSop.statusCode, 200);
        assert.equal(refundSop.json().version, 1);
        assert.equal(refundSop.json().sources.length, 1);
        assert.equal(refundSop.json().sources[0].ring_tier, "active");
        assert.ok(refundSop.json().markdown_body.includes(refundSop.json().sources[0].node_id));

        // After compaction, querying the same topics now deflects automatically -> deflection rate rises!
        const postQ1 = await app.inject({
          method: "POST",
          url: "/api/v1/events/ingest",
          headers: { authorization: "Bearer tokA" },
          payload: {
            event_id: "evt_post_compaction_q1",
            event_type: "direct_query",
            resolved_role: "employee",
            text: refundBaseText,
          },
        });
        assert.equal(postQ1.statusCode, 200);
        assert.equal(postQ1.json().status, "processed");

        const postQ2 = await app.inject({
          method: "POST",
          url: "/api/v1/events/ingest",
          headers: { authorization: "Bearer tokA" },
          payload: {
            event_id: "evt_post_compaction_q2",
            event_type: "direct_query",
            resolved_role: "employee",
            text: onboardBaseText,
          },
        });
        assert.equal(postQ2.statusCode, 200);
        assert.equal(postQ2.json().status, "processed");

        const metricsAfter = await app.inject({
          method: "GET",
          url: "/api/v1/metrics/deflection?timeframe=7d",
          headers: { authorization: "Bearer tokA" },
        });
        assert.equal(metricsAfter.statusCode, 200);
        assert.equal(metricsAfter.json().total_queries, 3);
        assert.equal(metricsAfter.json().automated_resolutions, 2);
        assert.equal(metricsAfter.json().escalations, 1);
        assert.ok(metricsAfter.json().deflection_rate > metricsBefore.json().deflection_rate);

        // Tenant B sees zero wiki docs, 404 latest compaction, and 0 deflection queries (RLS isolation).
        const wikiB = await app.inject({
          method: "GET",
          url: "/api/v1/wiki",
          headers: { authorization: "Bearer tokB" },
        });
        assert.equal(wikiB.statusCode, 200);
        assert.equal(wikiB.json().documents.length, 0);

        const latestB = await app.inject({
          method: "GET",
          url: "/api/v1/compaction/latest",
          headers: { authorization: "Bearer tokB" },
        });
        assert.equal(latestB.statusCode, 404);

        await app.close();
      }));

    it("decays 30-day stale malleable notes, creates contradicts edges, and strictly skips Tier 1 immutable rules", () =>
      inTx(async (s) => {
        const embedder = new StubEmbedder();
        const [vec] = await embedder.embed(["Shipping expedited orders requires VP sign-off."]);
        assert.ok(vec);

        await s.as("zg_admin", TENANT_A, true);
        const t1Tag = await s.one<{ id: string }>(
          "INSERT INTO tags (name, criticality_tier) VALUES ('sme:founder_rule', 1) RETURNING id",
        );
        // Old Tier 1 locked core rule (45 days old) -> MUST NOT decay
        const lockedRule = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding, human_verified, verified_by, verified_at, created_at)
         VALUES ('Shipping expedited orders requires VP sign-off.', 'Expedited Rule', 'core', $1::vector, true, 'founder:f1', now(), now() - interval '45 days')
         RETURNING id`,
          [toVectorLiteral(vec)],
        );
        await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
          lockedRule.id,
          t1Tag.id,
        ]);

        // Old malleable Tier 2 note (45 days old, unaccessed) -> MUST decay (quarantined + decayed_at)
        const staleNote = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding, created_at)
         VALUES ('Temporary office parking pass code is 1234.', 'Old Parking', 'exterior', $1::vector, now() - interval '45 days')
         RETURNING id`,
          [toVectorLiteral(vec)],
        );

        // Fresh contradicting perimeter note opposing the core rule -> MUST create contradicts edge
        await s.as("zg_api", TENANT_A);
        await s.q(
          `INSERT INTO atomic_notes (content, title, ring, embedding)
         VALUES ('Shipping expedited orders does not require VP sign-off.', 'Contradicting Note', 'exterior', $1::vector)`,
          [toVectorLiteral(vec)],
        );

        const app = buildServer({
          tx: savepointTx(s.client),
          embedder,
          chat: new StubChat(),
          dbRole: "zg_api",
          authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "founder_a" } }),
          sme: { enabled: true },
        });

        const runRes = await app.inject({
          method: "POST",
          url: "/api/v1/compaction/run",
          headers: { authorization: "Bearer tokA" },
          payload: { force_full: false, decay_days: 30 },
        });
        assert.equal(runRes.statusCode, 200);
        const run = runRes.json().run;
        assert.equal(run.nodes_decayed, 1);
        assert.ok(run.diff_summary.decayed_note_ids.includes(staleNote.id));
        assert.ok(run.conflicts_flagged >= 1);

        // Verify stale malleable note is quarantined with decayed_at & grace expiry
        await s.as("zg_api", TENANT_A);
        const staleRow = await s.one<{
          status: string;
          decayed_at: Date | null;
          quarantine_expires_at: Date | null;
        }>("SELECT status, decayed_at, quarantine_expires_at FROM atomic_notes WHERE id = $1", [
          staleNote.id,
        ]);
        assert.equal(staleRow.status, "quarantined");
        assert.ok(staleRow.decayed_at);
        assert.ok(staleRow.quarantine_expires_at);

        // Verify Tier 1 locked core rule was strictly untouched
        const lockedRow = await s.one<{ status: string; decayed_at: Date | null }>(
          "SELECT status, decayed_at FROM atomic_notes WHERE id = $1",
          [lockedRule.id],
        );
        assert.equal(lockedRow.status, "active");
        assert.equal(lockedRow.decayed_at, null);

        await app.close();
      }));

    it("folds perimeter notes that repeat an established note into it, leaving core rules untouched", () =>
      inTx(async (s) => {
        const embedder = new StubEmbedder();
        const [hoursVec, resetVec, otherVec] = await embedder.embed([
          "Chat support is staffed 08:00 to 20:00 CET on weekdays.",
          "Support never resets a password over chat.",
          "Feature requests are logged on the product board.",
        ]);
        assert.ok(hoursVec && resetVec && otherVec);

        await s.as("zg_admin", TENANT_A, true);
        const lockedRule = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding, human_verified, verified_by, verified_at, created_at)
         VALUES ('Support never resets a password over chat.', 'Password resets', 'core', $1::vector, true, 'founder:f1', now(), now() - interval '10 days')
         RETURNING id`,
          [toVectorLiteral(resetVec)],
        );
        await s.as("zg_api", TENANT_A);
        const established = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding, created_at)
         VALUES ('Chat support is staffed 08:00 to 20:00 CET on weekdays.', 'Support hours', 'connective', $1::vector, now() - interval '10 days')
         RETURNING id`,
          [toVectorLiteral(hoursVec)],
        );
        const tag = await s.one<{ id: string }>(
          "INSERT INTO tags (name, criticality_tier) VALUES ('support-hours', 2) RETURNING id",
        );
        const hoursDup = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding)
         VALUES ('Chat support runs from 08:00 to 20:00 CET, Monday to Friday.', 'Chat hours', 'exterior', $1::vector)
         RETURNING id`,
          [toVectorLiteral(hoursVec)],
        );
        await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [hoursDup.id, tag.id]);
        const resetDup = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding)
         VALUES ('Never reset passwords in chat; send the reset link.', 'Resetting passwords', 'exterior', $1::vector)
         RETURNING id`,
          [toVectorLiteral(resetVec)],
        );
        const unrelated = await s.one<{ id: string }>(
          `INSERT INTO atomic_notes (content, title, ring, embedding)
         VALUES ('Feature requests are logged on the product board.', 'Feature requests', 'exterior', $1::vector)
         RETURNING id`,
          [toVectorLiteral(otherVec)],
        );

        const app = buildServer({
          tx: savepointTx(s.client),
          embedder,
          chat: new StubChat(),
          dbRole: "zg_api",
          authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "founder_a" } }),
          sme: { enabled: true },
        });
        const runRes = await app.inject({
          method: "POST",
          url: "/api/v1/compaction/run",
          headers: { authorization: "Bearer tokA" },
          payload: { force_full: false },
        });
        assert.equal(runRes.statusCode, 200);
        const run = runRes.json().run;
        assert.equal(run.nodes_merged, 2);
        assert.deepEqual(
          [...run.diff_summary.merged_note_ids].sort(),
          [hoursDup.id, resetDup.id].sort(),
        );

        await s.as("zg_api", TENANT_A);
        const status = async (id: string) =>
          (await s.one<{ status: string }>("SELECT status FROM atomic_notes WHERE id = $1", [id]))
            .status;
        assert.equal(await status(hoursDup.id), "superseded");
        assert.equal(await status(resetDup.id), "superseded");
        assert.equal(await status(unrelated.id), "active");
        const edges = await s.q<{ source_note_id: string; target_note_id: string }>(
          "SELECT source_note_id, target_note_id FROM memory_edges WHERE relation_type = 'duplicate_of' AND source_note_id = ANY($1::uuid[])",
          [[hoursDup.id, resetDup.id]],
        );
        assert.equal(edges.rows.length, 2);
        // Tags carry onto the plain connective note, never onto the locked core rule.
        const tagged = await s.q("SELECT 1 FROM note_tags WHERE note_id = $1 AND tag_id = $2", [
          established.id,
          tag.id,
        ]);
        assert.equal(tagged.rows.length, 1);
        const est = await s.one<{ mention_count: number; ring: string }>(
          "SELECT mention_count, ring FROM atomic_notes WHERE id = $1",
          [established.id],
        );
        assert.deepEqual(est, { mention_count: 2, ring: "connective" });
        const core = await s.one<{ ring: string; status: string; tags: number }>(
          `SELECT ring, status, (SELECT count(*)::int FROM note_tags WHERE note_id = n.id) AS tags
             FROM atomic_notes n WHERE id = $1`,
          [lockedRule.id],
        );
        assert.deepEqual(core, { ring: "core", status: "active", tags: 0 });

        await app.close();
      }));
  },
);

describe("SME-5 ClickUp adapter, in-place Doc diff sync, preflight & SOP drift", { skip }, () => {
  const clickupSecret = "cu-webhook-secret-e2e";
  const signClickUp = (raw: string) =>
    createHmac("sha256", clickupSecret).update(raw).digest("hex");

  it("updates edited ClickUp Doc headings in place with zero duplicates and preserved memory_edges", () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const docApiCalls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        docApiCalls.push(url);
        if (url.endsWith("/v3/workspaces/ws-e2e/docs")) {
          return new Response(
            JSON.stringify({
              docs: [
                {
                  id: "doc-pol",
                  name: "Finance SOP",
                  date_updated: 2000,
                  parent: { name: "Finance" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v3/workspaces/ws-e2e/docs/doc-pol/pages")) {
          return new Response(
            JSON.stringify([
              {
                id: "pg-1",
                name: "Refunds",
                content:
                  "# Refund Policy\nRefunds up to $500 are self-serve.\n\n## Escalations\nEscalate disputes over $1000.",
                date_updated: 2000,
              },
            ]),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const clickup = new ClickUpAdapter({
        webhookSecret: clickupSecret,
        apiToken: "pk_e2e",
        workspaceId: "ws-e2e",
        tenantId: TENANT_A,
        fetch: mockFetch,
      });

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder,
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "founder_a" } }),
        sme: { enabled: true, adapters: { clickup } },
      });

      // 1. Poll ClickUp Docs API via workspace_id -> inserts 2 sections + advances watermark
      const poll1 = await app.inject({
        method: "POST",
        url: "/api/v1/artifacts/clickup/sync-docs",
        headers: { authorization: "Bearer tokA" },
        payload: { workspace_id: "ws-e2e" },
      });
      assert.equal(poll1.statusCode, 200);
      assert.equal(poll1.json().inserted, 2);
      assert.equal(poll1.json().watermark_ms, 2000);

      // Re-polling with no newer date_updated checks 0 docs
      const poll2 = await app.inject({
        method: "POST",
        url: "/api/v1/artifacts/clickup/sync-docs",
        headers: { authorization: "Bearer tokA" },
        payload: { workspace_id: "ws-e2e" },
      });
      assert.equal(poll2.statusCode, 200);
      assert.equal(poll2.json().docs_checked, 0);

      // Attach both an incoming and outgoing memory_edge to the Refund Policy section
      await s.as("zg_api", TENANT_A);
      const sec1 = await s.one<{ id: string }>(
        `SELECT id FROM atomic_notes
          WHERE external_ref_id = 'clickup:doc:doc-pol:pg-1#refund-policy'
            AND status = 'active'`,
      );
      const neighbor = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, title, ring)
         VALUES ('Chargeback handling links to Refund Policy.', 'Chargeback Note', 'connective')
         RETURNING id`,
      );
      await s.q(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1::uuid, $2::uuid, 'supports', 0.88), ($2::uuid, $1::uuid, 'extends', 0.77)`,
        [neighbor.id, sec1.id],
      );

      // 2. Sync unchanged markdown -> 0 inserts, 0 updates, 2 unchanged
      const unchangedRes = await app.inject({
        method: "POST",
        url: "/api/v1/artifacts/clickup/sync-docs",
        headers: { authorization: "Bearer tokA" },
        payload: {
          doc_id: "doc-pol",
          page_id: "pg-1",
          doc_name: "Finance SOP",
          page_name: "Refunds",
          list_or_folder: "Finance",
          markdown:
            "# Refund Policy\nRefunds up to $500 are self-serve.\n\n## Escalations\nEscalate disputes over $1000.",
        },
      });
      assert.equal(unchangedRes.statusCode, 200);
      assert.equal(unchangedRes.json().unchanged, 2);
      assert.equal(unchangedRes.json().updated, 0);

      // 3. Edit heading #1 only -> 1 updated, 1 unchanged; zero duplicate active nodes; edges preserved
      const editedRes = await app.inject({
        method: "POST",
        url: "/api/v1/artifacts/clickup/sync-docs",
        headers: { authorization: "Bearer tokA" },
        payload: {
          doc_id: "doc-pol",
          page_id: "pg-1",
          doc_name: "Finance SOP",
          page_name: "Refunds",
          list_or_folder: "Finance",
          markdown:
            "# Refund Policy\nRefunds up to $750 are self-serve with receipt.\n\n## Escalations\nEscalate disputes over $1000.",
        },
      });
      assert.equal(editedRes.statusCode, 200);
      const editBody = editedRes.json();
      assert.equal(editBody.updated, 1);
      assert.equal(editBody.unchanged, 1);

      await s.as("zg_api", TENANT_A);
      const activeRows = await s.q<{ id: string; content: string }>(
        `SELECT id, content FROM atomic_notes
          WHERE external_ref_id = 'clickup:doc:doc-pol:pg-1#refund-policy'
            AND status = 'active'`,
      );
      assert.equal(activeRows.rowCount, 1, "must have exactly one active node per Doc section");
      const newSec1 = activeRows.rows[0] as { id: string; content: string };
      assert.notEqual(newSec1.id, sec1.id);
      assert.match(newSec1.content, /\$750/);

      const priorRow = await s.one<{ status: string }>(
        "SELECT status FROM atomic_notes WHERE id = $1",
        [sec1.id],
      );
      assert.equal(priorRow.status, "superseded");

      // Verify superseded_by edge AND carried-forward incoming + outgoing edges
      const supersededEdge = await s.q(
        `SELECT 1 FROM memory_edges
          WHERE source_note_id = $1 AND target_note_id = $2 AND relation_type = 'superseded_by'`,
        [sec1.id, newSec1.id],
      );
      assert.equal(supersededEdge.rowCount, 1);

      const carriedIn = await s.q(
        `SELECT 1 FROM memory_edges
          WHERE source_note_id = $1 AND target_note_id = $2 AND relation_type = 'supports'`,
        [neighbor.id, newSec1.id],
      );
      const carriedOut = await s.q(
        `SELECT 1 FROM memory_edges
          WHERE source_note_id = $1 AND target_note_id = $2 AND relation_type = 'extends'`,
        [newSec1.id, neighbor.id],
      );
      assert.equal(carriedIn.rowCount, 1, "incoming edge must survive Doc revision");
      assert.equal(carriedOut.rowCount, 1, "outgoing edge must survive Doc revision");

      await app.close();
    }));

  it("runs <1.5s zero-prompt preflight on Needs Founder and cross-channel Slack unblock synced back to ClickUp", () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const slackSecret = "slack-secret-cu-e2e";
      const nowSec = Math.floor(Date.now() / 1000);
      const signSlack = (raw: string) =>
        `v0=${createHmac("sha256", slackSecret).update(`v0:${nowSec}:${raw}`).digest("hex")}`;

      const clickupComments: { taskId: string; text: string }[] = [];
      const slackPosts: { channel: string; text: string }[] = [];

      const clickup = new ClickUpAdapter({
        webhookSecret: clickupSecret,
        apiToken: "pk_e2e",
        tenantId: TENANT_A,
        fetch: async (input, init) => {
          const url = String(input);
          const match = /\/v2\/task\/([^/]+)\/comment/.exec(url);
          const body = JSON.parse(String(init?.body ?? "{}")) as { comment_text: string };
          if (match?.[1]) {
            clickupComments.push({ taskId: match[1], text: body.comment_text });
          }
          return new Response(JSON.stringify({ id: `cu-cmt-${clickupComments.length}` }), {
            status: 200,
          });
        },
      });

      const slack = new SlackAdapter({
        signingSecret: slackSecret,
        botToken: "xoxb-e2e",
        tenantId: TENANT_A,
        now: () => nowSec,
        fetch: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (url.endsWith("/conversations.open")) {
            return new Response(JSON.stringify({ ok: true, channel: { id: "D_FOUNDER_CU" } }), {
              status: 200,
            });
          }
          if (url.endsWith("/chat.postMessage")) {
            slackPosts.push({ channel: String(body.channel), text: String(body.text ?? "") });
            return new Response(JSON.stringify({ ok: true, ts: "1700000.1" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      // Configure tenant founder preferred channel = slack, seed founder identity and one locked core rule
      await s.as("zg_admin", TENANT_A, true);
      await s.q(
        `INSERT INTO tenants (id, name, founder_preferred_channel)
         VALUES ($1, 'ClickUp Co', 'slack')
         ON CONFLICT (id) DO UPDATE SET founder_preferred_channel = 'slack'`,
        [TENANT_A],
      );
      const t1Tag = await s.one<{ id: string }>(
        "INSERT INTO tags (name, criticality_tier) VALUES ('sme:founder_rule', 1) RETURNING id",
      );
      const knownQuestion = "What is the standard enterprise invoice payment term for net billing?";
      const [knownVec] = await embedder.embed([knownQuestion]);
      const knownRule = await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, title, ring, embedding, human_verified, verified_by, verified_at)
         VALUES ($1, 'Enterprise Net Terms', 'core', $2::vector, true, 'founder:f1', now())
         RETURNING id`,
        [
          `${knownQuestion} Standard enterprise invoice payment term is Net 30.`,
          toVectorLiteral(knownVec as number[]),
        ],
      );
      await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
        knownRule.id,
        t1Tag.id,
      ]);

      await s.as("zg_api", TENANT_A);
      await s.q(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('usr_founder', 'founder', 'slack', 'U_FOUNDER_SL'),
                ('usr_emp', 'employee', 'clickup', '4001')`,
      );

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder,
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "usr_founder" } }),
        sme: { enabled: true, adapters: { clickup, slack } },
      });

      // Case A: Known core rule -> zero-prompt preflight posts cited comment in <1.5 s
      const knownPayload = JSON.stringify({
        event: "taskStatusUpdated",
        task_id: "cu-known-1",
        task: {
          id: "cu-known-1",
          name: knownQuestion,
          list: { name: "Billing" },
          priority: { priority: "high" },
        },
        history_items: [
          {
            id: "h-known-1",
            field: "status",
            before: { status: "open" },
            after: { status: "Needs Founder" },
            user: { id: 4001 },
          },
        ],
      });
      const t0 = Date.now();
      const preflightRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/clickup",
        headers: {
          "content-type": "application/json",
          "x-signature": signClickUp(knownPayload),
        },
        payload: knownPayload,
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(preflightRes.statusCode, 200);
      assert.equal(preflightRes.json().status, "processed");
      assert.ok(elapsedMs < 1500, `preflight exceeded 1.5s SLA (${elapsedMs}ms)`);
      assert.equal(clickupComments.length, 1);
      assert.equal(clickupComments[0]?.taskId, "cu-known-1");
      assert.match(clickupComments[0]?.text ?? "", /Enterprise Net Terms/);

      // Case B: Missing policy -> escalates to Slack DM -> founder approves -> synced back to ClickUp
      const unknownPayload = JSON.stringify({
        event: "taskStatusUpdated",
        task_id: "cu-esc-2",
        task: {
          id: "cu-esc-2",
          name: "Quantum hardware leasing exemption for beta pilot",
          list: { name: "Hardware Ops" },
          priority: { priority: "urgent" },
        },
        history_items: [
          {
            id: "h-esc-2",
            field: "status",
            before: { status: "in progress" },
            after: { status: "Needs Founder" },
            user: { id: 4001 },
          },
        ],
      });
      const escRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/clickup",
        headers: {
          "content-type": "application/json",
          "x-signature": signClickUp(unknownPayload),
        },
        payload: unknownPayload,
      });
      assert.equal(escRes.statusCode, 200);
      const escId = escRes.json().escalation_id as string;
      assert.ok(escId);
      assert.equal(slackPosts.length, 1, "Slack DM approval card must be dispatched");
      assert.equal(clickupComments.length, 2, "ClickUp holding comment must be posted");
      assert.equal(clickupComments[1]?.taskId, "cu-esc-2");

      // Founder approves on Slack -> ruling locked in core & synced back to ClickUp ticket thread
      const slackCallbackPayload = JSON.stringify({
        type: "block_actions",
        trigger_id: "trig-cu-1",
        user: { id: "U_FOUNDER_SL" },
        channel: { id: "D_FOUNDER_CU" },
        actions: [{ action_id: `sme:approve:${escId}` }],
        state: {
          values: {
            ruling_block: {
              ruling_input: {
                value: "Beta pilot hardware leases require a signed hardware return addendum.",
              },
            },
          },
        },
      });
      const slackRaw = new URLSearchParams({ payload: slackCallbackPayload }).toString();
      const approveRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/slack",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(nowSec),
          "x-slack-signature": signSlack(slackRaw),
        },
        payload: slackRaw,
      });
      assert.equal(approveRes.statusCode, 200);
      assert.ok(approveRes.json().locked_node_id);
      assert.equal(clickupComments.length, 3, "approved ruling must sync back to ClickUp ticket");
      assert.equal(clickupComments[2]?.taskId, "cu-esc-2");
      assert.match(clickupComments[2]?.text ?? "", /signed hardware return addendum/);

      await app.close();
    }));

  it("detects ClickUp ticket-vs-doc SOP drift and surfaces Review->Rework friction in Flow D compaction", () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const inlineDocComments: { docId: string; pageId: string; text: string }[] = [];

      const clickup = new ClickUpAdapter({
        webhookSecret: clickupSecret,
        apiToken: "pk_e2e",
        workspaceId: "ws-drift",
        tenantId: TENANT_A,
        fetch: async (input, init) => {
          const url = String(input);
          const match = /\/docs\/([^/]+)\/pages\/([^/]+)\/comments/.exec(url);
          if (match?.[1] && match?.[2]) {
            const body = JSON.parse(String(init?.body ?? "{}")) as { comment_text: string };
            inlineDocComments.push({
              docId: match[1],
              pageId: match[2],
              text: body.comment_text,
            });
            return new Response(JSON.stringify({ id: "doc-cmt-drift-1" }), { status: 200 });
          }
          return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
        },
      });

      await s.as("zg_api", TENANT_A);
      await s.q(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('usr_founder', 'founder', 'clickup', '9001'),
                ('usr_emp', 'employee', 'clickup', '9002')`,
      );

      const app = buildServer({
        tx: savepointTx(s.client),
        embedder,
        chat: new StubChat(),
        dbRole: "zg_api",
        authenticate: makeAuth({ tokA: { tenant: TENANT_A, actor: "usr_founder" } }),
        sme: { enabled: true, processPassiveInline: true, adapters: { clickup } },
      });

      // 1. Sync a ClickUp Doc policy section
      const docRes = await app.inject({
        method: "POST",
        url: "/api/v1/artifacts/clickup/sync-docs",
        headers: { authorization: "Bearer tokA" },
        payload: {
          doc_id: "doc-refunds",
          page_id: "pg-main",
          doc_name: "Refund Policy",
          list_or_folder: "Finance",
          markdown:
            "# Refund Policy\nEnterprise refunds above $500 are allowed with support manager approval.",
        },
      });
      assert.equal(docRes.statusCode, 200);
      const docNoteId = docRes.json().sections[0].note_id as string;

      // 2. Founder posts a contradicting ClickUp ticket comment (Flow A)
      const commentPayload = JSON.stringify({
        event: "taskCommentPosted",
        task_id: "cu-drift-77",
        task: {
          id: "cu-drift-77",
          name: "Enterprise refund exception",
          folder: { name: "Finance" },
          list: { name: "Refunds" },
          priority: { priority: "urgent" },
        },
        history_items: [
          {
            id: "h-cmt-77",
            user: { id: 9001 },
            comment: {
              id: "cmt-77",
              text_content:
                "Enterprise refunds above $500 are never allowed with support manager approval; founder sign-off is mandatory.",
            },
          },
        ],
      });
      const cmtRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/clickup",
        headers: {
          "content-type": "application/json",
          "x-signature": signClickUp(commentPayload),
        },
        payload: commentPayload,
      });
      assert.equal(cmtRes.statusCode, 200);
      assert.equal(cmtRes.json().status, "processed");
      const ticketNoteId = cmtRes.json().note_id as string;
      assert.ok(ticketNoteId);

      // 3. Employee moves a ticket Review -> Rework -> logged to workflow_friction_events
      const reworkPayload = JSON.stringify({
        event: "taskStatusUpdated",
        task_id: "cu-rework-88",
        task: { id: "cu-rework-88", name: "Checkout refactor", list: { name: "Engineering" } },
        history_items: [
          {
            id: "h-rw-88",
            field: "status",
            before: { status: "In Review" },
            after: { status: "Rework" },
            user: { id: 9002 },
          },
        ],
      });
      const rwRes = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/clickup",
        headers: {
          "content-type": "application/json",
          "x-signature": signClickUp(reworkPayload),
        },
        payload: reworkPayload,
      });
      assert.equal(rwRes.statusCode, 200);
      assert.equal(rwRes.json().reason, "workflow_friction_logged");
      assert.ok(rwRes.json().friction_event_id);

      // 4. Run overnight Beauty Sleep compaction with post_drift_comments=true
      const compRes = await app.inject({
        method: "POST",
        url: "/api/v1/compaction/run",
        headers: { authorization: "Bearer tokA" },
        payload: { force_full: true, post_drift_comments: true },
      });
      assert.equal(compRes.statusCode, 200);
      const run = compRes.json().run;

      // Verify contradicts edge was created between ticket comment & doc section
      await s.as("zg_api", TENANT_A);
      const driftEdge = await s.q(
        `SELECT 1 FROM memory_edges
          WHERE ((source_note_id = $1 AND target_note_id = $2)
              OR (source_note_id = $2 AND target_note_id = $1))
            AND relation_type = 'contradicts'`,
        [ticketNoteId, docNoteId],
      );
      assert.equal(driftEdge.rowCount, 1, "SOP drift must create a contradicts edge");

      // Verify stale_doc_sections + inline proposed-change comment + workflow_friction_bottlenecks
      assert.equal(run.diff_summary.stale_doc_sections.length, 1);
      assert.equal(run.diff_summary.stale_doc_sections[0].doc_note_id, docNoteId);
      assert.equal(run.diff_summary.stale_doc_sections[0].ticket_note_id, ticketNoteId);
      assert.equal(run.diff_summary.stale_doc_sections[0].inline_comment_posted, true);
      assert.equal(inlineDocComments.length, 1);
      assert.equal(inlineDocComments[0]?.docId, "doc-refunds");
      assert.equal(inlineDocComments[0]?.pageId, "pg-main");

      assert.equal(run.diff_summary.workflow_friction_bottlenecks.length, 1);
      assert.equal(
        run.diff_summary.workflow_friction_bottlenecks[0].external_ref_id,
        "cu-rework-88",
      );
      assert.equal(
        run.diff_summary.workflow_friction_bottlenecks[0].friction_type,
        "review_rework_loop",
      );

      await app.close();
    }));
});

describe("SME-6 Control Center end-to-end across all six Section 6 views", { skip }, () => {
  it("operates Memory Radar, Escalation Inbox, Living Wiki, Morning Diff, Deflection KPIs, and Simulator end-to-end with zero schema changes", () =>
    inTx(async (s) => {
      await s.as("zg_api", TENANT_A);
      // Seed founder identity so Escalation Inbox resolution can lock a core rule.
      await s.q(
        `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
         VALUES ('founder-ui', 'founder', 'simulator', 'sim-founder-ui')`,
      );

      const simulator = new SimulatorAdapter();
      const apiApp = buildServer({
        tx: savepointTx(s.client),
        embedder: new StubEmbedder(),
        chat: new StubChat(),
        authenticate: makeAuth({
          tokUI: { tenant: TENANT_A, actor: "founder-ui" },
        }),
        dbRole: "zg_api",
        sme: { enabled: true, processPassiveInline: true, adapters: { simulator } },
      });

      const apiUrl = await apiApp.listen({ host: "127.0.0.1", port: 0 });
      const uiServer = await startControlCenterServer({
        apiBaseUrl: apiUrl,
        host: "127.0.0.1",
        port: 0,
      });

      try {
        // Verify SPA shell is served from the Control Center server at /app.
        const pageRes = await fetch(`${uiServer.url}/app`);
        assert.equal(pageRes.status, 200);
        assert.match(await pageRes.text(), /Zettel-Gres SME Control Center/);

        const client = new SmeApiClient({ baseUrl: uiServer.url, token: "tokUI" });
        const health = await client.healthz();
        assert.equal(health.ok, true);

        // View 6 (Simulator): 1) Capture two passive founder directives for Living Wiki + Radar
        const p1 = await client.ingestEvent({
          event_id: "ui-pass-1",
          platform: "simulator",
          channel_id: "ops",
          platform_user_id: "sim-founder-ui",
          resolved_role: "founder",
          event_type: "passive_message",
          text: "Billing policy: enterprise invoices over $5000 require CFO signoff before release. #billing",
        });
        assert.equal(p1.status, "processed");

        const p2 = await client.ingestEvent({
          event_id: "ui-pass-2",
          platform: "simulator",
          channel_id: "ops",
          platform_user_id: "sim-founder-ui",
          resolved_role: "founder",
          event_type: "passive_message",
          text: "Billing policy: all enterprise invoices over $5000 must receive CFO signoff before release. #billing",
        });
        assert.equal(p2.status, "processed");

        // View 6 (Simulator): 2) Employee direct_query on unknown topic -> triggers Flow C escalation
        const q1 = await client.ingestEvent({
          event_id: "ui-query-1",
          platform: "simulator",
          channel_id: "support",
          platform_user_id: "sim-emp-1",
          resolved_role: "employee",
          event_type: "direct_query",
          text: "What is our warranty replacement policy for damaged hardware shipments?",
        });
        assert.equal(q1.status, "escalated");
        assert.ok(q1.escalation_id);

        // View 2 (Escalation Triage Inbox): list pending & resolve via modal endpoint
        const pending = await client.listEscalations({ status: "pending" });
        assert.equal(pending.escalations.length, 1);
        assert.equal(pending.escalations[0]?.id, q1.escalation_id);

        const resolved = await client.resolveEscalation(q1.escalation_id, {
          action: "approve",
          title: "Damaged Hardware Warranty Replacement",
          content:
            "Damaged hardware shipments are replaced free of charge within 30 days of delivery with photo proof. #warranty",
        });
        assert.equal(resolved.status, "resolved");
        assert.ok(resolved.locked_node_id);

        // View 6 (Simulator): 3) Re-ask the same question -> now answered automatically from Core Memory
        const q2 = await client.ingestEvent({
          event_id: "ui-query-2",
          platform: "simulator",
          channel_id: "support",
          platform_user_id: "sim-emp-2",
          resolved_role: "employee",
          event_type: "direct_query",
          text: "Damaged hardware shipments are replaced free of charge within 30 days of delivery with photo proof.",
        });
        assert.equal(q2.status, "processed");
        assert.ok(
          q2.response_action?.citations?.some((c) => c.node_id === resolved.locked_node_id),
        );

        // View 1 (Memory Radar): fetch graph and compute concentric radar layout
        const graph = await client.getMemoryGraph({ limit: 100 });
        assert.ok(graph.rings.core >= 1);
        assert.ok(
          graph.nodes.some((n) => n.id === resolved.locked_node_id && n.ring_tier === "core"),
        );
        const layout = computeRadarLayout(graph.nodes, graph.edges);
        assert.equal(layout.nodes.length, graph.nodes.length);

        // View 4 (Morning Diff / Operations Feed): run compaction and read latest
        assert.equal(await client.getLatestCompaction(), null);
        const runResp = await client.runCompaction({ force_full: true });
        assert.equal(runResp.status, "completed");
        const latest = await client.getLatestCompaction();
        assert.ok(latest);
        assert.equal(latest.run_id, runResp.job_id);
        assert.ok(latest.diff_summary.wiki_slugs_updated.length >= 1);

        // View 3 (Living Wiki): list compiled SOPs and render markdown safely
        const wikiList = await client.listWikiDocuments();
        assert.ok(wikiList.documents.length >= 1);
        const firstSlug = wikiList.documents[0]?.slug;
        assert.ok(firstSlug);
        const wikiDoc = await client.getWikiDocument(firstSlug);
        assert.equal(wikiDoc.slug, firstSlug);
        assert.ok(wikiDoc.sources.length >= 1);
        const renderedHtml = renderMarkdown(wikiDoc.markdown_body);
        assert.match(renderedHtml, /<h1>/);

        // View 5 (Executive KPI Deflection Dashboard): verify 1 automated + 1 escalated = 0.5
        const metrics = await client.getDeflectionMetrics("7d");
        assert.equal(metrics.total_queries, 2);
        assert.equal(metrics.automated_resolutions, 1);
        assert.equal(metrics.escalations, 1);
        assert.equal(metrics.deflection_rate, 0.5);
      } finally {
        await uiServer.close();
        await apiApp.close();
      }
    }));
});
