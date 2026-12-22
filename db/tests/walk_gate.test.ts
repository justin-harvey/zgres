// ADR-0001 D30 (migration 0039): the query-similarity gate on walked notes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, configSet } from "@zgres/cli";
import { StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { recall, savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();

async function note(s: Session, content: string, tier = 2): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const { id } = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'connective') RETURNING id`,
    [content, toVectorLiteral(v as number[])],
  );
  if (tier === 1) {
    // effective_tier is derived from note_tags: tag the note with a Tier 1 tag.
    await s.as("superuser", TENANT_A, true);
    await s.q(
      `INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, 'rule:d30-gate', 1)
       ON CONFLICT (tenant_id, name) DO NOTHING`,
      [TENANT_A],
    );
    await s.q(
      `INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
       SELECT $1, $2, id, 'seed' FROM tags WHERE tenant_id = $1 AND name = 'rule:d30-gate'`,
      [TENANT_A, id],
    );
  }
  return id;
}

async function edge(s: Session, from: string, to: string, weight: number, type = "extends") {
  await s.as("zg_api", TENANT_A);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, $3, $4)`,
    [from, to, type, weight],
  );
}

const run = (s: Session, query: string, anchors: number, maxHops = 1) =>
  recall(
    { tx: savepointTx(s.client, { role: "zg_api" }), embedder: stub },
    { tenant: TENANT_A, actor: "agent-a" },
    { query, anchors, maxHops, maxForks: 6 },
  );

test(
  "D30: a forked walk drops off-topic notes; contradicts, Tier 1, chains, one-anchor lookups and the 0 override are exempt",
  { skip },
  () =>
    inTx(async (s) => {
      // Stub cosines to the query: anchor 0.92, twin 0.87, near 0.85 (floor at
      // most 0.9 x 0.87 = 0.78), the off-topic notes ~0.05.
      const anchor = await note(
        s,
        "Zircongate ledger sync replicates warehouse alpha stock counts.",
      );
      const twin = await note(
        s,
        "Zircongate ledger sync replicates warehouse alpha stock counts nightly.",
      );
      const near = await note(
        s,
        "Zircongate ledger sync for warehouse alpha stock counts runs at dawn.",
      );
      const off1 = await note(s, "Stage three sink persists batches to cold storage.");
      const off2 = await note(s, "Quarterly picnic moved to the riverside pavilion.");
      const conflict = await note(s, "Harbour cranes idle during the eclipse window.");
      const rule = await note(s, "Badge readers must stay powered during audits.", 1);
      // Every on-topic note links to every other note, each at its own weight,
      // so whichever two are the anchors, the stronger one is the seed of every
      // walked note's best path and its walk forks at depth 1.
      for (const [from, w] of [
        [anchor, 0.9],
        [twin, 0.85],
        [near, 0.8],
      ] as const) {
        for (const to of [anchor, twin, near, off1, off2, rule]) {
          if (to !== from) await edge(s, from, to, w);
        }
        await edge(s, from, conflict, w, "contradicts");
      }

      const query = "zircongate ledger sync warehouse alpha stock counts";
      const gated = await run(s, query, 2);
      const ids = new Set(gated.notes.map((n) => n.id));
      // Any two of the three on-topic notes are the anchors (lexical ties
      // break on id); the third is walked and clears the floor.
      assert.equal(gated.notes.filter((n) => n.depth === 0).length, 2);
      assert.ok(ids.has(anchor) && ids.has(twin) && ids.has(near), "on-topic notes pass");
      assert.ok(!ids.has(off1) && !ids.has(off2), "off-topic walked notes are dropped");
      assert.ok(ids.has(conflict), "a contradicts neighbour is never gated");
      assert.ok(ids.has(rule), "a Tier 0/1 note is never gated");
      assert.equal(gated.trace.walk_gated, 2);

      // One anchor: a lookup of one note's neighbourhood, never gated.
      const lookup = await run(s, query, 1);
      assert.ok(lookup.notes.some((n) => n.id === off1));
      assert.equal(lookup.trace.walk_gated, undefined);

      // Per-tenant override to 0: exactly the ungated (0038) result.
      const admin: AdminCtx = { tx: savepointTx(s.client), actor: "owner-ana", role: "zg_admin" };
      await configSet(admin, TENANT_A, "recall_walk_min_sim_ratio", 0, "dense graph off");
      const open = await run(s, query, 2);
      const openIds = new Set(open.notes.map((n) => n.id));
      assert.ok(openIds.has(off1) && openIds.has(off2));
      assert.equal(open.trace.walk_gated, undefined);

      // Back on: a chain (one walked note per depth) is never gated, however
      // far its notes sit from the query.
      await configSet(admin, TENANT_A, "recall_walk_min_sim_ratio", 0.9, "back on");
      const c0 = await note(s, "Kryptonbridge entry gateway for telemetry routing.");
      const c0b = await note(s, "Kryptonbridge entry gateway status page.");
      const c1 = await note(s, "Stage one buffer normalises incoming frames.");
      const c2 = await note(s, "Stage two aggregator batches metrics every second.");
      await edge(s, c0, c1, 0.95);
      await edge(s, c0b, c1, 0.95);
      await edge(s, c1, c2, 0.95);
      const chain = await run(s, "kryptonbridge entry gateway", 2, 2);
      const chainIds = new Set(chain.notes.map((n) => n.id));
      assert.ok(chainIds.has(c1) && chainIds.has(c2));
      assert.equal(chain.trace.walk_gated, undefined);
    }),
);
