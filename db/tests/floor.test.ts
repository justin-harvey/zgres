// M7: the 15% human ground-truth floor (axiom:human_ground_truth_floor,
// doc 03 Anti-Collapse Safeguards, ADR-0001 D20). Exit criterion: a floor
// breach pauses pruning in a test cluster.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { runSleepRun, savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();
const ctxA = { tenant: TENANT_A, actor: "zg-worker" };
const worker = (s: Session) => ({
  tx: savepointTx(s.client, { role: "zg_worker" }),
  teachers: { api: new StubTeacher() },
});
const OLD = new Date(Date.now() - 60 * 86400_000).toISOString();
const NOISE = "ok ok ok ok ok ok ok ok ok ok ok ok";

async function note(
  s: Session,
  content: string,
  opts: { tag?: string; created_at?: string } = {},
): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  const { id } = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, created_at)
     VALUES ($1, $2::vector, coalesce($3::timestamptz, clock_timestamp())) RETURNING id`,
    [content, toVectorLiteral(v as number[]), opts.created_at ?? null],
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
  return id;
}

/** n informative notes under a tag, plus one old noise note; returns all ids. */
async function cluster(s: Session, tag: string, n: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++)
    ids.push(await note(s, `${tag} informative fact ${i} about subsystem ${i * 13}.`, { tag }));
  const noise = await note(s, NOISE, { tag, created_at: OLD });
  return { ids, noise };
}

/** As a human admin through the procedure the zg CLI calls. */
async function verify(s: Session, ids: string[], on = true) {
  await s.as("zg_admin", TENANT_A, true);
  await s.q("SELECT set_config('app.current_actor_id', 'reviewer', true)");
  for (const id of ids)
    await s.q("SELECT zg_admin_verify_note($1, $2, 'checked against the runbook')", [id, on]);
}

async function status(s: Session, id: string) {
  await s.as("superuser");
  return (await s.one<{ status: string }>("SELECT status FROM atomic_notes WHERE id = $1", [id]))
    .status;
}

async function clusters(s: Session) {
  await s.as("superuser");
  const { rows } = await s.q(
    `SELECT label, kind, active_notes, verified_notes, ratio::float AS ratio, breached, paused,
            waived_until IS NOT NULL AS waived, escalation_audit_id::text AS audit
     FROM ground_truth_clusters WHERE tenant_id = $1 ORDER BY kind, label`,
    [TENANT_A],
  );
  return Object.fromEntries(rows.map((r) => [r.label, r]));
}

const floorAudits = async (s: Session) => {
  await s.as("superuser");
  return (
    await s.q(
      `SELECT id::text, target_id::text, requires_review, reason FROM governance_audit_log
       WHERE tenant_id = $1 AND action = 'sleep:ground_truth_floor_breach' ORDER BY id`,
      [TENANT_A],
    )
  ).rows;
};

const prune = (s: Session) =>
  runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["prune"] });

test("a floor breach pauses pruning in its cluster only, and escalates once", { skip }, () =>
  inTx(async (s) => {
    const pay = await cluster(s, "topic:payments", 10); // 0 of 11 verified
    const infra = await cluster(s, "topic:infra", 10);
    await verify(s, infra.ids.slice(0, 2)); // 2 of 11 = 18%

    const r = await prune(s);
    const gt = r.stats.ground_truth as Record<string, unknown>;
    assert.equal(gt.paused, 1, JSON.stringify(gt));
    assert.equal(gt.escalated, 1);
    assert.equal(r.stats.noise_quarantined, 1, JSON.stringify(r.stats));
    assert.equal(r.stats.noise_paused, 1);
    assert.equal(await status(s, infra.noise), "quarantined");
    assert.equal(await status(s, pay.noise), "active", "paused cluster: no noise pruning");

    const c = await clusters(s);
    assert.equal(c["topic:payments"].paused, true);
    assert.equal(c["topic:payments"].ratio, 0);
    assert.equal(c["topic:infra"].paused, false);
    // The applier re-evaluates after noise ran: infra's noise note is gone.
    assert.equal(c["topic:infra"].ratio, 0.2);

    const a = await floorAudits(s);
    assert.equal(a.length, 1);
    assert.equal(a[0].requires_review, true);
    assert.match(a[0].reason, /topic:payments: 0 of 11 active notes human-verified/);
    assert.equal(c["topic:payments"].audit, a[0].id);

    // The next run neither prunes nor escalates again.
    const r2 = await prune(s);
    assert.equal((r2.stats.ground_truth as Record<string, unknown>).escalated, 0);
    assert.equal(await status(s, pay.noise), "active");
    assert.equal((await floorAudits(s)).length, 1);
  }),
);

test("verifying notes (zg verify) raises the ratio and lifts the pause", { skip }, () =>
  inTx(async (s) => {
    const pay = await cluster(s, "topic:payments", 10);
    await prune(s);
    assert.equal(await status(s, pay.noise), "active");

    // Only a human admin may mark ground truth: app roles cannot call the
    // procedure, and an admin login without the override session is refused.
    for (const role of ["zg_api", "zg_worker"]) {
      await s.as(role, TENANT_A);
      await s.denied(
        "SELECT zg_admin_verify_note($1, true, 'x')",
        [pay.ids[0]],
        "permission denied",
        "42501",
      );
    }
    await s.as("superuser", TENANT_A);
    await s.denied("SELECT zg_admin_verify_note($1, true, 'x')", [pay.ids[0]], "ERR-NO-ESCALATION");

    await verify(s, pay.ids.slice(0, 2));
    await s.as("superuser");
    const v = await s.one<{ verified_by: string; n: number }>(
      `SELECT (SELECT verified_by FROM atomic_notes WHERE id = $1) AS verified_by,
              (SELECT count(*)::int FROM governance_audit_log WHERE action = 'verify_note'
                 AND target_id = ANY($2)) AS n`,
      [pay.ids[0], pay.ids.slice(0, 2)],
    );
    assert.deepEqual(v, { verified_by: "reviewer", n: 2 });

    await prune(s);
    assert.equal((await clusters(s))["topic:payments"].paused, false);
    assert.equal(await status(s, pay.noise), "quarantined");

    // Unverifying drops it back under the floor.
    await verify(s, pay.ids.slice(0, 2), false);
    await prune(s);
    assert.equal((await clusters(s))["topic:payments"].paused, true);
  }),
);

test("approving the floor escalation waives the pause for the waiver window", { skip }, () =>
  inTx(async (s) => {
    const pay = await cluster(s, "topic:payments", 10);
    await prune(s);
    const [a] = await floorAudits(s);
    assert.ok(a);

    await s.as("zg_api", TENANT_A);
    await s.q("SELECT set_config('app.current_actor_id', 'reviewer', true)");
    await s.q(
      "SELECT zg_resolve_audit($1, 'approve_mutation', 'payments notes reviewed by hand; prune ok')",
      [a.id],
    );
    const r = await prune(s);
    const gt = r.stats.ground_truth as Record<string, unknown>;
    assert.deepEqual([gt.breached, gt.waived, gt.paused], [1, 1, 0]);
    assert.equal(await status(s, pay.noise), "quarantined");
    const c = (await clusters(s))["topic:payments"];
    assert.equal(c.breached, true);
    assert.equal(c.waived, true);

    // Once the waiver lapses (and the re-escalation gap passes), it pauses
    // and escalates again. The audit log is append-only, so shrink the
    // windows rather than backdate rows.
    await s.as("superuser");
    await s.q(
      `UPDATE system_config SET value_numeric = 0
       WHERE key IN ('ground_truth_waiver_days', 'ground_truth_reescalate_days')`,
    );
    const r2 = await prune(s);
    const gt2 = r2.stats.ground_truth as Record<string, unknown>;
    assert.deepEqual([gt2.paused, gt2.escalated], [1, 1]);
  }),
);

test("a rejected escalation keeps the pause and is not re-raised inside the gap", { skip }, () =>
  inTx(async (s) => {
    await cluster(s, "topic:payments", 10);
    await prune(s);
    const [a] = await floorAudits(s);
    await s.as("zg_api", TENANT_A);
    await s.q("SELECT set_config('app.current_actor_id', 'reviewer', true)");
    await s.q("SELECT zg_resolve_audit($1, 'reject_mutation', 'verify first')", [a?.id]);
    const r = await prune(s);
    const gt = r.stats.ground_truth as Record<string, unknown>;
    assert.deepEqual([gt.paused, gt.escalated], [1, 0]);
  }),
);

test(
  "residual cluster: untagged notes; decay keeps decaying paused edges but deletes none",
  { skip },
  () =>
    inTx(async (s) => {
      // Tags under the minimum size fold into the residual cluster.
      const a = await note(s, "Residual node A.", { tag: "topic:tiny" });
      const b = await note(s, "Residual node B.");
      const c = await note(s, "Residual node C.");
      await s.as("zg_api", TENANT_A);
      const { id: edge } = await s.one<{ id: string }>(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1, $2, 'extends', 0.06) RETURNING id`,
        [a, b],
      );
      await s.as("zg_worker", TENANT_A);
      await s.q(
        "UPDATE memory_edges SET last_decayed_at = now() - interval '30 days', created_at = now() - interval '60 days'",
      );
      const r = await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["decay"] });
      assert.equal(r.stats.edges_pruned, 0, JSON.stringify(r.stats));
      assert.equal(r.stats.edges_prune_paused, 1);
      const cl = await clusters(s);
      assert.deepEqual(Object.keys(cl), ["notes outside every tag cluster"]);
      assert.equal(cl["notes outside every tag cluster"].active_notes, 3);
      await s.as("superuser");
      const w = await s.one<{ w: number }>(
        "SELECT hebbian_weight::float AS w FROM memory_edges WHERE id = $1",
        [edge],
      );
      assert.ok(Math.abs(w.w - 0.06 * Math.exp(-0.015 * 30)) < 0.0002, String(w.w));

      // One verified note of three: 33%, above the floor; the edge goes.
      await verify(s, [c]);
      await s.as("zg_worker", TENANT_A);
      await s.q("UPDATE memory_edges SET last_decayed_at = now() - interval '30 days'");
      const r2 = await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["decay"] });
      assert.equal(r2.stats.edges_pruned, 1, JSON.stringify(r2.stats));
    }),
);

test("lifecycle: expired quarantine is not pruned in a paused cluster", { skip }, () =>
  inTx(async (s) => {
    for (const t of ["One.", "Two.", "Three."]) await note(s, `Active residual fact ${t}`);
    const q = await note(s, "Quarantined, expired, never referenced.");
    await s.as("superuser", TENANT_A, true);
    await s.q("UPDATE atomic_notes SET status = 'quarantined' WHERE id = $1", [q]);
    await s.q(
      `UPDATE atomic_notes SET quarantine_expires_at = now() - interval '1 day',
            status_changed_at = now() - interval '15 days' WHERE id = $1`,
      [q],
    );
    const r = await prune(s);
    assert.equal(r.stats.prune_paused, 1, JSON.stringify(r.stats));
    assert.equal(await status(s, q), "quarantined");
  }),
);

test("applier: pending verdicts in a paused cluster wait; approved ones apply", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, "The build cache lives on volume cache-01.");
    const b = await note(s, "The build cache lives on volume cache-01.");
    await s.as("superuser", TENANT_A, true);
    await s.q(
      `INSERT INTO tenant_sleep_policy (tenant_id, teacher_mode, stage, external_teacher_consent,
         consent_recorded_by, consent_recorded_at)
       VALUES ($1, 'api', 'supervised', true, 'test-admin', now())`,
      [TENANT_A],
    );
    const r = await runSleepRun(worker(s), ctxA, null, { trigger: "manual" });
    assert.equal(r.verdicts_accepted, 1);
    await s.as("superuser");
    const v = await s.one<{ status: string; s: Record<string, number> }>(
      `SELECT v.status, r.stats -> 'verdicts' AS s
       FROM sleep_verdicts v JOIN sleep_runs r ON r.id = v.run_id`,
    );
    assert.equal(v.status, "pending");
    assert.equal(v.s.floor_paused, 1, JSON.stringify(v.s));
    assert.deepEqual([await status(s, a), await status(s, b)], ["active", "active"]);

    // A human approving the verdict itself is review enough.
    await s.q("UPDATE sleep_verdicts SET status = 'approved'");
    await s.as("zg_worker", TENANT_A);
    await s.q("SELECT zg_sleep_apply_verdicts(NULL)");
    const after = [await status(s, a), await status(s, b)].sort();
    assert.deepEqual(after, ["active", "superseded"]);
  }),
);

test("dry run: floor evaluated and reported, no escalation written", { skip }, () =>
  inTx(async (s) => {
    await cluster(s, "topic:payments", 10);
    const r = await runSleepRun(worker(s), ctxA, null, {
      trigger: "manual",
      jobs: ["prune"],
      dryRun: true,
    });
    const gt = r.stats.ground_truth as Record<string, unknown>;
    assert.deepEqual([gt.paused, gt.escalated], [1, 0]);
    assert.equal((await floorAudits(s)).length, 0);
  }),
);
