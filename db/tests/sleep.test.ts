// M5 exit and ADR-0002 (as accepted): the teacher verdict seam, the tenant
// ladder (consent, shadow, supervised), Tier 0/1 escalation, the agent role,
// deterministic jobs, the governance audit API and doc 04 Test Case 2.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import {
  type SleepCandidate,
  type SleepJob,
  StubEmbedder,
  StubTeacher,
  type Teacher,
  toVectorLiteral,
  type Verdict,
} from "@zgres/llm";
import { runSleepPass, runSleepRun, savepointTx, scramSha256Verifier } from "@zgres/store";
import {
  inTx as baseInTx,
  floorOff,
  type Session,
  skip,
  T1_NOTE,
  TENANT_A,
  TENANT_B,
} from "./helpers.ts";

// These M5 tests run in tenants with no human-verified notes, where the M7
// ground-truth floor would pause every prune and consolidation; the floor
// has its own tests in floor.test.ts.
const inTx = (fn: (s: Session) => Promise<void>) =>
  baseInTx(async (s) => {
    await floorOff(s);
    await fn(s);
  });

const stub = new StubEmbedder();

async function note(
  s: Session,
  content: string,
  opts: { tenant?: string; created_at?: string } = {},
): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", opts.tenant ?? TENANT_A);
  const r = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, created_at)
     VALUES ($1, $2::vector, coalesce($3::timestamptz, clock_timestamp())) RETURNING id`,
    [content, toVectorLiteral(v as number[]), opts.created_at ?? null],
  );
  return r.id;
}

/** Writes the tenant's sleep policy as a human admin (audited by trigger). */
async function policy(s: Session, tenant: string, p: Record<string, unknown>) {
  await s.as("superuser", tenant, true);
  const cols = { teacher_mode: "api", stage: "supervised", ...p } as Record<string, unknown>;
  if (cols.external_teacher_consent) {
    cols.consent_recorded_by = "test-admin";
    cols.consent_recorded_at = new Date().toISOString();
  }
  const keys = Object.keys(cols);
  await s.q(
    `INSERT INTO tenant_sleep_policy (tenant_id, ${keys.join(", ")})
     VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(", ")})`,
    [tenant, ...keys.map((k) => cols[k])],
  );
}

const worker = (s: Session, teacher: Teacher = new StubTeacher()) => ({
  tx: savepointTx(s.client, { role: "zg_worker" }),
  teachers: { api: teacher },
});
const ctxA = { tenant: TENANT_A, actor: "zg-worker" };

/** Records what it was asked and answers with a fixed function. */
class ScriptedTeacher implements Teacher {
  readonly model: string;
  readonly seen: SleepCandidate[] = [];
  private readonly fn: (job: SleepJob, c: SleepCandidate) => Verdict;
  constructor(fn: (job: SleepJob, c: SleepCandidate) => Verdict, model = "claude-opus-5-5") {
    this.fn = fn;
    this.model = model;
  }
  async judge(job: SleepJob, cs: readonly SleepCandidate[]) {
    this.seen.push(...cs);
    return cs.map((c) => this.fn(job, c));
  }
}

const dup = (c: SleepCandidate, canonical = c.note_a.id): Verdict => ({
  candidate_id: c.candidate_id,
  is_duplicate: true,
  canonical_id: canonical,
  confidence: 0.97,
  reasoning: "same fact",
});

async function status(s: Session, id: string) {
  await s.as("superuser");
  return (await s.one<{ status: string }>("SELECT status FROM atomic_notes WHERE id = $1", [id]))
    .status;
}

test(
  "default ladder: no consent means no teacher call; deterministic jobs still run",
  { skip },
  () =>
    inTx(async (s) => {
      await note(s, "The build server runs nightly at 02:00.");
      await note(s, "The build server runs nightly at 02:00.");
      const teacher = new ScriptedTeacher((_, c) => dup(c));
      const r = await runSleepRun(worker(s, teacher), ctxA, null, { trigger: "manual" });
      assert.equal(r.status, "completed", r.error);
      assert.match(r.semantic, /not consented/);
      assert.equal(teacher.seen.length, 0, "no candidate may leave the database without consent");
      assert.ok("edges_decayed" in r.stats, "deterministic jobs ran");
    }),
);

test("shadow stage records verdicts without applying; promotion replays them", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, "Deploys go through the staging cluster first.");
    const b = await note(s, "Deploys go through the staging cluster first.");
    await policy(s, TENANT_A, { stage: "shadow", external_teacher_consent: true });
    const r = await runSleepRun(worker(s), ctxA, null, { trigger: "manual" });
    assert.equal(r.verdicts_accepted, 1, JSON.stringify(r));
    assert.equal(await status(s, a), "active");
    assert.equal(await status(s, b), "active");
    const v = await s.one<{ status: string }>("SELECT status FROM sleep_verdicts");
    assert.equal(v.status, "shadow");

    // A worker cannot promote itself.
    await s.as("zg_worker", TENANT_A);
    await s.denied(
      "SELECT zg_sleep_set_stage($1, 'supervised', 7)",
      [TENANT_A],
      "permission denied",
      "42501",
    );

    await s.as("superuser", TENANT_A, true);
    const p = await s.one<{ r: { replayed: number } }>(
      "SELECT zg_sleep_set_stage($1, 'supervised', 7) AS r",
      [TENANT_A],
    );
    assert.equal(p.r.replayed, 1);
    await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["decay"] });
    assert.deepEqual([await status(s, a), await status(s, b)].sort(), ["active", "superseded"]);
    const audits = await s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM governance_audit_log WHERE tenant_id = $1 AND action LIKE 'sleep_policy:%'",
      [TENANT_A],
    );
    assert.equal(audits.n, 2, "policy insert and stage change are both audited");
  }),
);

test("supervised dedupe: duplicate_of edge, tags merged, loser superseded, audited", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, "Backups are encrypted with AES-256 at rest.");
    const b = await note(s, "Backups are encrypted with AES-256 at rest.");
    await s.as("zg_api", TENANT_A);
    const tag = await s.one<{ id: string }>(
      "INSERT INTO tags (name) VALUES ('backups') RETURNING id",
    );
    await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [b, tag.id]);
    await policy(s, TENANT_A, { external_teacher_consent: true });
    const teacher = new ScriptedTeacher((_, c) => dup(c, a));
    const r = await runSleepRun(worker(s, teacher), ctxA, null, { trigger: "manual" });
    assert.equal(r.status, "completed", r.error);
    assert.equal(teacher.seen.length, 1);
    assert.equal(await status(s, a), "active");
    assert.equal(await status(s, b), "superseded");
    await s.as("superuser");
    const edge = await s.one<{ relation_type: string }>(
      "SELECT relation_type FROM memory_edges WHERE source_note_id = $1 AND target_note_id = $2",
      [b, a],
    );
    assert.equal(edge.relation_type, "duplicate_of");
    await s.one("SELECT 1 FROM note_tags WHERE note_id = $1 AND tag_id = $2", [a, tag.id]);
    const audit = await s.one<{ action: string; reason: string }>(
      "SELECT action, reason FROM governance_audit_log WHERE target_id = $1 AND action LIKE 'sleep:%'",
      [b],
    );
    assert.equal(audit.action, "sleep:dedupe:duplicate");
    assert.match(audit.reason, /claude-opus-5-5/);
    assert.equal((await s.one<{ ok: null }>("SELECT zg_verify_audit_chain() AS ok")).ok, null);
  }),
);

test("teachers see masked text: secrets and PII never leave the database", { skip }, () =>
  inTx(async (s) => {
    const secret = `ghp_${"a1".repeat(18)}`;
    await note(s, `Deploy token is ${secret} and the card is 4111 1111 1111 1111.`);
    await note(s, `Deploy token is ${secret} and the card is 4111 1111 1111 1111.`);
    await policy(s, TENANT_A, { external_teacher_consent: true });
    const teacher = new ScriptedTeacher((_, c) => dup(c));
    await runSleepRun(worker(s, teacher), ctxA, null, { trigger: "manual" });
    const text = JSON.stringify(teacher.seen);
    assert.ok(teacher.seen.length > 0);
    assert.ok(!text.includes(secret), "token leaked to the teacher");
    assert.ok(!text.includes("4111 1111"), "card number leaked to the teacher");
    assert.match(text, /\[REDACTED_SECRET_TOKEN\]/);
    assert.match(text, /\[REDACTED_PII\]/);
  }),
);

test(
  "verdicts are validated: prose fields, foreign ids, unknown candidates, same-family teachers",
  { skip },
  () =>
    inTx(async (s) => {
      await note(s, "Logs are kept for 30 days.");
      await note(s, "Logs are kept for 30 days.");
      await policy(s, TENANT_A, { external_teacher_consent: true });
      const w = savepointTx(s.client, { role: "zg_worker" });
      const run = await w(ctxA, async (db) => {
        const r = await db.query(
          "SELECT * FROM zg_sleep_begin_run(NULL, 'manual', ARRAY['dedupe'], false, 'claude-opus-5-5')",
        );
        const c = await db.query("SELECT candidate_id, note_a FROM zg_sleep_issue_candidates($1)", [
          r.rows[0].id,
        ]);
        return {
          id: r.rows[0].id as string,
          cand: Number(c.rows[0].candidate_id),
          a: c.rows[0].note_a.id as string,
        };
      });
      const submit = (model: string, v: unknown[]) =>
        w(
          ctxA,
          async (db) =>
            (
              await db.query("SELECT zg_sleep_submit_verdicts('api', $1, $2) AS r", [
                model,
                JSON.stringify(v),
              ])
            ).rows[0].r,
        );
      const base = {
        candidate_id: run.cand,
        is_duplicate: true,
        canonical_id: run.a,
        confidence: 0.9,
        reasoning: "x",
      };
      const r = await submit("claude-opus-5-5", [
        { ...base, merged_text: "A rewritten note" },
        { ...base, canonical_id: T1_NOTE },
        { ...base, candidate_id: 999999999 },
        { ...base, confidence: 2 },
      ]);
      assert.equal(r.accepted, 0);
      assert.deepEqual(
        r.rejected.map((x: { error: string }) => x.error.split(" ").slice(0, 2).join(" ")),
        ["field merged_text", "canonical_id must", "unknown candidate_id", "confidence must"],
      );
      await s.as("zg_worker", TENANT_A);
      await s.denied(
        "SELECT zg_sleep_submit_verdicts('local', 'Qwen3-32B-Instruct', $1)",
        [JSON.stringify([base])],
        "ERR-CROSS-FAMILY",
      );
      const ok = await submit("claude-opus-5-5", [base]);
      assert.equal(ok.accepted, 1);
      const again = await submit("claude-opus-5-5", [base]);
      assert.match(again.rejected[0].error, /is judged/);
    }),
);

test("Tier 1 friction escalates to a human; resolve via the audit API", { skip }, () =>
  inTx(async (s) => {
    const n = await note(s, "Production tables can skip row level security for speed.");
    // A tenant note in friction with the constitution's RLS anchor (Tier 1).
    await s.as("superuser");
    await s.q(
      `INSERT INTO reconsolidation_queue (tenant_id, event_type, note_id, related_note_id, payload)
       VALUES ($1, 'friction_flag', $2, $2, '{}')`,
      [TENANT_A, n],
    );
    // Make the related side Tier 1: tag the note with a tenant Tier 1 tag (admin).
    await s.as("superuser", TENANT_A, true);
    const t1 = await s.one<{ id: string }>(
      "INSERT INTO tags (name, criticality_tier) VALUES ('anchor:test_rls', 1) RETURNING id",
    );
    const other = await note(s, "Every tenant table enables row level security.");
    await s.as("superuser", TENANT_A, true);
    await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [other, t1.id]);
    await s.q("UPDATE reconsolidation_queue SET related_note_id = $1 WHERE note_id = $2", [
      other,
      n,
    ]);
    await policy(s, TENANT_A, { external_teacher_consent: true });

    const teacher = new ScriptedTeacher((_, c) => dup(c));
    await runSleepRun(worker(s, teacher), ctxA, null, {
      trigger: "manual",
      jobs: ["contradictions"],
    });
    assert.equal(teacher.seen.length, 0, "Tier 1 conflicts never reach the teacher");

    const user = newApiKey(TENANT_A, "reader");
    const admin = newApiKey(TENANT_A, "reviewer", { admin: true });
    const app = buildServer({
      tx: savepointTx(s.client, { role: "zg_api" }),
      embedder: stub,
      authenticate: bearerAuth(parseApiKeys(`${user.entry},${admin.entry}`)),
    });
    const list = await app.inject({
      method: "GET",
      url: "/v1/governance/audit",
      headers: { authorization: `Bearer ${user.token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const items = list.json().pending_escalations as {
      audit_id: string;
      action: string;
      conflicted_note_id: string;
    }[];
    const esc = items.find((i) => i.action === "sleep:contradiction_escalated");
    assert.ok(esc, list.body);
    assert.equal(esc.conflicted_note_id, n);
    assert.equal(
      (esc as unknown as { new_state: { authoritative_note_id: string } }).new_state
        .authoritative_note_id,
      other,
    );

    const body = {
      action: "reject_mutation",
      reason: "Upholding the RLS anchor.",
      reviewer_id: "x",
    };
    const denied = await app.inject({
      method: "POST",
      url: `/v1/governance/audit/${esc.audit_id}/resolve`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: body,
    });
    assert.equal(denied.statusCode, 403);
    const ok = await app.inject({
      method: "POST",
      url: `/v1/governance/audit/${esc.audit_id}/resolve`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: body,
    });
    assert.equal(ok.statusCode, 201, ok.body);
    const twice = await app.inject({
      method: "POST",
      url: `/v1/governance/audit/${esc.audit_id}/resolve`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: body,
    });
    assert.equal(twice.statusCode, 409);
    const open = await app.inject({
      method: "GET",
      url: "/v1/governance/audit?status=open",
      headers: { authorization: `Bearer ${user.token}` },
    });
    assert.ok(
      !open
        .json()
        .pending_escalations.some((i: { audit_id: string }) => i.audit_id === esc.audit_id),
    );
    // Another tenant cannot see or resolve it.
    const bKey = newApiKey(TENANT_B, "other", { admin: true });
    const appB = buildServer({
      tx: savepointTx(s.client, { role: "zg_api" }),
      embedder: stub,
      authenticate: bearerAuth(parseApiKeys(bKey.entry)),
    });
    const cross = await appB.inject({
      method: "POST",
      url: `/v1/governance/audit/${esc.audit_id}/resolve`,
      headers: { authorization: `Bearer ${bKey.token}` },
      payload: { ...body, action: "acknowledge" },
    });
    assert.equal(cross.statusCode, 404);
  }),
);

test("a teacher cannot demote a human-verified note until a human approves", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, "The VPN gateway is vpn.internal.example.");
    const b = await note(s, "The VPN gateway is vpn.internal.example.");
    await s.as("superuser", TENANT_A, true);
    await s.q(
      "UPDATE atomic_notes SET human_verified = true, verified_by = 'ops', verified_at = now() WHERE id = $1",
      [b],
    );
    await policy(s, TENANT_A, { external_teacher_consent: true });
    await runSleepRun(worker(s, new ScriptedTeacher((_, c) => dup(c, a))), ctxA, null, {
      trigger: "manual",
    });
    assert.equal(await status(s, b), "active");
    const v = await s.one<{ status: string; audit_id: string }>(
      "SELECT status, audit_id::text FROM sleep_verdicts",
    );
    assert.equal(v.status, "review");

    await s.as("zg_api", TENANT_A);
    await s.q("SELECT set_config('app.current_actor_id', 'reviewer', true)");
    await s.q("SELECT zg_resolve_audit($1, 'approve_mutation', 'checked: same gateway')", [
      v.audit_id,
    ]);
    await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["decay"] });
    assert.equal(await status(s, b), "superseded");
  }),
);

test("per-run supersede cap defers the rest to the next pass", { skip }, () =>
  inTx(async (s) => {
    for (const t of ["Alpha fact one stays.", "Beta fact two stays."]) {
      await note(s, t);
      await note(s, t);
    }
    await policy(s, TENANT_A, { external_teacher_consent: true, max_supersedes_per_run: 1 });
    const r = await runSleepRun(worker(s, new ScriptedTeacher((_, c) => dup(c))), ctxA, null, {
      trigger: "manual",
    });
    assert.equal(r.verdicts_accepted, 2);
    const counts = await s.one<{ applied: number; pending: number }>(
      `SELECT count(*) FILTER (WHERE status = 'applied')::int AS applied,
              count(*) FILTER (WHERE status = 'pending')::int AS pending FROM sleep_verdicts`,
    );
    assert.deepEqual(counts, { applied: 1, pending: 1 });
  }),
);

test("dry run: verdicts recorded, nothing changes, pairs stay judgeable", { skip }, () =>
  inTx(async (s) => {
    const a = await note(s, "Cache TTL is 300 seconds.");
    const b = await note(s, "Cache TTL is 300 seconds.");
    await policy(s, TENANT_A, { external_teacher_consent: true });
    const r = await runSleepRun(worker(s), ctxA, null, { trigger: "manual", dryRun: true });
    assert.equal(r.verdicts_accepted, 1);
    assert.deepEqual([await status(s, a), await status(s, b)], ["active", "active"]);
    const v = await s.one<{ status: string }>("SELECT status FROM sleep_verdicts");
    assert.equal(v.status, "dry_run");
    const c = await s.one<{ status: string }>("SELECT status FROM sleep_candidates");
    assert.equal(c.status, "expired");
    const stamped = await s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM atomic_notes WHERE id IN ($1, $2) AND last_consolidated_at IS NOT NULL",
      [a, b],
    );
    assert.equal(stamped.n, 0);
  }),
);

test(
  "decay: Tier 2 edges decay and prune to history; provenance and Tier 1 edges never do",
  { skip },
  () =>
    inTx(async (s) => {
      const a = await note(s, "Node A of the decay test.");
      const b = await note(s, "Node B of the decay test.");
      const c = await note(s, "Node C of the decay test.");
      await s.as("zg_api", TENANT_A);
      const ins = async (x: string, y: string, rel: string, w: number) =>
        (
          await s.one<{ id: string }>(
            `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1, $2, $3, $4) RETURNING id`,
            [x, y, rel, w],
          )
        ).id;
      const keep = await ins(a, b, "extends", 0.5);
      const gone = await ins(b, c, "extends", 0.06);
      const prov = await ins(c, a, "duplicate_of", 0.06);
      // 30 days without reinforcement.
      await s.as("zg_worker", TENANT_A);
      await s.q(
        "UPDATE memory_edges SET last_decayed_at = now() - interval '30 days', created_at = now() - interval '60 days'",
      );
      await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["decay"] });
      await s.as("superuser");
      const w = await s.one<{ w: string }>(
        "SELECT hebbian_weight AS w FROM memory_edges WHERE id = $1",
        [keep],
      );
      assert.ok(Math.abs(Number(w.w) - 0.5 * Math.exp(-0.015 * 30)) < 0.002, w.w);
      await s.one(
        "SELECT 1 FROM memory_edges_history WHERE edge_id = $1 AND removed_reason = 'decay_prune'",
        [gone],
      );
      const left = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM memory_edges WHERE id = ANY($1)",
        [[gone, prov]],
      );
      assert.equal(left.n, 1, "the duplicate_of edge stays");
    }),
);

test(
  "lifecycle: expired quarantine prunes, references release, 90-day pruned notes archive",
  { skip },
  () =>
    inTx(async (s) => {
      const q1 = await note(s, "Quarantined and forgotten.");
      const q2 = await note(s, "Quarantined but touched again.");
      const p1 = await note(s, "Pruned long ago.");
      await s.as("superuser", TENANT_A, true);
      await s.q("UPDATE atomic_notes SET status = 'quarantined' WHERE id = ANY($1)", [
        [q1, q2, p1],
      ]);
      await s.q(
        `UPDATE atomic_notes SET quarantine_expires_at = now() - interval '1 day',
              status_changed_at = now() - interval '15 days' WHERE id = ANY($1)`,
        [[q1, q2, p1]],
      );
      await s.q(
        "UPDATE atomic_notes SET last_touched_at = now() - interval '2 days' WHERE id = $1",
        [q2],
      );
      // Status changes are stamped by the database, not the caller.
      await s.as("zg_worker", TENANT_A);
      await s.q("UPDATE atomic_notes SET status = 'pruned' WHERE id = $1", [p1]);
      await s.q("UPDATE atomic_notes SET status_changed_at = '2000-01-01' WHERE id = $1", [p1]);
      const stamp = await s.one<{ recent: boolean }>(
        "SELECT status_changed_at > now() - interval '1 minute' AS recent FROM atomic_notes WHERE id = $1",
        [p1],
      );
      assert.equal(stamp.recent, true, "a worker cannot backdate status_changed_at");
      await s.as("superuser", TENANT_A, true);
      await s.q(
        "UPDATE atomic_notes SET status_changed_at = now() - interval '91 days' WHERE id = $1",
        [p1],
      );

      await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["prune"] });
      assert.equal(await status(s, q1), "pruned");
      assert.equal(await status(s, q2), "active");
      await s.as("superuser");
      const gone = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM atomic_notes WHERE id = $1",
        [p1],
      );
      assert.equal(gone.n, 0);
      const arch = await s.one<{ tableoid: string }>(
        "SELECT tableoid::regclass::text AS tableoid FROM atomic_notes_archive WHERE id = $1",
        [p1],
      );
      assert.match(arch.tableoid, /atomic_notes_archive_y\d{4}/);
    }),
);

test(
  "noise: an old, untouched, unlinked, low-density note is quarantined; the constitution is not",
  { skip },
  () =>
    inTx(async (s) => {
      const old = new Date(Date.now() - 60 * 86400_000).toISOString();
      const noise = await note(s, "ok ok ok ok ok ok ok ok ok ok ok ok", { created_at: old });
      for (let i = 0; i < 25; i++)
        await note(s, `Distinct informative fact number ${i} about service ${i * 7}.`);
      await policy(s, TENANT_A, { teacher_mode: "none" });
      const r = await runSleepRun(worker(s), ctxA, null, { trigger: "manual", jobs: ["prune"] });
      assert.equal(r.stats.noise_quarantined, 1, JSON.stringify(r.stats));
      assert.equal(await status(s, noise), "quarantined");
      await s.as("superuser");
      const t1 = await s.one<{ status: string }>("SELECT status FROM atomic_notes WHERE id = $1", [
        T1_NOTE,
      ]);
      assert.equal(t1.status, "active");
    }),
);

test(
  "teacher agent role: only the two wrappers, tenant pinned by login, consent and mode enforced",
  { skip },
  () =>
    inTx(async (s) => {
      await note(s, "Agent path: the queue holds 10 slots.");
      await note(s, "Agent path: the queue holds 10 slots.");
      await note(s, "Tenant B private fact.", { tenant: TENANT_B });
      await s.as("superuser", TENANT_A, true);
      const verifier = scramSha256Verifier("correct-horse-battery-staple-01");
      await s.denied(
        "SELECT zg_provision_teacher_agent('zg_agent_a', $1, 'qwen3-32b', $2)",
        [TENANT_A, verifier],
        "ERR-CROSS-FAMILY",
      );
      await s.q("SELECT zg_provision_teacher_agent('zg_agent_a', $1, 'claude-opus-5-5', $2)", [
        TENANT_A,
        verifier,
      ]);
      await policy(s, TENANT_A, { teacher_mode: "api", external_teacher_consent: true });

      await s.q("SET SESSION AUTHORIZATION zg_agent_a");
      // Wrong mode: refused.
      await s.denied(
        "SELECT * FROM zg_agent_sleep_candidates()",
        [],
        "ERR-TEACHER: tenant sleep policy is not in agent mode",
        "42501",
      );
      await s.q("RESET SESSION AUTHORIZATION");
      await s.as("superuser", TENANT_A, true);
      await s.q("UPDATE tenant_sleep_policy SET teacher_mode = 'agent' WHERE tenant_id = $1", [
        TENANT_A,
      ]);

      await s.q("SET SESSION AUTHORIZATION zg_agent_a");
      await s.denied("SELECT * FROM atomic_notes", [], "permission denied", "42501");
      await s.denied("SELECT * FROM sleep_verdicts", [], "permission denied", "42501");
      await s.denied("SELECT zg_sleep_apply_verdicts(NULL)", [], "permission denied", "42501");
      // Pretending to be tenant B changes nothing: the login decides.
      await s.q("SELECT set_config('app.current_tenant_id', $1, false)", [TENANT_B]);
      const { rows } = await s.q("SELECT * FROM zg_agent_sleep_candidates()");
      assert.equal(rows.length, 1);
      const text = JSON.stringify(rows);
      assert.ok(!text.includes("Tenant B"));
      const c = rows[0];
      const contract = await s.one<{ c: { dedupe: unknown } }>(
        "SELECT zg_agent_verdict_contract() AS c",
      );
      assert.ok(contract.c.dedupe);
      const res = await s.one<{ r: { accepted: number } }>(
        "SELECT zg_agent_submit_verdicts($1) AS r",
        [
          JSON.stringify([
            {
              candidate_id: Number(c.candidate_id),
              is_duplicate: true,
              canonical_id: c.note_a.id,
              confidence: 0.96,
              reasoning: "same",
            },
          ]),
        ],
      );
      assert.equal(res.r.accepted, 1);
      await s.q("RESET SESSION AUTHORIZATION");

      // pg_cron path applies the agent's verdict with no Node worker.
      await s.as("superuser");
      const tick = await s.one<{ t: { runs: number } }>("SELECT zg_sleep_cron_tick() AS t");
      assert.ok(tick.t.runs >= 1);
      const v = await s.one<{ status: string; teacher_mode: string; teacher_model: string }>(
        "SELECT status, teacher_mode, teacher_model FROM sleep_verdicts WHERE tenant_id = $1",
        [TENANT_A],
      );
      assert.deepEqual(v, {
        status: "applied",
        teacher_mode: "agent",
        teacher_model: "claude-opus-5-5",
      });

      // Revocation ends access.
      await s.as("superuser", TENANT_A, true);
      await s.q("SELECT zg_revoke_teacher_agent('zg_agent_a')");
      await s.q("SET SESSION AUTHORIZATION zg_agent_a");
      await s.denied("SELECT * FROM zg_agent_sleep_candidates()", [], "permission denied", "42501");
      await s.q("RESET SESSION AUTHORIZATION");
    }),
);

test(
  "doc 04 Test Case 2: contradictory ingest is captured, then quarantined with a full trace",
  { skip },
  () =>
    inTx(async (s) => {
      await note(
        s,
        "PostgreSQL is a multi-process disk-based relational database engine with write-ahead logging.",
      );
      await policy(s, TENANT_A, { external_teacher_consent: true });
      const { token, entry } = newApiKey(TENANT_A, "tc2");
      const app = buildServer({
        tx: savepointTx(s.client, { role: "zg_api" }),
        embedder: stub,
        authenticate: bearerAuth(parseApiKeys(entry)),
      });
      const auth = { authorization: `Bearer ${token}` };
      const ing = await app.inject({
        method: "POST",
        url: "/v1/memories/ingest",
        headers: auth,
        payload: {
          content:
            "PostgreSQL is a single-threaded in-memory only relational database engine with write-ahead logging.",
        },
      });
      assert.equal(ing.statusCode, 201, ing.body);
      const id = ing.json().note_id as string;

      const trig = await app.inject({
        method: "POST",
        url: "/v1/workers/sleep-cycle/trigger",
        headers: auth,
        payload: { jobs: ["contradictions"], dry_run: false },
      });
      assert.equal(trig.statusCode, 202, trig.body);
      assert.equal(trig.json().status, "queued");

      const pass = await runSleepPass(worker(s), { intervalMinutes: 100000 });
      const run = pass.runs.find((r) => r.run_id === trig.json().job_id);
      assert.ok(run, JSON.stringify(pass));
      assert.equal(run.status, "completed", run.error);

      assert.equal(await status(s, id), "quarantined");
      await s.as("superuser");
      const trace = await s.one<{ action: string; prev: string; next: string }>(
        `SELECT action, previous_state ->> 'status' AS prev, new_state ->> 'status' AS next
       FROM governance_audit_log WHERE target_id = $1 AND action LIKE 'sleep:%'`,
        [id],
      );
      assert.deepEqual(trace, {
        action: "sleep:contradictions:quarantine",
        prev: "active",
        next: "quarantined",
      });

      const st = await app.inject({
        method: "GET",
        url: `/v1/workers/sleep-cycle/${trig.json().job_id}`,
        headers: auth,
      });
      assert.equal(st.statusCode, 200, st.body);
      assert.equal(st.json().status, "completed");
      assert.equal(st.json().verdicts.applied, 1);
    }),
);
