import assert from "node:assert/strict";
import { test } from "node:test";
import { inTx, newNote, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const FORGE = `SELECT zg_audit_override('forged', $1, 'atomic_notes', $2, 'UPDATE', NULL, NULL, 'forged')`;

test(
  "no SECURITY DEFINER function (other than trigger functions) is executable by PUBLIC",
  { skip },
  () =>
    inTx(async (s) => {
      await s.as("superuser");
      const { rows } = await s.q(`
      SELECT p.oid::regprocedure::text AS fn
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
        AND p.prorettype <> 'trigger'::regtype
        AND has_function_privilege('public', p.oid, 'EXECUTE')
      ORDER BY 1`);
      assert.deepEqual(rows, [], `PUBLIC can execute: ${rows.map((r) => r.fn).join(", ")}`);
    }),
);

test("app roles cannot forge override audit rows or call internal helpers", { skip }, () =>
  inTx(async (s) => {
    const note = await newNote(s, TENANT_A);
    for (const role of ["zg_api", "zg_worker"]) {
      await s.as(role, TENANT_A);
      await s.denied(
        FORGE,
        [TENANT_B, note],
        "permission denied for function zg_audit_override",
        "42501",
      );
      await s.denied("SELECT zg_sync_effective_tier($1)", [note], "permission denied", "42501");
      await s.denied("SELECT zg_audit_head()", [], "permission denied", "42501");
    }
    // Even an admin session cannot write an override row outside a guard trigger.
    await s.as("zg_admin", TENANT_A, true);
    await s.denied(FORGE, [TENANT_B, note], "zg_audit_override is internal", "42501");
    await s.as("superuser");
    const forged = await s.one(
      "SELECT count(*)::int AS n FROM governance_audit_log WHERE actor = 'forged'",
    );
    assert.equal(forged.n, 0);
  }),
);

test("guard paths still work after the lockdown", { skip }, () =>
  inTx(async (s) => {
    // App role: tag link syncs effective_tier and audit inserts still chain.
    const note = await newNote(s, TENANT_A);
    await s.as("zg_api", TENANT_A);
    const tag = await s.one<{ id: string }>(
      "INSERT INTO tags (name, criticality_tier) VALUES ('m2-lockdown', 2) RETURNING id",
    );
    await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [note, tag.id]);
    await s.q(
      "INSERT INTO governance_audit_log (action, target_table, target_id, reason) VALUES ('test:append', 'atomic_notes', $1, 'lockdown')",
      [note],
    );
    // Admin override still writes its audit row through the trigger.
    await s.as("zg_admin", TENANT_A, true);
    await s.q(
      "UPDATE atomic_notes SET human_verified = true, verified_by = 'admin', verified_at = now() WHERE id = $1",
      [note],
    );
    await s.as("superuser");
    const audit = await s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM governance_audit_log WHERE target_id = $1 AND action = 'governance_override:update'",
      [note],
    );
    assert.equal(audit.n, 1);
    const chain = await s.one<{ bad: string | null }>("SELECT zg_verify_audit_chain() AS bad");
    assert.equal(chain.bad, null);
  }),
);
