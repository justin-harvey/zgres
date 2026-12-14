import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { inTx, type Session, skip, TENANT_A } from "./helpers.ts";

const seedFile = join(import.meta.dirname, "..", "migrations", "0007_seed_constitution.sql");

async function snapshot(s: Session) {
  return s.one(`SELECT
    (SELECT count(*) FROM tags WHERE criticality_tier = 0) AS t0_tags,
    (SELECT count(*) FROM tags WHERE criticality_tier = 1) AS t1_tags,
    (SELECT count(*) FROM atomic_notes WHERE id::text LIKE 'c0000000-%') AS notes,
    (SELECT count(*) FROM note_tags WHERE note_id::text LIKE 'c0000000-%') AS links,
    (SELECT count(*) FROM governance_audit_log) AS audit_rows`);
}

test("doc 05 seed: 10 axioms + 9 anchors, each a tag and a human-verified note", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    const snap = await snapshot(s);
    assert.deepEqual(
      { ...snap, audit_rows: undefined },
      { t0_tags: "10", t1_tags: "9", notes: "19", links: "19", audit_rows: undefined },
    );
    const bad = await s.q(`
      SELECT n.id FROM atomic_notes n
      JOIN note_tags nt ON nt.note_id = n.id JOIN tags t ON t.id = nt.tag_id
      WHERE n.id::text LIKE 'c0000000-%'
        AND NOT (n.human_verified AND n.ring = 'core' AND n.effective_tier = t.criticality_tier
                 AND n.source_uri = 'urn:zettel-gress:seed:05:' || t.name)`);
    assert.equal(bad.rowCount, 0);
    // Doc 05 kept its three ids.
    const named = await s.q(
      `SELECT t.name FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id IN ('c0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002',
                            'c0000000-0000-0000-0000-000000000003') ORDER BY nt.note_id`,
    );
    assert.deepEqual(
      named.rows.map((r) => r.name),
      ["axiom:no_secret_exfiltration", "axiom:raw_note_immutability", "anchor:rls_default_deny"],
    );
  }),
);

test("seed is idempotent: re-running it changes nothing", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    const before = await snapshot(s);
    await s.q(await readFile(seedFile, "utf8"));
    assert.deepEqual(await snapshot(s), before);
  }),
);

test("audit log is hash-chained and append-only", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    assert.equal(
      (await s.one<{ v: string | null }>("SELECT zg_verify_audit_chain() AS v")).v,
      null,
    );

    await s.as("zg_api", TENANT_A);
    const row = await s.one<{ id: string; linked: boolean }>(
      `INSERT INTO governance_audit_log (action, target_table, target_id, prev_hash, row_hash)
       VALUES ('post_check_veto', 'atomic_notes', gen_random_uuid(), '\\x00', '\\x00')
       RETURNING id, row_hash <> '\\x00'::bytea AND prev_hash <> '\\x00'::bytea AS linked`,
    );
    assert.equal(row.linked, true, "client-supplied hashes are overwritten");
    await s.denied("SELECT zg_verify_audit_chain()", [], "permission denied", "42501");

    await s.as("superuser");
    assert.equal(
      (await s.one<{ v: string | null }>("SELECT zg_verify_audit_chain() AS v")).v,
      null,
    );
    await s.denied(
      "UPDATE governance_audit_log SET reason = 'x' WHERE id = $1",
      [row.id],
      "ERR-AUDIT-APPEND-ONLY",
    );
    await s.denied(
      "DELETE FROM governance_audit_log WHERE id = $1",
      [row.id],
      "ERR-AUDIT-APPEND-ONLY",
    );
    await s.denied("TRUNCATE governance_audit_log CASCADE", [], "ERR-AUDIT-APPEND-ONLY");

    // An owner who bypasses triggers can still edit a row; the chain catches it.
    await s.q("SET LOCAL session_replication_role = replica");
    await s.q("UPDATE governance_audit_log SET reason = 'tampered' WHERE id = $1", [row.id]);
    await s.q("SET LOCAL session_replication_role = origin");
    assert.equal((await s.one<{ v: string }>("SELECT zg_verify_audit_chain() AS v")).v, row.id);
  }),
);
