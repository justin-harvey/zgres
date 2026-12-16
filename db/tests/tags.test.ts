// M7: tag hygiene and drift correction (doc 03 Job 3, ADR-0001 D23).
import assert from "node:assert/strict";
import { test } from "node:test";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { runSleepRun, savepointTx, tagText } from "@zgres/store";
import { floorOff, inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();
const ctxA = { tenant: TENANT_A, actor: "zg-worker" };
const deps = (s: Session, embedder?: StubEmbedder) => ({
  tx: savepointTx(s.client, { role: "zg_worker" }),
  teachers: { api: new StubTeacher() },
  embedder,
});
const hygiene = (s: Session, dryRun = false) =>
  runSleepRun(deps(s), ctxA, null, { trigger: "manual", jobs: ["tag_hygiene"], dryRun });
const stats = (r: { stats: Record<string, unknown> }) =>
  r.stats.tag_hygiene as Record<string, unknown>;

/** A unit vector at `deg` degrees in the plane of the first two axes. */
function angle(deg: number): number[] {
  const v = new Array(1024).fill(0);
  v[0] = Math.cos((deg * Math.PI) / 180);
  v[1] = Math.sin((deg * Math.PI) / 180);
  return v;
}

let seq = 0;
/** A tag on `uses` new active notes, embedded at `deg` (or not embedded). */
async function tag(
  s: Session,
  name: string,
  uses: number,
  deg: number | null,
  opts: { model?: string; tier?: number } = {},
): Promise<string> {
  if (opts.tier !== undefined && opts.tier !== 2) {
    await s.as("superuser", TENANT_A, true);
  } else {
    await s.as("zg_api", TENANT_A);
  }
  const { id } = await s.one<{ id: string }>(
    "INSERT INTO tags (name, criticality_tier) VALUES ($1, $2) RETURNING id",
    [name, opts.tier ?? 2],
  );
  for (let i = 0; i < uses; i++) {
    const content = `Tagged fact ${++seq} about ${name}.`;
    const [v] = await stub.embed([content]);
    await s.as("zg_api", TENANT_A);
    const n = await s.one<{ id: string }>(
      "INSERT INTO atomic_notes (content, embedding) VALUES ($1, $2::vector) RETURNING id",
      [content, toVectorLiteral(v as number[])],
    );
    await s.as("superuser", TENANT_A, true);
    await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [n.id, id]);
  }
  if (deg !== null) {
    await s.as("superuser", TENANT_A, true);
    await s.q("UPDATE tags SET embedding = $2::vector, embedding_model = $3 WHERE id = $1", [
      id,
      toVectorLiteral(angle(deg)),
      opts.model ?? "test-embed",
    ]);
  }
  return id;
}

async function canon(s: Session, id: string): Promise<string | null> {
  await s.as("superuser");
  return (
    await s.one<{ c: string | null }>(
      "SELECT canonical_tag_id::text AS c FROM tags WHERE id = $1",
      [id],
    )
  ).c;
}

/** Plain notes, untagged, to size the tenant. */
async function pad(s: Session, n: number) {
  for (let i = 0; i < n; i++) {
    const content = `Padding fact ${++seq}.`;
    const [v] = await stub.embed([content]);
    await s.as("zg_api", TENANT_A);
    await s.q("INSERT INTO atomic_notes (content, embedding) VALUES ($1, $2::vector)", [
      content,
      toVectorLiteral(v as number[]),
    ]);
  }
}

test("tagText turns separators into words", () => {
  assert.equal(tagText("topic:build_cache/ci-v2"), "topic build cache ci v2");
});

test("synonyms alias to the most-used tag; the floor groups them", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const auth = await tag(s, "auth", 3, 0);
    const authentication = await tag(s, "authentication", 1, 15); // cos 0.966
    const authn = await tag(s, "authn", 2, 25); // cos 0.906
    const billing = await tag(s, "billing", 4, 90);

    const r = await hygiene(s);
    assert.equal(stats(r).tags_aliased, 2, JSON.stringify(stats(r)));
    assert.equal(await canon(s, authentication), auth);
    assert.equal(await canon(s, authn), auth);
    assert.equal(await canon(s, auth), null);
    assert.equal(await canon(s, billing), null);

    await s.as("superuser");
    const ev = await s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM system_event_log WHERE event_type = 'tag_synonym_alias' AND payload ->> 'run_id' = $1",
      [r.run_id],
    );
    assert.equal(ev.n, 1);

    // The aliased tags' notes now count in one floor cluster of 6 (min size 10
    // would fold them into the residual), so lower the size to see it.
    await s.q(
      "UPDATE system_config SET value_numeric = 5 WHERE key = 'ground_truth_min_cluster_size'",
    );
    const r2 = await hygiene(s);
    assert.equal(stats(r2).tags_aliased, 0, "aliases are stable");
    const g = await s.one<{ active_notes: number }>(
      "SELECT active_notes FROM ground_truth_clusters WHERE tenant_id = $1 AND label = 'auth'",
      [TENANT_A],
    );
    assert.equal(g.active_notes, 6);
  }),
);

test("groups are stars, not chains; models and governance tags never mix", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const a = await tag(s, "deploy", 5, 0);
    const b = await tag(s, "deployment", 3, 25); // 0.906 to a
    const c = await tag(s, "deploy pipeline", 1, 50); // 0.906 to b, 0.643 to a
    const otherModel = await tag(s, "deploys", 1, 5, { model: "other-embed" });
    const tier1 = await tag(s, "anchor:deploy", 1, 1, { tier: 1 });
    const unembedded = await tag(s, "deploying", 1, null);

    const r = await hygiene(s);
    assert.equal(await canon(s, b), a);
    assert.equal(await canon(s, c), null, "c is close to b, not to the canonical a");
    assert.equal(await canon(s, otherModel), null);
    assert.equal(await canon(s, tier1), null);
    assert.equal(await canon(s, unembedded), null);
    assert.equal(stats(r).tags_aliased, 1, JSON.stringify(stats(r)));
    assert.equal(stats(r).tags_unembedded, 1);
  }),
);

test("an admin can undo an alias, and the tag is not aliased again", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const auth = await tag(s, "auth", 3, 0);
    const author = await tag(s, "author", 1, 20); // close by name, not by meaning
    await hygiene(s);
    assert.equal(await canon(s, author), auth);

    for (const role of ["zg_api", "zg_worker"]) {
      await s.as(role, TENANT_A);
      await s.denied(
        "SELECT zg_admin_unalias_tag($1, 'x')",
        [author],
        "permission denied",
        "42501",
      );
    }
    await s.as("zg_admin", TENANT_A, true);
    await s.q("SELECT set_config('app.current_actor_id', 'reviewer', true)");
    const out = await s.one<{ r: { was_alias_of: string } }>(
      "SELECT zg_admin_unalias_tag($1, 'author is not auth') AS r",
      [author],
    );
    assert.equal(out.r.was_alias_of, auth);
    assert.equal(await canon(s, author), null);

    await hygiene(s);
    assert.equal(await canon(s, author), null, "blocked from re-aliasing");
    await s.as("superuser");
    const a = await s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM governance_audit_log WHERE action = 'unalias_tag' AND target_id = $1",
      [author],
    );
    assert.equal(a.n, 1);
  }),
);

test(
  "hub tags: flagged above 15% of active notes once the tenant has 50; cleared below",
  { skip },
  () =>
    inTx(async (s) => {
      await floorOff(s);
      const hub = await tag(s, "system", 9, 0);
      await pad(s, 31); // 40 active: under tag_hub_min_active
      let r = await hygiene(s);
      assert.equal(stats(r).hubs_flagged, 0, JSON.stringify(stats(r)));

      await pad(s, 15); // 55 active, 9 tagged = 16.4%
      r = await hygiene(s, true);
      assert.equal(stats(r).hubs_flagged, 1, "dry run reports");
      await s.as("superuser");
      const dry = await s.one<{ f: boolean }>(
        "SELECT hub_flagged_at IS NOT NULL AS f FROM tags WHERE id = $1",
        [hub],
      );
      assert.equal(dry.f, false, "dry run writes nothing");

      r = await hygiene(s);
      assert.equal(stats(r).hubs_flagged, 1);
      await s.as("superuser");
      const ev = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM system_event_log WHERE event_type = 'tag_hub_flagged' AND payload ->> 'run_id' = $1",
        [r.run_id],
      );
      assert.equal(ev.n, 1);

      await pad(s, 10); // 65 active: 13.8%
      r = await hygiene(s);
      assert.deepEqual([stats(r).hubs_cleared, stats(r).hubs], [1, 0], JSON.stringify(stats(r)));
    }),
);

test("the worker embeds tag names before the run", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    await tag(s, "topic:payments", 1, null);
    await tag(s, "topic:refunds", 1, null);
    const r = await runSleepRun(deps(s, stub), ctxA, null, {
      trigger: "manual",
      jobs: ["tag_hygiene"],
    });
    assert.equal(stats(r).tags_unembedded, 0, JSON.stringify(stats(r)));
    await s.as("superuser");
    const t = await s.one<{ n: number; m: string }>(
      "SELECT count(*)::int AS n, max(embedding_model) AS m FROM tags WHERE tenant_id = $1 AND embedding IS NOT NULL",
      [TENANT_A],
    );
    assert.deepEqual(t, { n: 2, m: stub.model });
  }),
);
