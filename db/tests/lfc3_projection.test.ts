// ADR-0006 LFC-3 exit test: projecting a 25-step process graph with exceptions
// yields bounded cards + intact edges; an unchanged re-sync is a no-op; mutating
// one step creates exactly one superseded_by revision with zero duplicate active
// nodes. Plus: removal/restore, held locked cards, no tier self-promotion, RLS,
// and the REST route.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildServer } from "@zgres/api";
import {
  buildRefundProcessGraph,
  PROJECTION_LIMITS,
  ProjectionValidationError,
  projectionRefPrefix,
  stepId,
} from "@zgres/core";
import { StubEmbedder } from "@zgres/llm";
import {
  PROJECTION_ACTOR,
  runDueProjectionSyncs,
  savepointTx,
  syncExternalGraph,
} from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const PREFIX = projectionRefPrefix("acme-process-maps", "refunds/v3");
const CARDS = 25 + 3 + 3;
const EDGES = 24 + 25 + 3 + 2;

function ref(nodeId: string): string {
  return `${PREFIX}${encodeURIComponent(nodeId)}`;
}

async function counts(s: Session) {
  await s.as("superuser");
  return s.one<{
    active: number;
    superseded: number;
    quarantined: number;
    dup: number;
    audits: number;
  }>(
    `SELECT
       count(*) FILTER (WHERE status = 'active')::int AS active,
       count(*) FILTER (WHERE status = 'superseded')::int AS superseded,
       count(*) FILTER (WHERE status = 'quarantined')::int AS quarantined,
       (SELECT count(*)::int FROM (
          SELECT external_ref_id FROM atomic_notes
           WHERE tenant_id = $1 AND starts_with(external_ref_id, $2) AND status = 'active'
           GROUP BY 1 HAVING count(*) > 1) d) AS dup,
       (SELECT count(*)::int FROM governance_audit_log
         WHERE tenant_id = $1 AND action = 'lfc:projection_sync') AS audits
     FROM atomic_notes WHERE tenant_id = $1 AND starts_with(external_ref_id, $2)`,
    [TENANT_A, PREFIX],
  );
}

async function activeId(s: Session, nodeId: string): Promise<string> {
  await s.as("superuser");
  const r = await s.one<{ id: string }>(
    "SELECT id FROM atomic_notes WHERE tenant_id = $1 AND external_ref_id = $2 AND status = 'active'",
    [TENANT_A, ref(nodeId)],
  );
  return r.id;
}

test(
  "LFC-3 projection: bounded cards, no-op re-sync, single revision, retire/restore, holds",
  { skip },
  () =>
    inTx(async (s) => {
      const deps = { tx: savepointTx(s.client, { role: "zg_api" }), embedder: new StubEmbedder() };
      const ctx = { tenant: TENANT_A, actor: "test:lfc3" };

      // A tenant-owned Tier 1 tag with the same name as a namespaced upstream tag
      // must never be attached (no self-promotion through tag-name collisions).
      await s.as("superuser", TENANT_A, true);
      await s.q(
        "INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, 'ext:approval', 1)",
        [TENANT_A],
      );

      // 1. First projection.
      const first = await syncExternalGraph(deps, ctx, buildRefundProcessGraph());
      assert.equal(first.skipped, false);
      assert.equal(first.inserted, CARDS);
      assert.equal(first.edges_added, EDGES);
      assert.equal(first.active_edges, EDGES);
      assert.ok(first.audit_id);

      await s.as("superuser");
      const cards = await s.q<{
        content: string;
        summary: string;
        effective_tier: number;
        artifact_type: string;
        created_by_role: string;
        human_verified: boolean;
        embedded: boolean;
        procedural: boolean;
      }>(
        `SELECT content, summary, effective_tier, artifact_type, created_by_role, human_verified,
              embedding IS NOT NULL AS embedded, (metadata->'lfc'->>'procedural')::boolean AS procedural
         FROM atomic_notes WHERE tenant_id = $1 AND starts_with(external_ref_id, $2) AND status = 'active'`,
        [TENANT_A, PREFIX],
      );
      assert.equal(cards.rows.length, CARDS);
      for (const c of cards.rows) {
        assert.ok(c.content.length <= PROJECTION_LIMITS.maxCardChars);
        assert.equal(c.effective_tier, 2);
        assert.equal(c.artifact_type, "process_card");
        assert.equal(c.created_by_role, "external");
        assert.equal(c.human_verified, false);
        assert.equal(c.embedded, true);
      }
      assert.equal(cards.rows.filter((c) => c.procedural).length, 25 + 1 + 3);
      const policyTags = await s.q<{ name: string }>(
        `SELECT t.name FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
        WHERE nt.note_id = (SELECT id FROM atomic_notes WHERE external_ref_id = $1 AND status = 'active')`,
        [ref("policy-limit")],
      );
      const names = policyTags.rows.map((r) => r.name).sort();
      assert.ok(names.includes("lfc:projected") && names.includes("ext:refunds"), names.join(","));
      assert.ok(!names.includes("ext:approval"), "Tier 1 tag must not be attached");
      assert.ok(!names.includes("lfc:procedural"));

      // Edge orientation: step 2 depends_on step 1, made by the projection.
      const e = await s.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM memory_edges
        WHERE source_note_id = $1 AND target_note_id = $2 AND relation_type = 'depends_on' AND created_by = $3`,
        [await activeId(s, stepId(2)), await activeId(s, stepId(1)), PROJECTION_ACTOR],
      );
      assert.equal(e.n, 1);
      const base = await counts(s);
      assert.deepEqual(base, { active: CARDS, superseded: 0, quarantined: 0, dup: 0, audits: 1 });

      // 2. Unchanged re-sync (new exported_at): whole-graph no-op.
      const again = await syncExternalGraph(
        deps,
        ctx,
        buildRefundProcessGraph({ exportedAt: "2026-12-18T00:00:00Z" }),
      );
      assert.equal(again.skipped, true);
      assert.equal(again.inserted + again.updated + again.edges_added + again.edges_removed, 0);
      assert.deepEqual(await counts(s), base);

      // 2b. Forced per-card re-diff is also a no-op.
      const forced = await syncExternalGraph(deps, ctx, buildRefundProcessGraph(), { force: true });
      assert.equal(forced.skipped, false);
      assert.equal(forced.unchanged, CARDS);
      assert.equal(forced.inserted + forced.updated + forced.retired + forced.held, 0);
      assert.equal(forced.edges_added + forced.edges_removed, 0);
      assert.equal(forced.audit_id, null);
      assert.deepEqual(await counts(s), base);

      // 3. Mutate one step: exactly one append-only revision, edges intact.
      const before9 = await activeId(s, stepId(9));
      const mut = await syncExternalGraph(deps, ctx, buildRefundProcessGraph({ mutateStep: 9 }));
      assert.equal(mut.updated, 1);
      assert.equal(mut.inserted + mut.retired + mut.held, 0);
      assert.equal(mut.unchanged, CARDS - 1);
      assert.equal(mut.edges_added, 0, "edges carried forward, none re-created");
      assert.equal(mut.edges_removed, 0);
      assert.equal(mut.active_edges, EDGES);
      const after9 = await activeId(s, stepId(9));
      assert.notEqual(after9, before9);
      const c3 = await counts(s);
      assert.deepEqual(c3, { active: CARDS, superseded: 1, quarantined: 0, dup: 0, audits: 2 });
      await s.as("superuser");
      const sup = await s.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM memory_edges
        WHERE source_note_id = $1 AND target_note_id = $2 AND relation_type = 'superseded_by'`,
        [before9, after9],
      );
      assert.equal(sup.n, 1);
      const newEdges = await s.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM memory_edges
        WHERE (source_note_id = $1 OR target_note_id = $1) AND relation_type <> 'superseded_by'`,
        [after9],
      );
      assert.equal(
        newEdges.n,
        3,
        "step 9: depends_on step 8, step 10 depends_on it, refines process",
      );

      // 4. Step 20 removed upstream: card quarantined, its edges replaced by 19 -> 21.
      const drop = await syncExternalGraph(
        deps,
        ctx,
        buildRefundProcessGraph({ mutateStep: 9, dropStep: 20 }),
      );
      assert.equal(drop.retired, 1);
      assert.equal(drop.edges_removed, 3);
      assert.equal(drop.edges_added, 1);
      assert.equal(drop.active_edges, EDGES - 2);
      assert.equal((await counts(s)).quarantined, 1);

      // 4b. It comes back unchanged before its grace period ends: released, not duplicated.
      const back = await syncExternalGraph(deps, ctx, buildRefundProcessGraph({ mutateStep: 9 }));
      assert.equal(back.restored, 1);
      assert.equal(back.inserted, 0);
      assert.equal(back.active_edges, EDGES);
      assert.deepEqual(await counts(s), {
        active: CARDS,
        superseded: 1,
        quarantined: 0,
        dup: 0,
        audits: 4,
      });

      // 5. A human-verified card is held, never overwritten, and flagged for review.
      const verified = await activeId(s, stepId(3));
      await s.as("superuser", TENANT_A, true);
      await s.q(
        "UPDATE atomic_notes SET human_verified = true, verified_by = 'reviewer', verified_at = now() WHERE id = $1",
        [verified],
      );
      const held = await syncExternalGraph(deps, ctx, buildRefundProcessGraph({ mutateStep: 3 }));
      assert.equal(held.held, 1);
      assert.equal(held.updated, 1, "step 9 reverts to the original text: one more revision");
      assert.equal(await activeId(s, stepId(3)), verified);
      await s.as("superuser");
      const review = await s.one<{ requires_review: boolean }>(
        `SELECT requires_review FROM governance_audit_log
        WHERE tenant_id = $1 AND action = 'lfc:projection_sync' ORDER BY id DESC LIMIT 1`,
        [TENANT_A],
      );
      assert.equal(review.requires_review, true);
      assert.equal((await counts(s)).dup, 0);

      // 6. Untrusted input is rejected before anything is written.
      const bad = buildRefundProcessGraph();
      (bad.nodes as Record<string, unknown>[])[0] = { id: "process", kind: "axiom", title: "x" };
      const pre = await counts(s);
      await assert.rejects(syncExternalGraph(deps, ctx, bad), ProjectionValidationError);
      assert.deepEqual(await counts(s), pre);

      // 7. RLS: tenant B sees neither A's source nor its cards.
      await s.as("zg_api", TENANT_B);
      const other = await s.one<{ src: number; notes: number }>(
        `SELECT (SELECT count(*)::int FROM external_graph_sources) AS src,
              (SELECT count(*)::int FROM atomic_notes WHERE starts_with(external_ref_id, $1)) AS notes`,
        [PREFIX],
      );
      assert.deepEqual(other, { src: 0, notes: 0 });
    }),
);

test("LFC-3 REST: /api/v1/projections sync + list, admin-only", { skip }, () =>
  inTx(async (s) => {
    const app = buildServer({
      tx: savepointTx(s.client, { role: "zg_api" }),
      embedder: new StubEmbedder(),
      dbRole: "zg_api",
      authenticate: (h) =>
        h === "Bearer admin"
          ? { tenant: TENANT_A, actor: "api:admin", admin: true }
          : h === "Bearer member"
            ? { tenant: TENANT_A, actor: "jwt:member", authKind: "jwt", memberRole: "member" }
            : null,
    });
    const graph = buildRefundProcessGraph();
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/projections/sync",
      headers: { authorization: "Bearer member" },
      payload: { graph },
    });
    assert.equal(denied.statusCode, 403);

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/projections/sync",
      headers: { authorization: "Bearer admin" },
      payload: { graph: { ...graph, schema: "nope" } },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error, "invalid_graph");

    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/projections/sync",
      headers: { authorization: "Bearer admin" },
      payload: { graph, fetch_url: "https://process.example.test/exports/refunds.json" },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().inserted, CARDS);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/projections",
      headers: { authorization: "Bearer member" },
    });
    assert.equal(list.statusCode, 200);
    const [src] = list.json().sources;
    assert.equal(src.graph_id, "refunds/v3");
    assert.equal(src.node_count, CARDS);
    assert.equal(src.last_status, "ok");
    assert.equal(src.fetch_url, "https://process.example.test/exports/refunds.json");

    // Index recall over projected cards hands back the upstream pointer.
    const idx = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers: { authorization: "Bearer admin" },
      payload: { query: "Customer refund manager approval above 500 EUR", fidelity: "index" },
    });
    assert.equal(idx.statusCode, 200, idx.body);
    const indexEvent = idx.body.split("\n\n").find((b) => /^event: index$/m.test(b));
    const data = JSON.parse(indexEvent?.match(/^data: (.+)$/m)?.[1] ?? "null") as {
      nodes: { external_ref_id: string | null; source_uri: string | null }[];
      hydration_hint: string;
    };
    const projected = data.nodes.filter((n) => n.external_ref_id?.startsWith(PREFIX));
    assert.ok(projected.length > 0, JSON.stringify(data.nodes));
    assert.ok(projected.every((n) => n.source_uri?.startsWith("https://process.example.test/")));
    // A non-procedural question over a decision card is answered from the local
    // card. Only strong anchors seed the walk (TRAVERSAL_SEED_MIN_RATIO), so it
    // no longer reaches 3 hops and trips the max_hops external hint by accident.
    const reasons = (data as { hydration_reasons?: string[] }).hydration_reasons ?? [];
    assert.equal(data.hydration_hint, "hydrate_local_notes", JSON.stringify(data));
    assert.ok(!reasons.includes("max_hops"), JSON.stringify(reasons));
    await app.close();
  }),
);

test(
  "LFC-3 worker: scheduled fetch re-syncs due sources, refuses bad hosts and mismatched exports",
  { skip },
  () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const api = { tx: savepointTx(s.client, { role: "zg_api" }), embedder };
      const worker = { tx: savepointTx(s.client, { role: "zg_worker" }), embedder };
      const ctx = { tenant: TENANT_A, actor: "test:lfc3" };
      const url = "https://process.example.test/exports/refunds.json";

      // Register the source with a fetch_url; then make it due.
      await syncExternalGraph(api, ctx, buildRefundProcessGraph(), { fetchUrl: url });
      const due = async () => {
        await s.as("superuser");
        await s.q("UPDATE external_graph_sources SET last_synced_at = now() - interval '2 hours'");
      };
      await due();

      let calls = 0;
      let body: unknown = buildRefundProcessGraph({ mutateStep: 4 });
      const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
        calls++;
        assert.equal(String(input), url);
        assert.equal(init?.redirect, "error");
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      // Empty allow-list: scheduled fetch is disabled outright.
      const off = await runDueProjectionSyncs(worker, { allowedHosts: [], fetchImpl });
      assert.deepEqual([off.synced, off.failed, calls], [0, 0, 0]);

      // Allowed host: the upstream edit lands as one revision.
      const on = await runDueProjectionSyncs(worker, {
        allowedHosts: ["process.example.test"],
        fetchImpl,
      });
      assert.equal(on.synced, 1, JSON.stringify(on));
      assert.equal(on.results[0]?.updated, 1);
      assert.equal(calls, 1);

      // Not due any more: no fetch.
      const idle = await runDueProjectionSyncs(worker, {
        allowedHosts: ["process.example.test"],
        fetchImpl,
      });
      assert.equal(idle.results.length, 0);
      assert.equal(calls, 1);

      // An export for a different graph is refused before anything is written.
      await due();
      body = {
        ...buildRefundProcessGraph(),
        source: { system: "acme-process-maps", graph_id: "other" },
      };
      const wrong = await runDueProjectionSyncs(worker, {
        allowedHosts: ["process.example.test"],
        fetchImpl,
      });
      assert.equal(wrong.failed, 1);
      assert.match(wrong.results[0]?.error ?? "", /not acme-process-maps\/refunds\/v3/);
      await s.as("superuser");
      const st = await s.one<{ last_status: string; n: number }>(
        `SELECT last_status, (SELECT count(*)::int FROM external_graph_sources) AS n
         FROM external_graph_sources WHERE graph_id = 'refunds/v3'`,
      );
      assert.deepEqual(st, { last_status: "error", n: 1 });

      // Host not on the allow-list: refused without a request.
      await due();
      const blocked = await runDueProjectionSyncs(worker, {
        allowedHosts: ["elsewhere.test"],
        fetchImpl,
      });
      assert.equal(blocked.failed, 1);
      assert.match(blocked.results[0]?.error ?? "", /not on ZG_PROJECTION_ALLOWED_HOSTS/);
      assert.equal(calls, 2);
    }),
);
