// ADR-0006 LFC-5 exit test: context-efficiency telemetry (migration 0032) and
// GET /v1/metrics/context-efficiency, plus the Tier 1 rule rail on index
// recall. Token counts only are stored; read-only mode records nothing; RLS
// keeps each tenant's telemetry to itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();

async function seed(s: Session, content: string, ring = "core"): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const r = await s.one<{ id: string }>(
    "INSERT INTO atomic_notes (content, ring, embedding) VALUES ($1, $2, $3::vector) RETURNING id",
    [content, ring, toVectorLiteral(v as number[])],
  );
  return r.id;
}

function sse(body: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const block of body.split("\n\n")) {
    const ev = block.match(/^event: (.+)$/m)?.[1];
    const data = block.match(/^data: (.+)$/m)?.[1];
    if (ev && data) out.set(ev, JSON.parse(data));
  }
  return out;
}

function api(s: Session, tenant: string, opts: { readOnly?: boolean } = {}) {
  const { token, entry } = newApiKey(tenant, `lfc5-${tenant.slice(0, 4)}`);
  const app = buildServer(
    {
      tx: savepointTx(s.client, { role: "zg_api" }),
      embedder: stub,
      chat: new StubChat(),
      authenticate: bearerAuth(parseApiKeys(entry)),
      ...(opts.readOnly ? { readOnly: true } : {}),
    },
    { logger: false },
  );
  return { app, headers: { authorization: `Bearer ${token}` } };
}

test(
  "LFC-5: telemetry rows + GET /v1/metrics/context-efficiency, Tier 1 rule rail on index only",
  { skip },
  () =>
    inTx(async (s) => {
      // A walkable pair, and a Tier 1 rule that shares only the word "refund"
      // with the query and has no edge to either note.
      const a = await seed(s, "Refund tickets are triaged by the Support L1 queue every morning.");
      const b = await seed(
        s,
        "The Support L1 queue hands enterprise refund tickets to Support L2.",
      );
      // Third strong match, so the three anchor slots are taken before the rule.
      await seed(s, "Support L1 queue triage: refund tickets first, then billing tickets.");
      const rule = await seed(
        s,
        "Rule: never issue a refund above 500 EUR without a recorded manager approval.",
        "exterior",
      );
      await s.as("zg_api", TENANT_A);
      await s.q(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1, $2, 'extends', 0.8)`,
        [a, b],
      );
      await s.as("superuser", TENANT_A, true);
      await s.q(
        `INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, 'rule:refunds', 1)
         ON CONFLICT (tenant_id, name) DO NOTHING`,
        [TENANT_A],
      );
      await s.q(
        `INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
         SELECT $1, $2, id, 'seed' FROM tags WHERE tenant_id = $1 AND name = 'rule:refunds'`,
        [TENANT_A, rule],
      );
      const tier = await s.one<{ effective_tier: number }>(
        "SELECT effective_tier FROM atomic_notes WHERE id = $1",
        [rule],
      );
      assert.equal(tier.effective_tier, 1);

      const A = api(s, TENANT_A);
      const query = "Who triages refund tickets in the Support L1 queue?";

      // Index recall: the rule rides the rail, flagged, right after the anchors.
      const idx = await A.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: A.headers,
        payload: { query, fidelity: "index", max_hops: 1, max_forks: 1 },
      });
      assert.equal(idx.statusCode, 200);
      const ev = sse(idx.body);
      const nodes = (ev.get("index")?.nodes ?? []) as {
        note_id: string;
        depth: number;
        rule_rail?: boolean;
      }[];
      const railed = nodes.find((n) => n.note_id === rule);
      assert.ok(railed, "Tier 1 rule reaches the index via the rail");
      assert.equal(railed.rule_rail, true);
      assert.equal(railed.depth, 0);
      const firstWalked = nodes.findIndex((n) => n.depth > 0);
      if (firstWalked !== -1)
        assert.ok(nodes.indexOf(railed) < firstWalked, "rail sits before walked notes");
      assert.ok(nodes.filter((n) => !n.rule_rail).every((n) => n.note_id !== rule));
      assert.equal(
        (ev.get("traversal_trace") as { rule_rail?: number }).rule_rail,
        1,
        "trace counts the rail",
      );
      const idxDone = ev.get("complete") as {
        estimated_tokens: number;
        tokens_saved_vs_full: number;
      };

      // Full recall: unchanged, no rail.
      const full = await A.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: A.headers,
        payload: { query, max_hops: 1, max_forks: 1 },
      });
      const fullDone = sse(full.body).get("complete") as {
        context_note_ids: string[];
        estimated_tokens: number;
      };
      assert.equal(fullDone.context_note_ids.includes(rule), false, "rail is index-only");

      // Hydrate one note.
      const h = await A.app.inject({
        method: "POST",
        url: "/v1/memories/hydrate",
        headers: A.headers,
        payload: { note_ids: [a] },
      });
      assert.equal(h.statusCode, 200);
      const hyd = h.json() as { estimated_tokens: number };

      // Rows: token counts only, no text columns.
      await s.as("superuser");
      const rows = await s.q<{
        kind: string;
        fidelity: string | null;
        delivered_tokens: number;
        full_tokens: number;
        hydration_hint: string | null;
      }>(
        `SELECT kind, fidelity, delivered_tokens, full_tokens, hydration_hint
           FROM context_efficiency_events WHERE tenant_id = $1 ORDER BY id`,
        [TENANT_A],
      );
      assert.deepEqual(
        rows.rows.map((r) => [r.kind, r.fidelity]),
        [
          ["recall", "index"],
          ["recall", "full"],
          ["hydrate", null],
        ],
      );
      const [ri, rf, rh] = rows.rows;
      assert.equal(ri?.delivered_tokens, idxDone.estimated_tokens);
      assert.equal(ri?.full_tokens, idxDone.estimated_tokens + idxDone.tokens_saved_vs_full);
      assert.ok(ri?.hydration_hint);
      assert.equal(rf?.delivered_tokens, fullDone.estimated_tokens);
      assert.equal(rh?.delivered_tokens, hyd.estimated_tokens);
      const cols = await s.q<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'context_efficiency_events'`,
      );
      assert.equal(
        cols.rows.some((c) => /query|content|text|summary/.test(c.column_name)),
        false,
        "no text is stored",
      );

      // Summary endpoint.
      const m = await A.app.inject({
        method: "GET",
        url: "/v1/metrics/context-efficiency?days=1",
        headers: A.headers,
      });
      assert.equal(m.statusCode, 200, m.body);
      const sum = m.json() as {
        days: number;
        recalls: {
          total: number;
          by_fidelity: { index: number; summary: number; full: number };
          input_tokens: { count: number; p50: number; p95: number; total: number };
        };
        hydrate: { calls: number; input_tokens: { total: number } };
        hydration: { index_recalls: number; hydrate_followup_rate: number };
        rings: { active: { notes: number }; core: { notes: number }; core_token_share: number };
        token_reduction_vs_full: number | null;
      };
      assert.equal(sum.days, 1);
      assert.equal(sum.recalls.total, 2);
      assert.deepEqual(sum.recalls.by_fidelity, { index: 1, summary: 0, full: 1 });
      assert.equal(
        sum.recalls.input_tokens.total,
        idxDone.estimated_tokens + fullDone.estimated_tokens,
      );
      assert.equal(
        sum.recalls.input_tokens.p95,
        Math.max(idxDone.estimated_tokens, fullDone.estimated_tokens),
      );
      assert.equal(sum.hydrate.calls, 1);
      assert.equal(sum.hydrate.input_tokens.total, hyd.estimated_tokens);
      assert.equal(sum.hydration.index_recalls, 1);
      assert.equal(sum.hydration.hydrate_followup_rate, 1);
      assert.equal(sum.rings.active.notes, 4, "tenant notes only, never the constitution");
      assert.equal(sum.rings.core.notes, 3);
      assert.ok(sum.rings.core_token_share > 0 && sum.rings.core_token_share < 1);
      assert.equal(typeof sum.token_reduction_vs_full, "number");

      const bad = await A.app.inject({
        method: "GET",
        url: "/v1/metrics/context-efficiency?days=0",
        headers: A.headers,
      });
      assert.equal(bad.statusCode, 400);
      const unknown = await A.app.inject({
        method: "GET",
        url: "/v1/metrics/context-efficiency?foo=1",
        headers: A.headers,
      });
      assert.equal(unknown.statusCode, 400);
      const anon = await A.app.inject({ method: "GET", url: "/v1/metrics/context-efficiency" });
      assert.equal(anon.statusCode, 401);

      // Tenant B sees none of A's telemetry.
      const B = api(s, TENANT_B);
      const mb = await B.app.inject({
        method: "GET",
        url: "/v1/metrics/context-efficiency",
        headers: B.headers,
      });
      assert.equal(mb.statusCode, 200);
      assert.equal((mb.json() as { recalls: { total: number } }).recalls.total, 0);
      await s.as("zg_api", TENANT_B);
      const leak = await s.one<{ n: string }>(
        "SELECT count(*) AS n FROM context_efficiency_events WHERE tenant_id = $1",
        [TENANT_A],
      );
      assert.equal(Number(leak.n), 0);

      // Read-only mode (the public demo): recall works, nothing is recorded.
      const R = api(s, TENANT_A, { readOnly: true });
      const ro = await R.app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: R.headers,
        payload: { query, fidelity: "index" },
      });
      assert.equal(ro.statusCode, 200);
      await s.as("superuser");
      const after = await s.one<{ n: string }>(
        "SELECT count(*) AS n FROM context_efficiency_events WHERE tenant_id = $1",
        [TENANT_A],
      );
      assert.equal(Number(after.n), 3, "read-only recall writes no telemetry");
    }),
);

test("LFC-5: the rule rail never adds constitution notes or other tenants' rules", { skip }, () =>
  inTx(async (s) => {
    // Tenant B has a matching Tier 1 rule; tenant A asks the same question.
    const [v] = await stub.embed(["Rule: never refund a chargeback in dispute."]);
    await s.as("zg_api", TENANT_B);
    const other = await s.one<{ id: string }>(
      "INSERT INTO atomic_notes (content, embedding) VALUES ($1, $2::vector) RETURNING id",
      ["Rule: never refund a chargeback in dispute.", toVectorLiteral(v as number[])],
    );
    await s.as("superuser", TENANT_B, true);
    await s.q(
      `INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, 'rule:b', 1)
       ON CONFLICT (tenant_id, name) DO NOTHING`,
      [TENANT_B],
    );
    await s.q(
      `INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
       SELECT $1, $2, id, 'seed' FROM tags WHERE tenant_id = $1 AND name = 'rule:b'`,
      [TENANT_B, other.id],
    );
    await seed(s, "Chargeback disputes are tracked by the payments team.");
    const A = api(s, TENANT_A);
    const r = await A.app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers: A.headers,
      payload: { query: "Can we refund a chargeback in dispute?", fidelity: "index" },
    });
    const nodes = (sse(r.body).get("index")?.nodes ?? []) as {
      note_id: string;
      rule_rail?: boolean;
    }[];
    assert.equal(
      nodes.some((n) => n.note_id === other.id),
      false,
    );
    await s.as("superuser");
    const sys = await s.q<{ id: string }>(
      "SELECT id FROM atomic_notes WHERE tenant_id = '00000000-0000-0000-0000-000000000000'",
    );
    const sysIds = new Set(sys.rows.map((x) => x.id));
    assert.equal(
      nodes.some((n) => n.rule_rail && sysIds.has(n.note_id)),
      false,
      "constitution notes never ride the rail",
    );
  }),
);
