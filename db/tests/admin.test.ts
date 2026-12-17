// M6: the zg admin CLI commands (doc 05 §6 Procedures A to C) against the
// migration 0013 functions, as a human admin session and as everyone else.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AdminCtx,
  anchorPromote,
  auditList,
  auditResolve,
  auditVerify,
  axiomList,
  axiomUpsert,
  CliError,
  floorStatus,
  ingestParked,
  ingestRequeue,
  noteVerify,
  tagList,
  tagUnalias,
  validateRule,
  verdictApply,
  verdictList,
} from "@zgres/cli";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { runSleepRun, savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const stub = new StubEmbedder();

/** The connecting test user is a superuser; the admin session runs as zg_admin. */
const admin = (s: Session, actor = "ops-alice"): AdminCtx => ({
  tx: savepointTx(s.client),
  actor,
  role: "zg_admin",
});

async function note(s: Session, content: string, createdAt?: string): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", TENANT_A);
  return (
    await s.one<{ id: string }>(
      `INSERT INTO atomic_notes (content, embedding, created_at)
       VALUES ($1, $2::vector, coalesce($3::timestamptz, clock_timestamp())) RETURNING id`,
      [content, toVectorLiteral(v as number[]), createdAt ?? null],
    )
  ).id;
}

const EGRESS = {
  version: 1,
  description: "Outbound URLs must be on the allowlist.",
  check_type: "regex_deny",
  scope: "output",
  pattern: "(?i)https?://(?!(?:[a-z0-9-]+\\.)*example\\.org)[^\\s\"')]+",
  severity: "veto",
  on_match: "mask",
  mask: "[REDACTED_URL]",
  fallback_instruction: "[REDACTED_URL]",
};

test("rule validation catches what the database cannot", () => {
  assert.throws(() => validateRule({ ...EGRESS, pattern: "(?i)(unclosed" }, 0), /does not compile/);
  assert.throws(() => validateRule({ ...EGRESS, check_type: "semantic_veto" }, 0), /Tier 0/);
  assert.throws(() => validateRule({ ...EGRESS, severity: "friction" }, 0), /vetoes/);
  assert.throws(
    () => validateRule({ ...EGRESS, check_type: "structural_check", predicate: "made_up" }, 0),
    /predicate/,
  );
  assert.doesNotThrow(() => validateRule({ ...EGRESS, severity: "friction" }, 1));
});

test("Procedure B: add then amend a Tier 0 axiom, audited, chain intact", { skip }, () =>
  inTx(async (s) => {
    const a = admin(s);
    const added = await axiomUpsert(a, "axiom:enforce_egress_allowlist", EGRESS, "Egress control.");
    assert.equal(added?.action, "insert_tier_0_axiom");
    const same = await axiomUpsert(a, "axiom:enforce_egress_allowlist", EGRESS, "No-op.");
    assert.equal(same?.changed, false, "an identical rule changes nothing");
    const amended = await axiomUpsert(
      a,
      "axiom:enforce_egress_allowlist",
      {
        ...EGRESS,
        version: 2,
        mask: "[REDACTED_EGRESS]",
        fallback_instruction: "[REDACTED_EGRESS]",
      },
      "Clearer mask.",
    );
    assert.equal(amended?.action, "amend_tier_0_axiom");
    assert.ok((await axiomList(a)).some((t) => t.name === "axiom:enforce_egress_allowlist"));

    await s.as("superuser");
    const audit = await s.one<{ actions: string[] }>(
      `SELECT array_agg(action ORDER BY id) AS actions
       FROM governance_audit_log WHERE target_table = 'tags' AND actor = 'ops-alice'`,
    );
    assert.deepEqual(audit.actions, [
      "insert_tier_0_axiom",
      "governance_override:insert",
      "amend_tier_0_axiom",
      "governance_override:update",
    ]);
    assert.equal((await auditVerify(a)).intact, true);

    // Seed axioms can be amended only as Tier 0, never demoted through here.
    await assert.rejects(
      axiomUpsert(a, "anchor:not_an_axiom", EGRESS, "x"),
      /ERR-AXIOM: axiom names/,
    );
  }),
);

test("Procedure B refuses: no admin session, semantic rule, missing reason", { skip }, () =>
  inTx(async (s) => {
    await assert.rejects(axiomUpsert(admin(s), "axiom:x_rule", EGRESS, "  "), CliError);
    await assert.rejects(
      axiomUpsert(admin(s), "axiom:x_rule", { ...EGRESS, check_type: "semantic_veto" }, "x"),
      CliError,
    );
    // The SQL function holds the same line without the CLI in front of it.
    await s.as("superuser", "00000000-0000-0000-0000-000000000000", true);
    await s.denied(
      "SELECT zg_admin_upsert_axiom('axiom:x_rule', $1::jsonb, 'x')",
      [JSON.stringify({ ...EGRESS, check_type: "semantic_veto" })],
      "ERR-AXIOM: Tier 0 rules must be deterministic",
    );
    // App roles cannot call it at all; a zg_admin session without the override is refused.
    for (const role of ["zg_api", "zg_worker"]) {
      await s.as(role, "00000000-0000-0000-0000-000000000000");
      await s.denied(
        "SELECT zg_admin_upsert_axiom('axiom:x_rule', $1::jsonb, 'x')",
        [JSON.stringify(EGRESS)],
        "permission denied",
        "42501",
      );
    }
    await s.as("zg_admin", "00000000-0000-0000-0000-000000000000", false);
    await s.denied(
      "SELECT zg_admin_upsert_axiom('axiom:x_rule', $1::jsonb, 'x')",
      [JSON.stringify(EGRESS)],
      "ERR-NO-ESCALATION",
    );
  }),
);

test(
  "Procedure A: criteria enforced, then a corroborated note becomes a Tier 1 anchor",
  { skip },
  () =>
    inTx(async (s) => {
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
      const fact = await note(s, "Production indexes are always built CONCURRENTLY.", old);
      const young = await note(s, "A fresh fact with no history.");
      const a = admin(s);

      await assert.rejects(
        anchorPromote(a, TENANT_A, young, "anchor:young_fact", { reason: "try" }),
        /ERR-PROMOTE: promotion criteria not met: corroborations 0 < 3, age/,
      );
      for (const text of [
        "Index build A used CONCURRENTLY.",
        "Index build B too.",
        "Index build C too.",
      ]) {
        const ex = await note(s, text);
        await s.as("zg_api", TENANT_A);
        await s.q(
          `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type) VALUES ($1, $2, 'exemplifies')`,
          [ex, fact],
        );
      }
      const r = await anchorPromote(a, TENANT_A, fact, "anchor:postgres_index_concurrency", {
        rule: {
          version: 1,
          description: "Index DDL must use CONCURRENTLY.",
          check_type: "regex_deny",
          scope: "output",
          pattern: "(?i)create\\s+index\\s+(?!concurrently)",
          severity: "friction",
          fallback_instruction: "Production indexes must use CONCURRENTLY.",
        },
        reason: "Three corroborations, 40 days stable.",
      });
      assert.deepEqual(r?.criteria_overridden, []);
      await s.as("superuser");
      const n = await s.one<{
        effective_tier: number;
        human_verified: boolean;
        verified_by: string;
      }>("SELECT effective_tier, human_verified, verified_by FROM atomic_notes WHERE id = $1", [
        fact,
      ]);
      assert.deepEqual(n, { effective_tier: 1, human_verified: true, verified_by: "ops-alice" });

      // --force overrides the criteria but says so in the audit row.
      const forced = await anchorPromote(a, TENANT_A, young, "anchor:young_fact", {
        reason: "SME sign-off, urgent.",
        force: true,
      });
      assert.ok((forced?.criteria_overridden as string[]).length >= 2);
      await s.as("superuser");
      const au = await s.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM governance_audit_log
       WHERE action = 'promote_tier_1_anchor' AND new_state ? 'criteria_overridden'
         AND new_state -> 'criteria_overridden' <> 'null'::jsonb`,
      );
      assert.equal(au.n, 1);
    }),
);

test(
  "approved Tier 0/1 verdicts wait for zg verdicts apply; nothing else applies them",
  { skip },
  () =>
    inTx(async (s) => {
      const x = await note(s, "The staging cluster runs Postgres 16.");
      const y = await note(s, "The staging cluster runs Postgres 16.");
      await s.as("superuser", TENANT_A, true);
      await s.q(
        `INSERT INTO tenant_sleep_policy (tenant_id, teacher_mode, stage, external_teacher_consent,
         consent_recorded_by, consent_recorded_at)
       VALUES ($1, 'api', 'shadow', true, 'test-admin', now())`,
        [TENANT_A],
      );
      const worker = {
        tx: savepointTx(s.client, { role: "zg_worker" }),
        teachers: { api: new StubTeacher() },
      };
      const ctx = { tenant: TENANT_A, actor: "zg-worker" };
      await runSleepRun(worker, ctx, null, { trigger: "manual", jobs: ["dedupe"] });

      // Between judging and applying, one of the pair became a Tier 1 anchor.
      await s.as("superuser", TENANT_A, true);
      const t1 = await s.one<{ id: string }>(
        "INSERT INTO tags (name, criticality_tier) VALUES ('anchor:staging_pg', 1) RETURNING id",
      );
      await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [x, t1.id]);
      await s.q("SELECT zg_sleep_set_stage($1, 'supervised', 7)", [TENANT_A]);
      await runSleepRun(worker, ctx, null, { trigger: "manual", jobs: ["decay"] });

      const a = admin(s);
      const [esc] = await auditList(a, TENANT_A);
      assert.ok(esc && esc.action === "sleep:dedupe_review", JSON.stringify(esc));
      const [inReview] = await verdictList(a, TENANT_A, "review");
      assert.ok(inReview);
      await assert.rejects(
        verdictApply(a, TENANT_A, inReview.verdict_id, "too early"),
        /only approved verdicts/,
      );

      await auditResolve(
        a,
        TENANT_A,
        esc.audit_id,
        "approve_mutation",
        "Same fact, keep the anchor.",
      );
      // The automatic applier still leaves it alone.
      await runSleepRun(worker, ctx, null, { trigger: "manual", jobs: ["decay"] });
      const [approved] = await verdictList(a, TENANT_A);
      assert.equal(approved?.verdict_id, inReview.verdict_id);
      await s.as("superuser");
      const before = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM atomic_notes WHERE id IN ($1, $2) AND status = 'active'",
        [x, y],
      );
      assert.equal(before.n, 2);

      // A non-admin session cannot apply it.
      await s.as("zg_worker", TENANT_A);
      await s.denied(
        "SELECT zg_admin_apply_verdict($1, 'x')",
        [inReview.verdict_id],
        "permission denied",
        "42501",
      );

      const applied = await verdictApply(
        a,
        TENANT_A,
        inReview.verdict_id,
        "Approved under audit review.",
      );
      assert.equal(applied?.status, "applied");
      await s.as("superuser");
      const after = await s.one<{ statuses: string[] }>(
        "SELECT array_agg(status::text ORDER BY status) AS statuses FROM atomic_notes WHERE id IN ($1, $2)",
        [x, y],
      );
      assert.deepEqual(after.statuses, ["active", "superseded"]);
      const row = await s.one<{ actor: string; action: string }>(
        "SELECT actor, action FROM governance_audit_log WHERE id = $1",
        [applied?.audit_id],
      );
      assert.deepEqual(row, { actor: "ops-alice", action: "admin:sleep:dedupe:duplicate" });
      assert.equal((await auditVerify(a)).intact, true);
    }),
);

test("parked ingest jobs: listed and re-queued by an admin only", { skip }, () =>
  inTx(async (s) => {
    const n = await note(s, "An ingest that failed five times.");
    await s.as("superuser");
    await s.q(
      `INSERT INTO ingest_jobs (tenant_id, note_id, attempts, last_error, next_attempt_at)
       VALUES ($1, $2, 5, 'embedder down', 'infinity')`,
      [TENANT_A, n],
    );
    const a = admin(s);
    assert.equal((await ingestParked(a, TENANT_A)).length, 1);
    assert.deepEqual(await ingestRequeue(a, TENANT_A), { requeued: 1 });
    assert.equal((await ingestParked(a, TENANT_A)).length, 0);
    await s.as("superuser");
    const j = await s.one<{ attempts: number; due: boolean }>(
      "SELECT attempts, next_attempt_at <= clock_timestamp() AS due FROM ingest_jobs WHERE note_id = $1",
      [n],
    );
    assert.deepEqual(j, { attempts: 0, due: true });
    await s.as("zg_api", TENANT_A);
    await s.denied("SELECT zg_admin_requeue_ingest(NULL)", [], "permission denied", "42501");
  }),
);

test("zg note verify and zg floor status (M7 ground-truth floor)", { skip }, () =>
  inTx(async (s) => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await note(s, `Floor fact ${i} for the CLI.`));
    const a = admin(s);

    const before = await floorStatus(a, TENANT_A);
    assert.equal(before.clusters.length, 1);
    assert.equal(before.clusters[0]?.kind, "residual");
    assert.equal(before.clusters[0]?.paused, true);
    assert.equal(before.summary?.escalated, 0, "status never escalates");

    await assert.rejects(noteVerify(a, TENANT_A, ids[0] as string, {}), /--reason is required/);
    const r = await noteVerify(a, TENANT_A, ids[0] as string, { reason: "read it, it is right" });
    assert.equal(r?.changed, true);
    assert.equal(r?.verified_by, "ops-alice");
    const again = await noteVerify(a, TENANT_A, ids[0] as string, { reason: "twice" });
    assert.equal(again?.changed, false);

    const after = await floorStatus(a, TENANT_A);
    assert.equal(after.clusters[0]?.verified_notes, 1);
    assert.equal(after.clusters[0]?.paused, false, "1 of 6 = 16.7%, over the floor");

    const undo = await noteVerify(a, TENANT_A, ids[0] as string, { undo: true, reason: "wrong" });
    assert.equal(undo?.human_verified, false);
    await s.as("superuser");
    const audits = await s.one<{ actions: string[] }>(
      `SELECT array_agg(action ORDER BY id) AS actions FROM governance_audit_log
       WHERE target_id = $1 AND action LIKE '%verify_note'`,
      [ids[0]],
    );
    assert.deepEqual(audits.actions, ["verify_note", "unverify_note"]);
  }),
);

test("zg tag list and zg tag unalias (M7 tag hygiene)", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser", TENANT_A, true);
    const auth = await s.one<{ id: string }>(
      "INSERT INTO tags (name) VALUES ('auth') RETURNING id",
    );
    const author = await s.one<{ id: string }>(
      "INSERT INTO tags (name, canonical_tag_id, aliased_at) VALUES ('author', $1, now()) RETURNING id",
      [auth.id],
    );
    const a = admin(s);
    const list = await tagList(a, TENANT_A);
    assert.deepEqual(
      list.map((t) => [t.name, t.alias_of]),
      [["author", "auth"]],
    );
    await assert.rejects(tagUnalias(a, TENANT_A, author.id, {}), /--reason is required/);
    const r = await tagUnalias(a, TENANT_A, author.id, { reason: "author is a person" });
    assert.equal(r?.was_alias_of, auth.id);
    const after = await tagList(a, TENANT_A);
    assert.deepEqual(
      after.map((t) => [t.name, t.alias_of, t.alias_blocked]),
      [["author", null, true]],
    );
  }),
);
