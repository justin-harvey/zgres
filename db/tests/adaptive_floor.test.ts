// M8: adaptive ring floor (migration 0036, ADR-0001 D28). The exterior ->
// connective edge floor follows the tenant's own edge weights, clamped to
// owner bounds and moving at most one step per run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, configSet, ringsFloor } from "@zgres/cli";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { runSleepRun, savepointTx } from "@zgres/store";
import { floorOff, inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();
const admin = (s: Session): AdminCtx => ({
  tx: savepointTx(s.client),
  actor: "owner-ana",
  role: "zg_admin",
});
const set = (s: Session, tenant: string, key: string, v: number) =>
  configSet(admin(s), tenant, key, v, `test: ${key}`);

type Floor = {
  mode: string;
  reason: string;
  effective: number;
  target?: number;
  percentile_value?: number;
  sample?: number;
  previous?: number | null;
};

async function rings(s: Session, tenant: string, dryRun = false) {
  const r = await runSleepRun(
    { tx: savepointTx(s.client, { role: "zg_worker" }), teachers: { api: new StubTeacher() } },
    { tenant, actor: "zg-worker" },
    null,
    { trigger: "manual", jobs: ["rings"], dryRun },
  );
  const st = r.stats.rings as Record<string, unknown>;
  const f = st.floor as Record<string, unknown>;
  return {
    promoted: Number(st.exterior_to_connective),
    floor: {
      ...f,
      effective: Number(f.effective),
      target: f.target === undefined ? undefined : Number(f.target),
    } as Floor,
  };
}

let seq = 0;
async function note(s: Session, tenant: string, ring: string, touches: number): Promise<string> {
  const content = `Adaptive fact ${++seq}: pump ${seq * 13} runs at ${300 + seq} rpm.`;
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  const { id } = await s.one<{ id: string }>(
    "INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, $3) RETURNING id",
    [content, toVectorLiteral(v as number[]), ring],
  );
  await s.as("superuser", tenant, true);
  await s.q("UPDATE atomic_notes SET touch_count = $2 WHERE id = $1", [id, touches]);
  return id;
}

async function edge(s: Session, tenant: string, a: string, b: string, w: number) {
  await s.as("zg_api", tenant);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, 'topical_association', $3)`,
    [a, b, w],
  );
}

async function ringOf(s: Session, id: string): Promise<string> {
  await s.as("superuser");
  return (await s.one<{ ring: string }>("SELECT ring FROM atomic_notes WHERE id = $1", [id])).ring;
}

/**
 * A hub with `weights.length` untouched spokes, plus one touched exterior
 * candidate whose single edge has weight `candidate`.
 */
async function graph(s: Session, tenant: string, weights: number[], candidate: number) {
  const hub = await note(s, tenant, "connective", 0);
  for (const w of weights) await edge(s, tenant, await note(s, tenant, "exterior", 0), hub, w);
  const c = await note(s, tenant, "exterior", 3);
  await edge(s, tenant, c, hub, candidate);
  return c;
}

const spread = (lo: number, hi: number, n: number) =>
  Array.from({ length: n }, (_, i) => Math.round((lo + ((hi - lo) * i) / (n - 1)) * 10000) / 10000);

test("adaptive floor: on by default; an owner can turn it off for one tenant", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const a = await graph(s, TENANT_A, spread(0.24, 0.34, 24), 0.34);
    const b = await graph(s, TENANT_B, spread(0.24, 0.34, 24), 0.34);
    await set(s, TENANT_B, "ring_floor_adaptive", 0);
    const ra = await rings(s, TENANT_A);
    const rb = await rings(s, TENANT_B);
    assert.deepEqual([ra.floor.mode, ra.floor.effective], ["adaptive", 0.35]);
    assert.deepEqual(
      [rb.floor.mode, rb.floor.reason, rb.floor.effective],
      ["fixed", "adaptive_off", 0.4],
    );
    assert.equal(await ringOf(s, a), "exterior");
    assert.equal(await ringOf(s, b), "exterior");
  }),
);

test("adaptive floor: a sparse graph's floor steps down to its p75 and rings move", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    // 24 spokes at 0.24..0.34 plus the candidate's 0.34: 25 edges, p75 = 0.3183.
    const c = await graph(s, TENANT_A, spread(0.24, 0.34, 24), 0.34);
    await set(s, TENANT_A, "ring_floor_adaptive", 1);

    const preview = (await ringsFloor(admin(s), TENANT_A)) as unknown as Floor;
    assert.equal(preview.mode, "adaptive");
    assert.equal(Number(preview.effective), 0.35);

    // A dry run computes the same floor but is not a previous run.
    const dry = await rings(s, TENANT_A, true);
    assert.equal(dry.floor.effective, 0.35);

    const r1 = await rings(s, TENANT_A);
    assert.equal(r1.floor.mode, "adaptive");
    assert.equal(r1.floor.sample, 25);
    assert.equal(Number(r1.floor.percentile_value), 0.3183);
    assert.equal(r1.floor.target, 0.3183);
    assert.equal(r1.floor.previous, null);
    // One 0.05 step from the fixed 0.40: the 0.34 edge is still under it.
    assert.deepEqual([r1.floor.effective, r1.floor.reason, r1.promoted], [0.35, "stepping", 0]);
    assert.equal(await ringOf(s, c), "exterior");

    const r2 = await rings(s, TENANT_A);
    assert.equal(Number(r2.floor.previous), 0.35);
    assert.deepEqual([r2.floor.effective, r2.floor.reason, r2.promoted], [0.3183, "at_target", 1]);
    assert.equal(await ringOf(s, c), "connective");
  }),
);

test("adaptive floor: a dense graph raises the floor, capped at the owner's max", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    // Strong spokes (p75 = 0.825), the candidate at 0.42 passes the fixed 0.40.
    const c = await graph(s, TENANT_B, spread(0.6, 0.9, 30), 0.42);
    await set(s, TENANT_B, "ring_floor_adaptive", 1);
    await set(s, TENANT_B, "ring_floor_max", 0.48);

    const steps: number[] = [];
    for (let i = 0; i < 3; i++) steps.push((await rings(s, TENANT_B)).floor.effective);
    assert.deepEqual(steps, [0.45, 0.48, 0.48]);
    assert.equal(await ringOf(s, c), "exterior");
  }),
);

test("adaptive floor: too few edges, step size, and min/max bounds", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    await graph(s, TENANT_A, spread(0.24, 0.34, 6), 0.34);
    await set(s, TENANT_A, "ring_floor_adaptive", 1);
    const few = await rings(s, TENANT_A);
    assert.deepEqual(
      [few.floor.mode, few.floor.reason, few.floor.effective],
      ["fixed", "too_few_edges", 0.4],
    );

    // The owner lowers the sample size and widens the step: one run reaches the target.
    await set(s, TENANT_A, "ring_floor_min_sample", 5);
    await set(s, TENANT_A, "ring_floor_max_step", 0.2);
    const r = await rings(s, TENANT_A);
    assert.equal(r.floor.mode, "adaptive");
    assert.equal(r.floor.effective, r.floor.target);
    assert.equal(r.promoted, 1);

    // min > max is refused per tenant, with no audit row.
    await s.as("superuser");
    const before = await s.one<{ n: string }>("SELECT count(*) AS n FROM governance_audit_log");
    await assert.rejects(
      set(s, TENANT_A, "ring_floor_min", 0.6),
      /ring_floor_min must not exceed ring_floor_max/,
    );
    await set(s, TENANT_A, "ring_floor_max", 0.3);
    await assert.rejects(set(s, TENANT_A, "ring_floor_max", 0.1), /must not exceed/);
    await s.as("superuser");
    const after = await s.one<{ n: string }>("SELECT count(*) AS n FROM governance_audit_log");
    assert.equal(Number(after.n), Number(before.n) + 1);

    // Inverted install values fall back to the fixed floor.
    await s.q("UPDATE system_config SET value_numeric = 0.9 WHERE key = 'ring_floor_min'");
    await graph(s, TENANT_B, spread(0.24, 0.34, 24), 0.34);
    await set(s, TENANT_B, "ring_floor_adaptive", 1);
    const inv = await rings(s, TENANT_B);
    assert.deepEqual(
      [inv.floor.mode, inv.floor.reason, inv.floor.effective],
      ["fixed", "bounds_inverted", 0.4],
    );
  }),
);
