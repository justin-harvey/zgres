// M7: inward densification and ring migration (doc 03 Job 6, ADR-0001 D21).
// Exit criterion: ring telemetry stable over a 10-cycle run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { applyPendingTouches, runSleepRun, savepointTx } from "@zgres/store";
import { floorOff, inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();
const ctxA = { tenant: TENANT_A, actor: "zg-worker" };
const worker = (s: Session) => ({
  tx: savepointTx(s.client, { role: "zg_worker" }),
  teachers: { api: new StubTeacher() },
});
const rings = (s: Session, dryRun = false) =>
  runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["rings"], dryRun });

type Ring = "core" | "connective" | "exterior";
interface NoteOpts {
  ring?: Ring;
  tag?: string;
  touches?: number;
  cites?: number;
  citedDaysAgo?: number;
  ringDaysAgo?: number;
  novelty?: number;
}

let seq = 0;
async function note(s: Session, opts: NoteOpts = {}): Promise<string> {
  const content = `Ring fact ${++seq}: subsystem ${seq * 7} uses port ${9000 + seq}.`;
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const { id } = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring, created_at)
     VALUES ($1, $2::vector, $3, now() - make_interval(days => $4)) RETURNING id`,
    [
      content,
      toVectorLiteral(v as number[]),
      opts.ring ?? "exterior",
      Math.max(opts.citedDaysAgo ?? 1, opts.ringDaysAgo ?? 1),
    ],
  );
  if (opts.tag) {
    await s.q(
      `INSERT INTO tags (name) SELECT $1
       WHERE NOT EXISTS (SELECT 1 FROM tags WHERE tenant_id = zg_current_tenant() AND name = $1)`,
      [opts.tag],
    );
    await s.q(
      `INSERT INTO note_tags (note_id, tag_id)
       SELECT $1, id FROM tags WHERE tenant_id = zg_current_tenant() AND name = $2`,
      [id, opts.tag],
    );
  }
  // Counters and stamps as the touch worker and time would leave them.
  await s.as("superuser", TENANT_A, true);
  await s.q(
    `UPDATE atomic_notes SET touch_count = $2, cited_count = $3,
            last_cited_at = CASE WHEN $3 > 0 THEN now() - make_interval(days => $4) END,
            ring_changed_at = now() - make_interval(days => $5),
            novelty_delta = $6
     WHERE id = $1`,
    [
      id,
      opts.touches ?? 0,
      opts.cites ?? 0,
      opts.citedDaysAgo ?? 1,
      opts.ringDaysAgo ?? 1,
      opts.novelty ?? 1,
    ],
  );
  return id;
}

async function edge(s: Session, a: string, b: string, w: number, type = "topical_association") {
  await s.as("zg_api", TENANT_A);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, $3, $4)`,
    [a, b, type, w],
  );
}

async function ring(s: Session, id: string): Promise<Ring> {
  await s.as("superuser");
  return (await s.one<{ ring: Ring }>("SELECT ring FROM atomic_notes WHERE id = $1", [id])).ring;
}

const stats = (r: { stats: Record<string, unknown> }) => r.stats.rings as Record<string, unknown>;

async function verify(s: Session, ids: string[]) {
  await s.as("zg_admin", TENANT_A, true);
  await s.q("SELECT set_config('app.current_actor_id', 'reviewer', true)");
  for (const id of ids) await s.q("SELECT zg_admin_verify_note($1, true, 'checked')", [id]);
}

/** Padding so core capacity (20% of active notes) is not the limit. */
async function filler(s: Session, n: number, opts: NoteOpts = {}) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await note(s, { ring: "connective", ...opts }));
  return ids;
}

test(
  "touch worker: note citations count 0-hop hits; housekeeping never resets the stamp",
  { skip },
  () =>
    inTx(async (s) => {
      await floorOff(s);
      const hit = await note(s); // 0-hop entry hit, cited
      const walked = await note(s); // retrieved, not cited
      const ignoredCite = await note(s); // cited id that was not retrieved: dropped
      await s.as("zg_api", TENANT_A);
      await s.q(
        `INSERT INTO reconsolidation_queue (event_type, note_id, payload)
       VALUES ('touch_reinforce', $1, $2)`,
        [
          hit,
          JSON.stringify({
            state: "final",
            recall_id: "r1",
            retrieved_node_ids: [hit, walked],
            edge_ids: [],
            cited_node_ids: [hit, ignoredCite],
            cited_edge_ids: [],
            uncited_edge_ids: [],
          }),
        ],
      );
      await applyPendingTouches({ tx: savepointTx(s.client, { role: "zg_worker" }) });
      await s.as("superuser");
      const { rows } = await s.q<{
        id: string;
        cited_count: number;
        touch_count: number;
        stamped: boolean;
      }>(
        `SELECT id, cited_count, touch_count, last_cited_at > now() - interval '1 minute' AS stamped
       FROM atomic_notes WHERE id = ANY($1)`,
        [[hit, walked, ignoredCite]],
      );
      const by = new Map(rows.map((r) => [r.id, r]));
      assert.deepEqual(
        { c: by.get(hit)?.cited_count, t: by.get(hit)?.touch_count, s: by.get(hit)?.stamped },
        { c: 1, t: 1, s: true },
      );
      assert.equal(by.get(walked)?.cited_count, 0);
      assert.equal(by.get(walked)?.stamped, null);
      assert.equal(by.get(ignoredCite)?.cited_count, 0);

      // A worker-side metadata edit leaves last_cited_at and ring_changed_at alone.
      await s.as("zg_worker", TENANT_A);
      const before = await s.one<{ a: string; r: string }>(
        "SELECT last_cited_at::text AS a, ring_changed_at::text AS r FROM atomic_notes WHERE id = $1",
        [hit],
      );
      await s.q(
        "UPDATE atomic_notes SET metadata = metadata || '{\"x\":1}', ring_changed_at = now() - interval '90 days' WHERE id = $1",
        [hit],
      );
      const after = await s.one<{ a: string; r: string }>(
        "SELECT last_cited_at::text AS a, ring_changed_at::text AS r FROM atomic_notes WHERE id = $1",
        [hit],
      );
      assert.deepEqual(after, before);
    }),
);

test("exterior -> connective: touches plus one linking edge at the 0.40 floor", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const hub = await note(s, { ring: "connective" });
    const ok = await note(s, { touches: 3 });
    const fewTouches = await note(s, { touches: 2 });
    const weak = await note(s, { touches: 5 });
    const contra = await note(s, { touches: 5 });
    await edge(s, ok, hub, 0.4);
    await edge(s, fewTouches, hub, 0.9);
    await edge(s, weak, hub, 0.39);
    await edge(s, contra, hub, 0.9, "contradicts");

    const r = await rings(s);
    assert.equal(stats(r).exterior_to_connective, 1, JSON.stringify(stats(r)));
    assert.equal(await ring(s, ok), "connective");
    for (const id of [fewTouches, weak, contra]) assert.equal(await ring(s, id), "exterior");
  }),
);

test("connective -> core: node citations, novelty, friction and capacity", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    await filler(s, 20);
    // No edges at all: a 0-hop fact is promoted on node utility alone.
    const standalone = await note(s, { ring: "connective", cites: 5 });
    const few = await note(s, { ring: "connective", cites: 4 });
    const redundant = await note(s, { ring: "connective", cites: 9, novelty: 0.5 });
    const staleCites = await note(s, { ring: "connective", cites: 9, citedDaysAgo: 50 });
    const flagged = await note(s, { ring: "connective", cites: 9 });
    await s.as("zg_api", TENANT_A);
    await s.q(
      "INSERT INTO reconsolidation_queue (event_type, note_id, payload) VALUES ('friction_flag', $1, '{}')",
      [flagged],
    );

    const r = await rings(s);
    assert.equal(stats(r).connective_to_core, 1, JSON.stringify(stats(r)));
    assert.equal(await ring(s, standalone), "core");
    for (const id of [few, redundant, staleCites, flagged])
      assert.equal(await ring(s, id), "connective");
  }),
);

test("core capacity: promotion stops at 20% of active notes, best-cited first", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    await filler(s, 6); // 10 active notes in all: room for 2 core
    const top = await note(s, { ring: "connective", cites: 30 });
    const mid = await note(s, { ring: "connective", cites: 20 });
    const low = await note(s, { ring: "connective", cites: 10 });
    const lower = await note(s, { ring: "connective", cites: 6 });

    const r = await rings(s);
    assert.equal(stats(r).connective_to_core, 2, JSON.stringify(stats(r)));
    assert.equal(stats(r).promotion_capacity_held, 2);
    assert.equal(await ring(s, top), "core");
    assert.equal(await ring(s, mid), "core");
    assert.equal(await ring(s, low), "connective");
    assert.equal(await ring(s, lower), "connective");
    assert.deepEqual(stats(r).alerts, []);
  }),
);

test("core -> connective after 45 days uncited; a fresh promotion gets its grace", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    await filler(s, 20);
    const stale = await note(s, { ring: "core", cites: 9, citedDaysAgo: 46, ringDaysAgo: 100 });
    const neverCited = await note(s, { ring: "core", ringDaysAgo: 46 });
    const freshMove = await note(s, { ring: "core", cites: 9, citedDaysAgo: 46, ringDaysAgo: 2 });
    const cited = await note(s, { ring: "core", cites: 9, citedDaysAgo: 10, ringDaysAgo: 100 });

    const r = await rings(s);
    assert.equal(stats(r).core_to_connective, 2, JSON.stringify(stats(r)));
    assert.equal(await ring(s, stale), "connective");
    assert.equal(await ring(s, neverCited), "connective");
    assert.equal(await ring(s, freshMove), "core");
    assert.equal(await ring(s, cited), "core");
    await s.as("superuser");
    const ev = await s.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM system_event_log
       WHERE event_type = 'ring_migration' AND payload ->> 'run_id' = $1`,
      [r.run_id],
    );
    assert.equal(ev.n, 1);
  }),
);

test(
  "floor: promotion pauses in a breached cluster, demotion does not; verify lifts it at once",
  { skip },
  () =>
    inTx(async (s) => {
      const tag = "topic:billing";
      const members = await filler(s, 12, { tag }); // 0 of 15 verified: breached
      const cand = await note(s, { ring: "connective", tag, cites: 9 });
      const verified = await note(s, { ring: "connective", tag, cites: 9 });
      const stale = await note(s, { ring: "core", tag, ringDaysAgo: 60 });
      await verify(s, [verified]);
      await filler(s, 30); // residual cluster, also breached but its own matter

      const r = await rings(s);
      const st = stats(r);
      assert.equal(st.connective_to_core, 1, JSON.stringify(st));
      assert.equal(await ring(s, verified), "core", "a human-verified note is ground truth itself");
      assert.equal(await ring(s, cand), "connective");
      assert.equal(st.promotion_floor_held, 1);
      assert.equal(await ring(s, stale), "connective", "outward moves never pause");

      // Two more verified notes: 3 of 15 = 20%. The verify call re-evaluates
      // the floor itself, so the cluster is unpaused before any run.
      await verify(s, members.slice(0, 2));
      await s.as("superuser");
      const g = await s.one<{ paused: boolean }>(
        "SELECT paused FROM ground_truth_clusters WHERE tenant_id = $1 AND label = $2",
        [TENANT_A, tag],
      );
      assert.equal(g.paused, false);
      await rings(s);
      assert.equal(await ring(s, cand), "core");
    }),
);

test("floor: a small residual cluster does not deadlock promotion", { skip }, () =>
  inTx(async (s) => {
    // A new tenant: four notes, none verified. The residual cluster is
    // breached and paused for pruning, but below the minimum cluster size.
    const hub = await note(s, { ring: "connective" });
    const ext = await note(s, { touches: 3 });
    await edge(s, ext, hub, 0.5);
    await note(s, { ring: "connective" });
    await note(s, { ring: "connective" });

    const r = await rings(s);
    const gt = r.stats.ground_truth as Record<string, unknown>;
    assert.equal(gt.paused, 1, JSON.stringify(gt));
    assert.equal(stats(r).exterior_to_connective, 1, JSON.stringify(stats(r)));
    assert.equal(await ring(s, ext), "connective");
  }),
);

test(
  "dry run moves nothing; telemetry alerts on core over capacity and stagnant exterior",
  { skip },
  () =>
    inTx(async (s) => {
      await floorOff(s);
      const c1 = await note(s, { ring: "core", cites: 9 });
      await note(s, { ring: "core", cites: 9 });
      for (let i = 0; i < 8; i++) await note(s); // exterior, untouched: 8 of 10

      const dry = await rings(s, true);
      assert.equal(await ring(s, c1), "core");
      const alerts = (stats(dry).alerts as { alert: string }[]).map((a) => a.alert);
      assert.deepEqual(alerts, ["exterior_stagnant"], JSON.stringify(stats(dry)));
      await s.as("superuser");
      const none = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM system_event_log WHERE event_type = 'ring_health_alert' AND payload ->> 'run_id' = $1",
        [dry.run_id],
      );
      assert.equal(none.n, 0, "dry runs write no events");

      // Admin moves three more notes to core: 5 of 10 > 20%.
      await s.as("superuser", TENANT_A, true);
      await s.q(
        "UPDATE atomic_notes SET ring = 'core' WHERE id IN (SELECT id FROM atomic_notes WHERE tenant_id = $1 AND ring = 'exterior' LIMIT 3)",
        [TENANT_A],
      );
      const r = await rings(s);
      const kinds = (stats(r).alerts as { alert: string }[]).map((a) => a.alert).sort();
      assert.deepEqual(kinds, ["core_over_capacity"], JSON.stringify(stats(r)));
      await s.as("superuser");
      const ev = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM system_event_log WHERE event_type = 'ring_health_alert' AND payload ->> 'run_id' = $1",
        [r.run_id],
      );
      assert.equal(ev.n, 1);
    }),
);

test("exit: ring telemetry is stable over a 10-cycle run", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    // 60 notes: 10 hubs in connective, 50 new in exterior. Each cycle the
    // same 15 "useful" notes are retrieved and cited, the rest ignored.
    const hubs = await filler(s, 10);
    const ext: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await note(s);
      ext.push(id);
      await edge(s, id, hubs[i % hubs.length] as string, 0.5);
    }
    const useful = ext.slice(0, 15);
    const history: Record<string, number>[] = [];
    for (let cycle = 0; cycle < 10; cycle++) {
      await s.as("superuser", TENANT_A, true);
      await s.q(
        `UPDATE atomic_notes SET touch_count = touch_count + 1, cited_count = cited_count + 1,
                last_cited_at = now() WHERE id = ANY($1)`,
        [useful],
      );
      const r = await rings(s);
      const st = stats(r);
      history.push({
        core: st.core as number,
        connective: st.connective as number,
        exterior: st.exterior as number,
      });
      assert.ok((st.core_pct as number) <= 0.2, `cycle ${cycle}: ${JSON.stringify(st)}`);
    }
    // Useful notes move out after 3 cycles, reach core after 5 citations,
    // capped at 20% (12 of 60); then nothing moves for the last cycles.
    const last = history.slice(-4);
    for (const h of last) assert.deepEqual(h, last[0], JSON.stringify(history));
    assert.deepEqual(last[0], { core: 12, connective: 13, exterior: 35 }, JSON.stringify(history));
  }),
);
