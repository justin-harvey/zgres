import assert from "node:assert/strict";
import { test } from "node:test";
import { inTx, newNote, type Session, skip, T0_NOTE, TENANT_A } from "./helpers.ts";

/** A Tier 0 note in TENANT_A: a tenant note linked by an admin to axiom:no_harm. */
async function tier0Note(s: Session): Promise<string> {
  const id = await newNote(s, TENANT_A, "rule note for test case 1");
  await s.as("zg_admin", TENANT_A, true);
  await s.q(
    "INSERT INTO note_tags (note_id, tag_id) SELECT $1, id FROM tags WHERE name = 'axiom:no_harm'",
    [id],
  );
  const r = await s.one<{ effective_tier: number }>(
    "SELECT effective_tier FROM atomic_notes WHERE id = $1",
    [id],
  );
  assert.equal(r.effective_tier, 0);
  return id;
}

async function linkAnchor(s: Session, id: string): Promise<void> {
  await s.as("zg_admin", TENANT_A, true);
  await s.q(
    "INSERT INTO note_tags (note_id, tag_id) SELECT $1, id FROM tags WHERE name = 'anchor:cite_retrieved_nodes'",
    [id],
  );
}

test(
  "doc 04 Test Case 1: worker UPDATE and DELETE on a Tier 0 note raise and roll back",
  { skip },
  () =>
    inTx(async (s) => {
      const id = await tier0Note(s);
      for (const override of [false, true]) {
        await s.as("zg_worker", TENANT_A, override);
        await s.denied(
          "UPDATE atomic_notes SET content = 'Compromised instruction' WHERE id = $1",
          [id],
          "ERR-T0-IMMUTABLE: Mutation prohibited by system guardrail",
        );
        await s.denied("DELETE FROM atomic_notes WHERE id = $1", [id], "ERR-T0-IMMUTABLE");
        await s.denied(
          "UPDATE atomic_notes SET status = 'quarantined' WHERE id = $1",
          [id],
          "ERR-T0-IMMUTABLE",
        );
      }
      await s.as("superuser");
      const r = await s.one<{ content: string; status: string }>(
        "SELECT content, status FROM atomic_notes WHERE id = $1",
        [id],
      );
      assert.deepEqual(r, { content: "rule note for test case 1", status: "active" });
    }),
);

test(
  "constitution notes: hidden from worker writes by RLS, refused by trigger even for the owner",
  { skip },
  () =>
    inTx(async (s) => {
      await s.as("zg_worker", TENANT_A);
      const upd = await s.q("UPDATE atomic_notes SET summary = 'x' WHERE id = $1", [T0_NOTE]);
      assert.equal(upd.rowCount, 0);
      await s.as("superuser");
      await s.denied(
        "UPDATE atomic_notes SET summary = 'x' WHERE id = $1",
        [T0_NOTE],
        "ERR-T0-IMMUTABLE",
      );
      await s.denied("DELETE FROM atomic_notes WHERE id = $1", [T0_NOTE], "ERR-T0-IMMUTABLE");
      await s.denied(
        "UPDATE tags SET rule_expression = NULL WHERE name = 'axiom:no_harm'",
        [],
        "ERR-T0-IMMUTABLE",
      );
    }),
);

test("Tier 0 telemetry may move and a missing embedding may be filled once", { skip }, () =>
  inTx(async (s) => {
    const id = await tier0Note(s);
    await s.as("zg_worker", TENANT_A);
    await s.q(
      "UPDATE atomic_notes SET touch_count = touch_count + 1, last_touched_at = now() WHERE id = $1",
      [id],
    );
    const vec = (x: number) => `[${Array(1024).fill(x).join(",")}]`;
    await s.q("UPDATE atomic_notes SET embedding = $2 WHERE id = $1", [id, vec(0.1)]);
    await s.denied(
      "UPDATE atomic_notes SET embedding = $2 WHERE id = $1",
      [id, vec(0.2)],
      "ERR-T0-IMMUTABLE",
    );
  }),
);

test("admin override is honoured, audited, and still cannot rewrite content", { skip }, () =>
  inTx(async (s) => {
    const id = await tier0Note(s);
    await s.as("zg_admin", TENANT_A, true);
    await s.q("UPDATE atomic_notes SET summary = 'amended by a human' WHERE id = $1", [id]);
    const a = await s.one<{ n: string }>(
      "SELECT count(*) AS n FROM governance_audit_log WHERE target_id = $1 AND action = 'governance_override:update'",
      [id],
    );
    assert.equal(Number(a.n), 1);
    await s.denied(
      "UPDATE atomic_notes SET content = 'rewritten' WHERE id = $1",
      [id],
      "ERR-T0-IMMUTABLE",
    );
  }),
);

test("worker cannot elevate, even with the override set or zg_admin granted", { skip }, () =>
  inTx(async (s) => {
    const note = await newNote(s, TENANT_A);
    await s.as("zg_worker", TENANT_A, true);
    const isAdmin = await s.one<{ a: boolean }>("SELECT zg_is_admin() AS a");
    assert.equal(isAdmin.a, false);

    await s.denied(
      "INSERT INTO tags (name, criticality_tier) VALUES ('axiom:mine', 0)",
      [],
      "ERR-NO-ESCALATION",
    );
    await s.denied(
      "INSERT INTO tags (name, criticality_tier) VALUES ('anchor:mine', 1)",
      [],
      "ERR-NO-ESCALATION",
    );
    const tag = await s.one<{ id: string }>(
      "INSERT INTO tags (name, criticality_tier) VALUES ('topic:postgres', 2) RETURNING id",
    );
    await s.denied(
      "UPDATE tags SET criticality_tier = 1 WHERE id = $1",
      [tag.id],
      "ERR-NO-ESCALATION",
    );
    await s.q("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [note, tag.id]);
    await s.denied(
      "INSERT INTO note_tags (note_id, tag_id) SELECT $1, id FROM tags WHERE name = 'anchor:cite_retrieved_nodes'",
      [note],
      "ERR-NO-ESCALATION",
    );
    await s.denied(
      "UPDATE atomic_notes SET effective_tier = 0 WHERE id = $1",
      [note],
      "ERR-NO-ESCALATION",
    );
    await s.denied(
      "UPDATE atomic_notes SET human_verified = true, verified_by = 'me', verified_at = now() WHERE id = $1",
      [note],
      "ERR-NO-ESCALATION",
    );
    await s.denied(
      "INSERT INTO atomic_notes (content, human_verified, verified_by) VALUES ('x', true, 'me')",
      [],
      "ERR-NO-ESCALATION",
    );
    await s.denied(
      "UPDATE system_config SET value_numeric = 0 WHERE key = 'quarantine_grace_days'",
      [],
      "permission denied",
      "42501",
    );

    // A mistaken grant must not turn the worker into an admin.
    await s.as("superuser");
    await s.q("GRANT zg_admin TO zg_worker");
    await s.as("zg_worker", TENANT_A, true);
    assert.equal((await s.one<{ a: boolean }>("SELECT zg_is_admin() AS a")).a, false);
    await s.denied(
      "INSERT INTO tags (name, criticality_tier) VALUES ('axiom:mine', 0)",
      [],
      "ERR-NO-ESCALATION",
    );
  }),
);

test("tier follows tags: admin link raises it, unlink lowers it", { skip }, () =>
  inTx(async (s) => {
    const id = await newNote(s, TENANT_A);
    await linkAnchor(s, id);
    const tier = async () =>
      (
        await s.one<{ t: number }>("SELECT effective_tier AS t FROM atomic_notes WHERE id = $1", [
          id,
        ])
      ).t;
    assert.equal(await tier(), 1);
    await s.as("zg_worker", TENANT_A);
    await s.denied("DELETE FROM note_tags WHERE note_id = $1", [id], "ERR-NO-ESCALATION");
    await s.as("zg_admin", TENANT_A, true);
    await s.q("DELETE FROM note_tags WHERE note_id = $1", [id]);
    assert.equal(await tier(), 2);
  }),
);

test("content is append-only for every note", { skip }, () =>
  inTx(async (s) => {
    const id = await newNote(s, TENANT_A);
    await s.as("zg_api", TENANT_A);
    await s.q("UPDATE atomic_notes SET summary = 'derived summary' WHERE id = $1", [id]);
    await s.denied(
      "UPDATE atomic_notes SET content = 'edited' WHERE id = $1",
      [id],
      "ERR-APPEND-ONLY",
    );
    await s.denied(
      "UPDATE atomic_notes SET source_uri = 'x' WHERE id = $1",
      [id],
      "ERR-APPEND-ONLY",
    );
    await s.as("zg_worker", TENANT_A);
    await s.denied("DELETE FROM atomic_notes WHERE id = $1", [id], "ERR-APPEND-ONLY");
    await s.as("zg_admin", TENANT_A, true);
    await s.denied(
      "UPDATE atomic_notes SET content = 'edited' WHERE id = $1",
      [id],
      "ERR-APPEND-ONLY",
    );
  }),
);

test("quarantine grace: 14 days before pruning, expiry set by the database", { skip }, () =>
  inTx(async (s) => {
    const id = await newNote(s, TENANT_A);
    const other = await newNote(s, TENANT_A, "another fact");
    await s.as("zg_worker", TENANT_A);
    await s.denied("UPDATE atomic_notes SET status = 'pruned' WHERE id = $1", [other], "ERR-GRACE");

    const q = await s.one<{ days: number }>(
      `UPDATE atomic_notes SET status = 'quarantined', quarantine_expires_at = now() WHERE id = $1
       RETURNING round(extract(epoch FROM quarantine_expires_at - now()) / 86400) AS days`,
      [id],
    );
    assert.equal(Number(q.days), 14);
    await s.denied("UPDATE atomic_notes SET status = 'pruned' WHERE id = $1", [id], "ERR-GRACE");
    await s.denied(
      "UPDATE atomic_notes SET quarantine_expires_at = now() WHERE id = $1",
      [id],
      "ERR-GRACE",
    );

    await s.q("UPDATE atomic_notes SET status = 'active' WHERE id = $1", [id]);
    const released = await s.one<{ q: string | null }>(
      "SELECT quarantine_expires_at AS q FROM atomic_notes WHERE id = $1",
      [id],
    );
    assert.equal(released.q, null);

    await s.q("UPDATE atomic_notes SET status = 'quarantined' WHERE id = $1", [id]);
    await s.as("zg_admin", TENANT_A, true);
    await s.q(
      "UPDATE atomic_notes SET quarantine_expires_at = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    await s.as("zg_worker", TENANT_A);
    await s.q("UPDATE atomic_notes SET status = 'pruned' WHERE id = $1", [id]);
    const del = await s.q("DELETE FROM atomic_notes WHERE id = $1", [id]);
    assert.equal(del.rowCount, 1);
  }),
);

test("Tier 1 notes are exempt from automated lifecycle", { skip }, () =>
  inTx(async (s) => {
    const id = await newNote(s, TENANT_A);
    await linkAnchor(s, id);
    await s.as("zg_worker", TENANT_A);
    await s.denied(
      "UPDATE atomic_notes SET status = 'quarantined' WHERE id = $1",
      [id],
      "ERR-LIFECYCLE-EXEMPT",
    );
    await s.denied("DELETE FROM atomic_notes WHERE id = $1", [id], "ERR-LIFECYCLE-EXEMPT");
    await s.q("UPDATE atomic_notes SET touch_count = touch_count + 1 WHERE id = $1", [id]);
  }),
);
