// ADR-0001 D31 (migration 0041): the anchor-side similarity gate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, configSet } from "@zgres/cli";
import { StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { recall, savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();

async function note(s: Session, content: string): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const { id } = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'connective') RETURNING id`,
    [content, toVectorLiteral(v as number[])],
  );
  return id;
}

async function edge(s: Session, from: string, to: string, weight: number) {
  await s.as("zg_api", TENANT_A);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, 'extends', $3)`,
    [from, to, weight],
  );
}

const run = (s: Session, query: string, maxHops = 1) =>
  recall(
    { tx: savepointTx(s.client, { role: "zg_api" }), embedder: stub },
    { tenant: TENANT_A, actor: "agent-a" },
    { query, anchors: 3, maxHops, maxForks: 3 },
  );

test(
  "D31: an unlinked weak anchor is dropped, a linked one (either direction) is kept, 0 restores it",
  { skip },
  () =>
    inTx(async (s) => {
      // Stub cosines to the query: strong 0.92, twin 0.87, weak 0.50 (floor
      // 0.9 x 0.92 = 0.83). All three are found by both retrievers.
      const strong = await note(
        s,
        "Zircongate ledger sync replicates warehouse alpha stock counts.",
      );
      const twin = await note(
        s,
        "Zircongate ledger sync replicates warehouse alpha stock counts nightly.",
      );
      const weak = await note(
        s,
        "Warehouse alpha stock counts drift during harbour audits and picnic season.",
      );
      const query = "zircongate ledger sync warehouse alpha stock counts";

      const gated = await run(s, query);
      const anchorIds = gated.anchors.map((a) => a.id);
      assert.deepEqual(new Set(anchorIds), new Set([strong, twin]));
      assert.equal(gated.trace.anchors_gated, 1);
      assert.ok(!gated.notes.some((n) => n.id === weak), "a weak anchor leaves the context");

      // Override to 0: exactly the 0040 recall, the weak note is an anchor again.
      const admin: AdminCtx = { tx: savepointTx(s.client), actor: "owner-ana", role: "zg_admin" };
      await configSet(admin, TENANT_A, "recall_anchor_min_sim_ratio", 0, "dense graph off");
      const open = await run(s, query);
      assert.ok(open.notes.some((n) => n.id === weak && n.depth === 0));
      assert.equal(open.trace.anchors_gated, undefined);

      // Back on, with an edge from the weak note to the strong anchor (the
      // direction ingest writes when the weak note is the newer one): the
      // walk could never reach it, so it stays an anchor.
      await configSet(admin, TENANT_A, "recall_anchor_min_sim_ratio", 0.9, "back on");
      await edge(s, weak, strong, 0.9);
      const linked = await run(s, query);
      assert.ok(linked.notes.some((n) => n.id === weak && n.depth === 0));
      assert.equal(linked.trace.anchors_gated, undefined);
    }),
);

test(
  "D31: a weak anchor that contradicts a kept one, or a Tier 1 anchor, is never dropped",
  { skip },
  () =>
    inTx(async (s) => {
      await note(s, "Zircongate ledger sync replicates warehouse alpha stock counts.");
      const twin = await note(
        s,
        "Zircongate ledger sync replicates warehouse alpha stock counts nightly.",
      );
      const weak = await note(
        s,
        "Warehouse alpha stock counts drift during harbour audits and picnic season.",
      );
      const query = "zircongate ledger sync warehouse alpha stock counts";
      assert.equal((await run(s, query)).trace.anchors_gated, 1);

      // weak -> twin contradicts: the walk never crosses it from twin, so the
      // weak anchor must stay for the conflict to be seen (any linking edge
      // keeps it; contradicts is the one where losing it would be unsafe).
      await s.as("superuser", TENANT_A, true);
      const { id: edgeId } = await s.one<{ id: string }>(
        `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
         VALUES ($1, $2, $3, 'contradicts', 0.8, 'test:d31') RETURNING id`,
        [TENANT_A, weak, twin],
      );
      const contra = await run(s, query);
      assert.ok(contra.notes.some((n) => n.id === weak && n.depth === 0));
      assert.equal(contra.trace.anchors_gated, undefined);
      assert.equal(contra.subgraph_contradictions, 1);

      // Without the edge but tagged Tier 1: a rule is never dropped.
      await s.as("superuser", TENANT_A, true);
      await s.q("DELETE FROM memory_edges WHERE id = $1", [edgeId]);
      await s.q(
        `INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, 'rule:d31-gate', 1)
         ON CONFLICT (tenant_id, name) DO NOTHING`,
        [TENANT_A],
      );
      await s.q(
        `INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
         SELECT $1, $2, id, 'seed' FROM tags WHERE tenant_id = $1 AND name = 'rule:d31-gate'`,
        [TENANT_A, weak],
      );
      const rule = await run(s, query);
      assert.ok(rule.notes.some((n) => n.id === weak && n.depth === 0));
      assert.equal(rule.trace.anchors_gated, undefined);
    }),
);

test(
  "D31: a lexical-only anchor (an identifier the embedder does not score) is never dropped",
  { skip },
  () =>
    inTx(async (s) => {
      await note(s, "Zircongate ledger sync replicates warehouse alpha stock counts.");
      await note(s, "Zircongate ledger sync replicates warehouse alpha stock counts nightly.");
      // Shares only the identifier with the query: below the 0.45 semantic
      // floor, so the hybrid search scores it lexically only.
      const ident = await note(s, "ZG-4471 zircongate rollout ticket owner is the harbour team.");
      const res = await run(s, "zircongate ledger sync warehouse alpha stock counts ZG-4471");
      const a = res.anchors.find((x) => x.id === ident);
      assert.ok(a, "the identifier note is an anchor");
      assert.equal(a.vector_similarity, null);
      assert.equal(res.trace.anchors_gated, undefined);
    }),
);

test("D31: the ratio is a per-tenant key bounded to [0, 1]", { skip }, () =>
  inTx(async (s) => {
    const admin: AdminCtx = { tx: savepointTx(s.client), actor: "owner-ana", role: "zg_admin" };
    await assert.rejects(
      configSet(admin, TENANT_A, "recall_anchor_min_sim_ratio", 1.5, "too high"),
    );
    await s.as("superuser", TENANT_A, true);
    const { value_numeric } = await s.one<{ value_numeric: string }>(
      "SELECT value_numeric FROM system_config WHERE key = 'recall_anchor_min_sim_ratio'",
    );
    assert.equal(Number(value_numeric), 0.9);
  }),
);
