import assert from "node:assert/strict";
import { test } from "node:test";
import { inTx, newNote, SYSTEM_TENANT, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const count = async (s: { one: (q: string) => Promise<{ n: string }> }, sql: string) =>
  Number((await s.one(`SELECT count(*) AS n FROM ${sql}`)).n);

test("default deny: no tenant set means no rows and no writes", { skip }, () =>
  inTx(async (s) => {
    await s.as("zg_api", null);
    for (const t of ["atomic_notes", "tags", "note_tags", "memory_edges", "governance_audit_log"]) {
      assert.equal(await count(s, t), 0, t);
    }
    await s.denied(
      "INSERT INTO atomic_notes (content) VALUES ('x')",
      [],
      "new row violates row-level security",
      "42501",
    );
  }),
);

test("cross-tenant SELECT returns 0 rows; writes across tenants are refused", { skip }, () =>
  inTx(async (s) => {
    const a = await newNote(s, TENANT_A, "tenant A secret");
    await s.as("zg_api", TENANT_B);
    assert.equal(await count(s, `atomic_notes WHERE id = '${a}'`), 0);
    assert.equal(await count(s, `atomic_notes WHERE tenant_id = '${TENANT_A}'`), 0);
    assert.equal(await count(s, `atomic_notes WHERE tenant_id = '${SYSTEM_TENANT}'`), 19);

    const upd = await s.q("UPDATE atomic_notes SET summary = 'x' WHERE id = $1", [a]);
    assert.equal(upd.rowCount, 0);
    await s.denied(
      "INSERT INTO atomic_notes (tenant_id, content) VALUES ($1, 'planted')",
      [TENANT_A],
      "new row violates row-level security",
      "42501",
    );
  }),
);

test("only admins write the system tenant", { skip }, () =>
  inTx(async (s) => {
    await s.as("zg_api", SYSTEM_TENANT, true);
    await s.denied(
      "INSERT INTO atomic_notes (content) VALUES ('fake constitution')",
      [],
      "new row violates row-level security",
      "42501",
    );
    await s.as("zg_admin", SYSTEM_TENANT, true);
    await s.q("INSERT INTO atomic_notes (content) VALUES ('admin note')");
  }),
);

test("edges and tag links cannot join two tenants", { skip }, () =>
  inTx(async (s) => {
    const a = await newNote(s, TENANT_A);
    const b = await newNote(s, TENANT_B);
    await s.as("superuser");
    await s.denied(
      "INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type) VALUES ($1, $2, $3, 'extends')",
      [TENANT_A, a, b],
      'insert or update on table "memory_edges" violates foreign key constraint',
      "23503",
    );
    await s.as("zg_api", TENANT_B);
    const tagB = await s.one<{ id: string }>(
      "INSERT INTO tags (name) VALUES ('topic:b-only') RETURNING id",
    );
    await s.as("zg_api", TENANT_A);
    await s.denied(
      "INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)",
      [a, tagB.id],
      "ERR-TENANT",
    );
    // Constitution tags are shared, and Tier 2 links need no admin.
    const a2 = await newNote(s, TENANT_A, "second");
    await s.as("zg_api", TENANT_A);
    await s.q(
      "INSERT INTO memory_edges (source_note_id, target_note_id, relation_type) VALUES ($1, $2, 'topical_association')",
      [a, a2],
    );
    await s.denied(
      "INSERT INTO memory_edges (source_note_id, target_note_id, relation_type) VALUES ($1, $1, 'extends')",
      [a],
      'new row for relation "memory_edges" violates check constraint "chk_no_self_loops"',
      "23514",
    );
  }),
);

test("audit rows are private to their tenant", { skip }, () =>
  inTx(async (s) => {
    await s.as("zg_api", TENANT_A);
    await s.q(
      "INSERT INTO governance_audit_log (action, target_table, target_id) VALUES ('post_check_veto', 'atomic_notes', gen_random_uuid())",
    );
    assert.equal(await count(s, "governance_audit_log WHERE action = 'post_check_veto'"), 1);
    await s.as("zg_api", TENANT_B);
    assert.equal(await count(s, "governance_audit_log WHERE action = 'post_check_veto'"), 0);
  }),
);
