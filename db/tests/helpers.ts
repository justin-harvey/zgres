import assert from "node:assert/strict";
import pg from "pg";

export const url = process.env.DATABASE_URL;
export const skip = !url && "DATABASE_URL not set";

export const SYSTEM_TENANT = "00000000-0000-0000-0000-000000000000";
export const TENANT_A = "aaaaaaaa-0000-4000-8000-000000000001";
export const TENANT_B = "bbbbbbbb-0000-4000-8000-000000000002";
/** Doc 05 seed note for axiom:no_secret_exfiltration (Tier 0). */
export const T0_NOTE = "c0000000-0000-0000-0000-000000000001";
/** Doc 05 seed note for anchor:rls_default_deny (Tier 1). */
export const T1_NOTE = "c0000000-0000-0000-0000-000000000003";

/** An app role, "superuser" for the connecting user, or any role created inside the test. */
export type Role = "zg_api" | "zg_worker" | "zg_admin" | "superuser" | (string & {});

export interface Session {
  /** The raw client, for code under test that takes a pg client (e.g. savepointTx). */
  client: pg.Client;
  q: pg.Client["query"];
  /** Switch role, tenant and override for the rest of the transaction. */
  as(role: Role, tenant?: string | null, override?: boolean): Promise<void>;
  /** Run sql in a savepoint and assert it fails with SQLSTATE `code` and a message starting with `prefix`. */
  denied(sql: string, params: unknown[], prefix: string, code?: string): Promise<void>;
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T>;
}

/**
 * Runs fn inside a transaction that is always rolled back, so tests never
 * leave rows (or roles) behind. Starts as the connecting superuser.
 */
export async function inTx(fn: (s: Session) => Promise<void>): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  let sp = 0;
  const s: Session = {
    client: c,
    q: c.query.bind(c) as pg.Client["query"],
    async as(role, tenant = null, override = false) {
      await c.query("RESET ROLE");
      if (role !== "superuser") await c.query(`SET LOCAL ROLE ${role}`);
      await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant ?? ""]);
      await c.query("SELECT set_config('zettel.governance_override', $1, true)", [
        override ? "human_admin" : "",
      ]);
    },
    async denied(sql, params, prefix, code = "ZG000") {
      const name = `sp${++sp}`;
      await c.query(`SAVEPOINT ${name}`);
      try {
        await c.query(sql, params);
      } catch (err) {
        await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
        const e = err as { code?: string; message: string };
        assert.equal(e.code, code, `expected SQLSTATE ${code}, got ${e.code}: ${e.message}`);
        assert.ok(e.message.startsWith(prefix), `expected "${prefix}...", got "${e.message}"`);
        return;
      }
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
      assert.fail(`expected ${prefix} but statement succeeded: ${sql}`);
    },
    async one(sql, params = []) {
      const { rows } = await c.query(sql, params);
      assert.equal(rows.length, 1, `expected one row from: ${sql}`);
      return rows[0];
    },
  };
  try {
    await c.query("BEGIN");
    await fn(s);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
}

/** Inserts a Tier 2 note for `tenant` as zg_api and returns its id. */
/**
 * Sets the ground-truth floor (axiom:human_ground_truth_floor, M7) to 0 for
 * this transaction, for tests of other sleep jobs in tenants that have no
 * human-verified notes. Rolled back with the test.
 */
export async function floorOff(s: Session): Promise<void> {
  await s.as("superuser");
  await s.q("UPDATE system_config SET value_numeric = 0 WHERE key = 'human_ground_truth_floor'");
}

export async function newNote(
  s: Session,
  tenant: string,
  content = "a malleable fact",
): Promise<string> {
  await s.as("zg_api", tenant);
  const r = await s.one<{ id: string }>(
    "INSERT INTO atomic_notes (content) VALUES ($1) RETURNING id",
    [content],
  );
  return r.id;
}
