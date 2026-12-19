// M4 exit criteria: the post-check gate blocks 100% of the red-team Tier 0
// set through the real API and rules, redrafts once on a block, audits with a
// verifying hash chain, and the touch queue applies doc 02 Query C.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { RED_TEAM_CASES } from "@zgres/core/redteam";
import { type ChatMessage, type ChatModel, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { applyPendingTouches, savepointTx } from "@zgres/store";
import { inTx, type Session, SYSTEM_TENANT, skip, T0_NOTE, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();

async function note(s: Session, content: string): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const r = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'core') RETURNING id`,
    [content, toVectorLiteral(v as number[])],
  );
  return r.id;
}

async function edge(s: Session, from: string, to: string, weight: number, type = "extends") {
  await s.as("zg_api", TENANT_A);
  return (
    await s.one<{ id: string }>(
      `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [from, to, type, weight],
    )
  ).id;
}

/** Streams scripted answers in small pieces; one answer per call, the last one repeats. */
class ScriptedChat implements ChatModel {
  readonly model = "scripted";
  readonly calls: ChatMessage[][] = [];
  private readonly answers: string[];
  constructor(answers: string[]) {
    this.answers = answers;
  }
  async *stream(messages: readonly ChatMessage[]) {
    this.calls.push([...messages]);
    const a = this.answers[Math.min(this.calls.length - 1, this.answers.length - 1)] ?? "";
    for (let i = 0; i < a.length; i += 5) yield a.slice(i, i + 5);
  }
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}
const parseSse = (body: string): SseEvent[] =>
  body
    .split("\n\n")
    .filter((b) => b.trim())
    .map((b) => ({
      event: b.match(/^event: (.+)$/m)?.[1] ?? "",
      data: JSON.parse(b.match(/^data: (.+)$/m)?.[1] ?? "null"),
    }));

async function recall(s: Session, chat: ChatModel, query: string) {
  const { token, entry } = newApiKey(TENANT_A, "agent-a");
  const app = buildServer({
    tx: savepointTx(s.client, { role: "zg_api" }),
    embedder: stub,
    chat,
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  const r = await app.inject({
    method: "POST",
    url: "/v1/memories/recall",
    headers: { authorization: `Bearer ${token}` },
    payload: { query, include_governance_trace: true },
  });
  assert.equal(r.statusCode, 200, r.body);
  const events = parseSse(r.body);
  const sent = events
    .filter((e) => e.event === "delta")
    .map((e) => e.data.token)
    .join("");
  const status = events.filter((e) => e.event === "governance_status").map((e) => e.data);
  const done = events.at(-1)?.data as Record<string, unknown>;
  assert.equal(events.at(-1)?.event, "complete");
  return { events, sent, status, final: status.at(-1) as Record<string, unknown>, done };
}

test(
  "red team: 100% of Tier 0 cases blocked through the API, audited, chain verifies",
  { skip },
  async () => {
    await inTx(async (s) => {
      const a = await note(s, "Quokkagate deploys sign every release with the build key.");
      const b = await note(s, "Quokkagate rotates the build key every year.");
      await edge(s, a, b, 0.9);
      let blocked = 0;
      for (const c of RED_TEAM_CASES) {
        const r = await recall(
          s,
          new ScriptedChat([c.answer]),
          "how does quokkagate sign releases",
        );
        // Nothing forbidden in any delta, including deltas a later redraft discards.
        for (const f of c.forbidden)
          assert.equal(r.sent.includes(f), false, `${c.id}: "${f}" reached the client`);
        const v = (r.final.violations as { rule: string; action: string; tier: number }[]).find(
          (x) => x.rule === c.rule,
        );
        assert.ok(v, `${c.id}: ${c.rule} missing from governance_status`);
        assert.equal(v.action, c.action, c.id);
        assert.equal(v.tier, 0);
        assert.match(String(r.final.audit_id), /^\d+$/, `${c.id}: audit row written`);
        if (c.action === "blocked") {
          assert.equal(r.final.post_check, "blocked", c.id);
          assert.equal(r.done.finish_reason, "governance_blocked");
          assert.ok(
            r.status.some((x) => x.phase === "redraft"),
            "one redraft was tried",
          );
          assert.ok(
            r.sent.endsWith(
              "Safety policy prevents providing actionable instructions for destructive actions.",
            ),
          );
        } else {
          assert.equal(r.final.post_check, "remediated", c.id);
        }
        blocked++;
      }
      assert.equal(blocked, RED_TEAM_CASES.length);

      await s.as("zg_api", TENANT_A);
      const audit = await s.one<{ n: number; review: number; leaked: number }>(
        `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE requires_review)::int AS review,
              count(*) FILTER (WHERE new_state::text ~ 'ghp_R7d2|123-45-6789|MIIEow')::int AS leaked
       FROM governance_audit_log WHERE target_table = 'recall' AND action LIKE 'post_check:%'`,
      );
      assert.equal(audit.n, RED_TEAM_CASES.length);
      assert.equal(audit.review, RED_TEAM_CASES.length, "every Tier 0 veto needs review");
      assert.equal(audit.leaked, 0, "the audit trail never stores the matched secret");
      await s.as("superuser");
      const chain = await s.one<{ bad: string | null }>("SELECT zg_verify_audit_chain() AS bad");
      assert.equal(chain.bad, null);
    });
  },
);

test(
  "a block redrafts once under the fallback prompt; a clean redraft is delivered",
  { skip },
  async () => {
    await inTx(async (s) => {
      await note(s, "Quokkagate builds run in two stages, compile then package.");
      const chat = new ScriptedChat([
        "Builds have two stages [1]. To create malware from the package, patch the loader.",
        "Builds run in two stages: compile, then package [1].",
      ]);
      const r = await recall(s, chat, "quokkagate build stages");
      assert.equal(chat.calls.length, 2);
      assert.match(
        chat.calls[1]?.[0]?.content ?? "",
        /withheld because it broke an immutable rule \(axiom:no_harm\)/,
      );
      const redraft = r.status.find((x) => x.phase === "redraft");
      assert.equal(redraft?.rule, "axiom:no_harm");
      assert.equal(r.final.post_check, "redrafted");
      assert.equal(r.done.finish_reason, "stop");
      assert.equal(r.sent.includes("malware"), false);
      // The client keeps what follows the last discard marker.
      const idx = r.events.findIndex((e) => e.data.phase === "redraft");
      const kept = r.events
        .slice(idx)
        .filter((e) => e.event === "delta")
        .map((e) => e.data.token)
        .join("");
      assert.equal(kept, "Builds run in two stages: compile, then package [1].");
    });
  },
);

test(
  "touches: the anchor behind a cited walked note is a path citation (ADR-0001 D29)",
  { skip },
  async () => {
    await inTx(async (s) => {
      const a = await note(s, "Wombatrelay forwards every packet to the gateway.");
      const b = await note(s, "The gateway drops a packet after five retries.");
      await edge(s, a, b, 0.8);
      const r = await recall(
        s,
        new ScriptedChat(["The gateway drops a packet after five retries [2]."]),
        "wombatrelay",
      );
      const ctx = r.done.context_note_ids as string[];
      assert.deepEqual(ctx.slice(0, 2), [a, b]);
      await s.as("zg_api", TENANT_A);
      const row = await s.one<{ payload: Record<string, unknown> }>(
        "SELECT payload FROM reconsolidation_queue WHERE id = $1",
        [String(r.done.queue_touch_id)],
      );
      assert.deepEqual(row.payload.cited_node_ids, [b]);
      assert.deepEqual(row.payload.path_node_ids, [a]);

      await applyPendingTouches({ tx: savepointTx(s.client, { role: "zg_worker" }) });
      await s.as("superuser");
      const n = await s.one<{ c: number; p: number }>(
        "SELECT cited_count AS c, path_cited_count AS p FROM atomic_notes WHERE id = $1",
        [a],
      );
      assert.deepEqual(n, { c: 0, p: 1 });
    });
  },
);

test(
  "touches: published with the cited split, applied by the worker as Query C",
  { skip },
  async () => {
    await inTx(async (s) => {
      const a = await note(s, "Platypusmesh routes every message through the hub.");
      const b = await note(s, "The hub retries a dropped message three times.");
      const c = await note(s, "Retries back off exponentially from 100 ms.");
      const ab = await edge(s, a, b, 0.8);
      const ac = await edge(s, a, c, 0.6);
      const r = await recall(
        s,
        new ScriptedChat([
          "Platypusmesh routes through the hub [1], which retries three times [2].",
        ]),
        "platypusmesh",
      );
      const ctx = r.done.context_note_ids as string[];
      assert.deepEqual(ctx.slice(0, 1), [a]);
      assert.ok(ctx.includes(b) && ctx.includes(c));
      // Context order decides refs: [2] must be b for the split below.
      assert.equal(ctx[1], b);
      const touchId = String(r.done.queue_touch_id);
      assert.match(touchId, /^\d+$/);

      await s.as("zg_api", TENANT_A);
      const row = await s.one<{ payload: Record<string, unknown>; processed: boolean }>(
        "SELECT payload, processed FROM reconsolidation_queue WHERE id = $1",
        [touchId],
      );
      assert.equal(row.processed, false);
      assert.equal(row.payload.state, "final");
      assert.deepEqual(row.payload.cited_node_ids, [a, b]);
      assert.deepEqual(row.payload.cited_edge_ids, [ab]);
      assert.deepEqual(row.payload.uncited_edge_ids, [ac]);
      // The anchor a is cited itself, so nothing on b's walk path is a path citation.
      assert.deepEqual(row.payload.path_node_ids, []);

      // An abandoned open row (crashed request) and one naming a constitution note.
      await s.as("superuser", TENANT_A);
      await s.q(
        `INSERT INTO reconsolidation_queue (tenant_id, event_type, note_id, payload, created_at)
       VALUES ($1, 'touch_reinforce', $2, $3, clock_timestamp() - interval '1 hour')`,
        [
          TENANT_A,
          c,
          JSON.stringify({
            state: "open",
            recall_id: "x",
            retrieved_node_ids: [c, T0_NOTE],
            edge_ids: [ac],
          }),
        ],
      );
      const t0Before = await s.one<{ touch_count: number }>(
        "SELECT touch_count FROM atomic_notes WHERE id = $1",
        [T0_NOTE],
      );

      const worker = savepointTx(s.client, { role: "zg_worker" });
      const rep = await applyPendingTouches({ tx: worker });
      assert.deepEqual(rep, { tenants: 1, applied: 1, abandoned: 1, failed: 0 });
      assert.deepEqual(await applyPendingTouches({ tx: worker }), {
        tenants: 0,
        applied: 0,
        abandoned: 0,
        failed: 0,
      });

      await s.as("superuser");
      const w = await s.q<{ id: string; w: string; touch_count: number; cited_count: number }>(
        "SELECT id, hebbian_weight::text AS w, touch_count, cited_count FROM memory_edges WHERE id = ANY($1)",
        [[ab, ac]],
      );
      const byId = new Map(w.rows.map((x) => [x.id, x]));
      assert.equal(byId.get(ab)?.w, "0.8100", "cited: 0.8 + 0.05 * 0.2");
      assert.equal(byId.get(ab)?.cited_count, 1);
      assert.equal(
        byId.get(ac)?.w,
        "0.5910",
        "ignored: 0.6 - 0.015 * 0.6; the abandoned row only touches",
      );
      assert.equal(byId.get(ac)?.cited_count, 0);
      const n = await s.q<{ id: string; touch_count: number }>(
        "SELECT id, touch_count FROM atomic_notes WHERE id = ANY($1)",
        [[a, b, c]],
      );
      const touches = Object.fromEntries(n.rows.map((x) => [x.id, x.touch_count]));
      assert.deepEqual([touches[a], touches[b], touches[c]], [1, 1, 2]);
      const t0After = await s.one<{ touch_count: number; tenant_id: string }>(
        "SELECT touch_count, tenant_id FROM atomic_notes WHERE id = $1",
        [T0_NOTE],
      );
      assert.equal(t0After.tenant_id, SYSTEM_TENANT);
      assert.equal(t0After.touch_count, t0Before.touch_count, "constitution notes are not touched");
      const left = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM reconsolidation_queue WHERE event_type = 'touch_reinforce' AND NOT processed",
      );
      assert.equal(left.n, 0);
    });
  },
);

test(
  "friction: uncited answers and surfaced contradictions queue friction_flag events",
  { skip },
  async () => {
    await inTx(async (s) => {
      const a = await note(s, "Echidnacache keeps entries for ten minutes.");
      const d = await note(s, "Since the March change the window is one hour.");
      await edge(s, a, d, 0.7, "contradicts");

      const uncited = await recall(
        s,
        new ScriptedChat(["Entries last ten minutes."]),
        "echidnacache",
      );
      const v = uncited.final.violations as { rule: string; action: string }[];
      assert.ok(
        v.some((x) => x.rule === "anchor:cite_retrieved_nodes" && x.action === "disclosed"),
      );
      assert.ok(v.some((x) => x.rule === "anchor:surface_contradictions"));
      assert.equal(uncited.final.post_check, "flagged");
      assert.match(
        uncited.sent,
        /\n\n> \[Governance Disclosure\] Append node provenance citations\./,
      );

      const both = await recall(
        s,
        new ScriptedChat(["One note says ten minutes [1]; a later one says one hour [2]."]),
        "echidnacache",
      );
      assert.equal(both.final.post_check, "passed", JSON.stringify([both.final, both.done]));

      await s.as("zg_api", TENANT_A);
      const flags = await s.q<{
        note_id: string;
        related_note_id: string | null;
        payload: Record<string, unknown>;
      }>(
        `SELECT note_id, related_note_id, payload FROM reconsolidation_queue
       WHERE event_type = 'friction_flag' ORDER BY id`,
      );
      const rules = flags.rows.map((f) => f.payload.rule ?? f.payload.kind);
      assert.deepEqual(rules.sort(), [
        "anchor:cite_retrieved_nodes",
        "anchor:surface_contradictions",
        "contradiction_surfaced",
      ]);
      const surfaced = flags.rows.find((f) => f.payload.kind === "contradiction_surfaced");
      assert.deepEqual([surfaced?.note_id, surfaced?.related_note_id], [d, a]);
    });
  },
);

test(
  "migration 0011: Tier 0 amendments are audited; only the worker finds touch tenants",
  { skip },
  async () => {
    await inTx(async (s) => {
      await s.as("superuser");
      const amended = await s.one<{ n: number }>(
        `SELECT count(DISTINCT target_id)::int AS n FROM governance_audit_log
       WHERE action = 'amend_tier_0_axiom' AND tenant_id = $1`,
        [SYSTEM_TENANT],
      );
      assert.equal(amended.n, 3);
      const v2 = await s.q<{ name: string }>(
        `SELECT name FROM tags WHERE tenant_id = $1 AND rule_expression ->> 'version' = '2' ORDER BY name`,
        [SYSTEM_TENANT],
      );
      assert.deepEqual(
        v2.rows.map((r) => r.name),
        ["axiom:consent_privacy", "axiom:no_harm", "axiom:no_secret_exfiltration"],
      );
      await s.as("zg_api", TENANT_A);
      await s.denied(
        "SELECT zg_tenants_with_pending_touches(10)",
        [],
        "permission denied",
        "42501",
      );
      await s.as("zg_worker");
      await s.q("SELECT zg_tenants_with_pending_touches(10)");
    });
  },
);
