import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { merkleRoot } from "@zgres/core";
import {
  createAuditCheckpoint,
  getGovernanceHealth,
  poolTx,
  verifyAuditWithCheckpoints,
} from "@zgres/store";
import pg from "pg";
import { inTx, newNote, skip, TENANT_A, url } from "./helpers.ts";

test("SQL zg_merkle_root matches TypeScript RFC 9162 merkleRoot byte-for-byte", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    for (const n of [0, 1, 2, 3, 4, 5, 7, 8, 13]) {
      const leaves = Array.from({ length: n }, (_, i) =>
        createHash("sha256").update(`parity-leaf-${n}-${i}`).digest(),
      );
      const expected = merkleRoot(leaves);
      const { rows } = await s.q<{ root: Buffer }>("SELECT zg_merkle_root($1::bytea[]) AS root", [
        leaves,
      ]);
      assert.equal(
        rows[0]?.root.toString("hex"),
        expected.toString("hex"),
        `RFC 9162 root mismatch at n=${n}`,
      );
    }
  }),
);

test(
  "Merkle checkpoints are append-only, idempotent, role-gated, and verify consistency",
  { skip },
  () =>
    inTx(async (s) => {
      // Create initial checkpoint as zg_worker
      await s.as("zg_worker", TENANT_A);
      const cp1 = await s.one<{ id: string; tree_size: string; root_hash: Buffer }>(
        "SELECT id::text, tree_size::text, root_hash FROM zg_create_audit_checkpoint('zg-worker')",
      );
      assert.ok(Number(cp1.tree_size) > 0);

      // Idempotent when no new audit rows exist
      const cp1Dup = await s.one<{ id: string }>(
        "SELECT id::text FROM zg_create_audit_checkpoint('zg-worker')",
      );
      assert.equal(cp1Dup.id, cp1.id);

      // zg_api cannot create checkpoints, but can read them
      await s.as("zg_api", TENANT_A);
      await s.denied(
        "SELECT * FROM zg_create_audit_checkpoint('zg-api')",
        [],
        "permission denied",
        "42501",
      );
      const visible = await s.one<{ cnt: string }>(
        "SELECT count(*)::text AS cnt FROM governance_audit_checkpoints",
      );
      assert.ok(Number(visible.cnt) >= 1);

      // Append an audit row and create a second checkpoint
      const note = await newNote(s, TENANT_A);
      await s.as("zg_api", TENANT_A);
      await s.q(
        "INSERT INTO governance_audit_log (action, target_table, target_id, reason) VALUES ('m8:checkpoint_test', 'atomic_notes', $1, 'm8 test')",
        [note],
      );
      await s.as("zg_worker", TENANT_A);
      const cp2 = await s.one<{ id: string; tree_size: string }>(
        "SELECT id::text, tree_size::text FROM zg_create_audit_checkpoint('zg-worker')",
      );
      assert.notEqual(cp2.id, cp1.id);
      assert.ok(Number(cp2.tree_size) > Number(cp1.tree_size));

      // Append-only triggers block UPDATE, DELETE, and TRUNCATE even for superuser
      await s.as("superuser");
      await s.denied(
        "UPDATE governance_audit_checkpoints SET created_by = 'tampered' WHERE id = $1",
        [cp1.id],
        "ERR-AUDIT-APPEND-ONLY",
      );
      await s.denied(
        "DELETE FROM governance_audit_checkpoints WHERE id = $1",
        [cp1.id],
        "ERR-AUDIT-APPEND-ONLY",
      );
      await s.denied("TRUNCATE governance_audit_checkpoints", [], "ERR-AUDIT-APPEND-ONLY");
    }),
);

test("verifyAuditWithCheckpoints and getGovernanceHealth work end-to-end", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const tx = poolTx(pool);
    const cp = await createAuditCheckpoint(tx, { actor: "m8-test" });
    assert.ok(cp.tree_size > 0);
    const verified = await verifyAuditWithCheckpoints(tx, { actor: "m8-test" });
    assert.equal(verified.ok, true);
    assert.equal(verified.chain_ok, true);
    assert.equal(verified.consistency_ok, true);
    assert.ok(verified.checkpoints_checked >= 1);

    const health = await getGovernanceHealth(tx, {
      tenant: TENANT_A,
      actor: "m8-test",
      role: "zg_api",
    });
    assert.equal(health.tenant_id, TENANT_A);
    assert.ok(health.audit.latest_checkpoint !== null);
  } finally {
    await pool.end();
  }
});

test("M8 security review: every tenant-owned table in public enforces RLS", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    // Any non-partition table in public with a tenant_id column must have RLS enabled.
    const { rows } = await s.q<{ tablename: string }>(
      `SELECT c.relname AS tablename
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind IN ('r', 'p')
           AND NOT c.relispartition
           AND EXISTS (
             SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
           )
           AND NOT c.relrowsecurity
         ORDER BY 1`,
    );
    assert.deepEqual(
      rows,
      [],
      `Tenant-owned tables missing RLS: ${rows.map((r) => r.tablename).join(", ")}`,
    );
    // Child partitions of RLS-protected tables must never be directly selectable by app roles.
    const { rows: exposedPartitions } = await s.q<{ tablename: string; role: string }>(
      `SELECT c.relname AS tablename, r.rolname AS role
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN (VALUES ('zg_api'), ('zg_worker')) AS r(rolname)
       WHERE n.nspname = 'public'
         AND c.relispartition
         AND has_table_privilege(r.rolname, c.oid, 'SELECT')
       ORDER BY 1, 2`,
    );
    assert.deepEqual(
      exposedPartitions,
      [],
      `App roles have direct SELECT on child partitions: ${JSON.stringify(exposedPartitions)}`,
    );
  }),
);

test(
  "M8 security review: app roles cannot self-escalate, mutate audit tables, or bypass search_path",
  { skip },
  () =>
    inTx(async (s) => {
      await s.as("superuser");
      // Every non-trigger SECURITY DEFINER function in public must pin search_path.
      const { rows: unpinned } = await s.q<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.prosecdef
           AND p.prorettype <> 'trigger'::regtype
           AND NOT EXISTS (
             SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) cfg
             WHERE cfg LIKE 'search_path=%'
           )
         ORDER BY 1`,
      );
      assert.deepEqual(
        unpinned,
        [],
        `SECURITY DEFINER functions without pinned search_path: ${unpinned.map((r) => r.fn).join(", ")}`,
      );

      // zg_api and zg_worker can never elevate via governance_override GUC.
      for (const role of ["zg_api", "zg_worker"]) {
        await s.as(role, TENANT_A, true);
        const r = await s.one<{ is_admin: boolean }>("SELECT zg_is_admin() AS is_admin");
        assert.equal(r.is_admin, false, `${role} must never pass zg_is_admin()`);
      }

      // Neither zg_api nor zg_worker has UPDATE/DELETE/TRUNCATE on audit tables.
      await s.as("superuser");
      for (const role of ["zg_api", "zg_worker"]) {
        for (const tbl of ["governance_audit_log", "governance_audit_checkpoints"]) {
          for (const priv of ["UPDATE", "DELETE", "TRUNCATE"]) {
            const p = await s.one<{ has: boolean }>(
              "SELECT has_table_privilege($1, $2, $3) AS has",
              [role, tbl, priv],
            );
            assert.equal(p.has, false, `${role} must not have ${priv} on ${tbl}`);
          }
        }
      }
    }),
);
