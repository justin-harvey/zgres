// M8: citation routes into the inner rings (ADR-0001 D29, migration 0038):
// walk-path citations toward core, and the cited bypass of the exterior edge
// requirement.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { applyPendingTouches, runSleepRun, savepointTx } from "@zgres/store";
import { floorOff, inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();
const ctxA = { tenant: TENANT_A, actor: "zg-worker" };
const rings = (s: Session) =>
  runSleepRun(
    { tx: savepointTx(s.client, { role: "zg_worker" }), teachers: { api: new StubTeacher() } },
    ctxA,
    null,
    { trigger: "manual", jobs: ["rings"] },
  );

let seq = 0;
async function note(
  s: Session,
  o: {
    ring?: string;
    cites?: number;
    paths?: number;
    pathDaysAgo?: number;
    ringDaysAgo?: number;
    touches?: number;
  } = {},
): Promise<string> {
  const content = `Walk path fact ${++seq}: relay ${seq * 11} listens on ${7000 + seq}.`;
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const { id } = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring, created_at)
     VALUES ($1, $2::vector, $3, now() - interval '90 days') RETURNING id`,
    [content, toVectorLiteral(v as number[]), o.ring ?? "exterior"],
  );
  await s.as("superuser", TENANT_A, true);
  await s.q(
    `UPDATE atomic_notes SET cited_count = $2, touch_count = $6,
            last_cited_at = CASE WHEN $2 > 0 THEN now() - interval '1 day' END,
            path_cited_count = $3,
            last_path_cited_at = CASE WHEN $3 > 0 THEN now() - make_interval(days => $4) END,
            ring_changed_at = now() - make_interval(days => $5), novelty_delta = 1
     WHERE id = $1`,
    [id, o.cites ?? 0, o.paths ?? 0, o.pathDaysAgo ?? 1, o.ringDaysAgo ?? 1, o.touches ?? 0],
  );
  return id;
}

async function setKey(s: Session, key: string, v: number) {
  await s.as("superuser");
  await s.q("UPDATE system_config SET value_numeric = $2 WHERE key = $1", [key, v]);
}
const setWeight = (s: Session, w: number) => setKey(s, "ring_core_path_citation_weight", w);

async function ringOf(s: Session, id: string): Promise<string> {
  await s.as("superuser");
  return (await s.one<{ ring: string }>("SELECT ring FROM atomic_notes WHERE id = $1", [id])).ring;
}

test("touch worker: walk-path notes get a path citation, cited notes do not", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const anchor = await note(s);
    const hop = await note(s);
    const cited = await note(s);
    const notRetrieved = await note(s);
    await s.as("superuser");
    await s.q(
      "UPDATE atomic_notes SET path_cited_count = 0, last_path_cited_at = NULL WHERE id = ANY($1)",
      [[anchor, hop, cited, notRetrieved]],
    );
    await s.as("zg_api", TENANT_A);
    for (const r of ["r1", "r2"])
      await s.q(
        `INSERT INTO reconsolidation_queue (event_type, note_id, payload)
         VALUES ('touch_reinforce', $1, $2)`,
        [
          anchor,
          JSON.stringify({
            state: "final",
            recall_id: r,
            retrieved_node_ids: [anchor, hop, cited],
            edge_ids: [],
            cited_node_ids: [cited],
            cited_edge_ids: [],
            uncited_edge_ids: [],
            // cited is listed too: a cited note never takes a path citation;
            // notRetrieved was not in the context, so it is dropped.
            path_node_ids: [anchor, hop, cited, notRetrieved],
          }),
        ],
      );
    await applyPendingTouches({ tx: savepointTx(s.client, { role: "zg_worker" }) });
    await s.as("superuser");
    const { rows } = await s.q<{ id: string; c: number; p: number; stamped: boolean | null }>(
      `SELECT id, cited_count AS c, path_cited_count AS p,
              last_path_cited_at > now() - interval '1 minute' AS stamped
         FROM atomic_notes WHERE id = ANY($1)`,
      [[anchor, hop, cited, notRetrieved]],
    );
    const by = new Map(rows.map((r) => [r.id, { c: r.c, p: r.p, s: r.stamped }]));
    assert.deepEqual(by.get(anchor), { c: 0, p: 2, s: true });
    assert.deepEqual(by.get(hop), { c: 0, p: 2, s: true });
    assert.deepEqual(by.get(cited), { c: 2, p: 0, s: null });
    assert.deepEqual(by.get(notRetrieved), { c: 0, p: 0, s: null });
  }),
);

test("connective -> core: path citations count only at a non-zero weight", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    for (let i = 0; i < 20; i++) await note(s, { ring: "connective" });
    const chain = await note(s, { ring: "connective", paths: 10 }); // never cited directly
    const mixed = await note(s, { ring: "connective", cites: 3, paths: 4 });
    const short = await note(s, { ring: "connective", cites: 2, paths: 5 });
    const stalePath = await note(s, { ring: "connective", paths: 20, pathDaysAgo: 50 });

    // Weight 0 (install default): exactly the 0036 gate, nothing qualifies.
    let r = await rings(s);
    assert.equal((r.stats.rings as Record<string, unknown>).connective_to_core, 0);
    assert.equal(
      (r.stats.rings as { config: { values: Record<string, number> } }).config.values
        .ring_core_path_citation_weight,
      0,
    );

    // Weight 0.5: chain 10 * 0.5 = 5, mixed 3 + 2 = 5, short 2 + 2.5 = 4.5,
    // stalePath has no citation of either kind in the 45-day window.
    await setWeight(s, 0.5);
    r = await rings(s);
    assert.equal((r.stats.rings as Record<string, unknown>).connective_to_core, 2);
    assert.equal(await ringOf(s, chain), "core");
    assert.equal(await ringOf(s, mixed), "core");
    assert.equal(await ringOf(s, short), "connective");
    assert.equal(await ringOf(s, stalePath), "connective");
  }),
);

test(
  "core -> connective: a recent path citation keeps a core note only at a non-zero weight",
  { skip },
  () =>
    inTx(async (s) => {
      await floorOff(s);
      for (let i = 0; i < 20; i++) await note(s, { ring: "connective" });
      const kept = await note(s, { ring: "core", paths: 6, pathDaysAgo: 2, ringDaysAgo: 60 });
      await setWeight(s, 0.5);
      await rings(s);
      assert.equal(await ringOf(s, kept), "core");
      await setWeight(s, 0);
      await rings(s);
      assert.equal(await ringOf(s, kept), "connective");
    }),
);

test("exterior -> connective: a cited note skips the edge only with the bypass on", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const cited = await note(s, { cites: 5, touches: 5 }); // no edges at all
    const fewCites = await note(s, { cites: 4, touches: 5 });
    const fewTouches = await note(s, { cites: 9, touches: 2 });
    const pathOnly = await note(s, { paths: 20, touches: 5 }); // path citations do not bypass

    let r = await rings(s);
    assert.equal((r.stats.rings as Record<string, unknown>).exterior_to_connective, 0);

    await setKey(s, "ring_connective_cited_bypass", 5);
    r = await rings(s);
    assert.equal((r.stats.rings as Record<string, unknown>).exterior_to_connective, 1);
    assert.equal(await ringOf(s, cited), "connective");
    for (const id of [fewCites, fewTouches, pathOnly])
      assert.equal(await ringOf(s, id), "exterior");
  }),
);

test("both keys are bounded per-tenant keys, off by default", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    const { rows } = await s.q<{
      key: string;
      v: string;
      min_value: string;
      max_value: string;
      integer_only: boolean;
    }>(
      `SELECT k.key, c.value_numeric::text AS v, k.min_value::text, k.max_value::text, k.integer_only
         FROM tenant_config_keys k JOIN system_config c USING (key)
        WHERE k.key IN ('ring_core_path_citation_weight', 'ring_connective_cited_bypass')
        ORDER BY k.key`,
    );
    assert.deepEqual(
      rows.map((k) => [
        k.key,
        Number(k.v),
        Number(k.min_value),
        Number(k.max_value),
        k.integer_only,
      ]),
      [
        ["ring_connective_cited_bypass", 0, 0, 100, true],
        ["ring_core_path_citation_weight", 0, 0, 1, false],
      ],
    );
  }),
);
