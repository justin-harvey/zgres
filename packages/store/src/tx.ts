/**
 * Transactions that carry the caller's identity into Postgres. Every unit of
 * work runs with app.current_tenant_id and app.current_actor_id set LOCAL, and
 * optionally under a SET LOCAL ROLE, so RLS and the guard triggers see the
 * real caller (BACKLOG M2/M3 note, ADR-0001 D13).
 */
import type pg from "pg";

export type Db = pg.ClientBase;

export interface TxContext {
  /** Session tenant; null only for the worker's tenant discovery call. */
  tenant: string | null;
  actor: string;
  /** SET LOCAL ROLE target, e.g. zg_api. Omit when the login role already is one. */
  role?: string;
  /** Sets zettel.governance_override; only takes effect for a real admin role. */
  adminOverride?: boolean;
  /**
   * SET LOCAL synchronous_commit = off: the commit returns before its WAL is
   * flushed. Only for telemetry a crash may lose without harm (touch events,
   * ADR-0001 D16); never for audit rows or notes.
   */
  asyncCommit?: boolean;
}

export type TxRunner = <T>(ctx: TxContext, fn: (db: Db) => Promise<T>) => Promise<T>;

const ROLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function applyContext(db: Db, ctx: TxContext): Promise<void> {
  if (ctx.tenant !== null && !UUID_RE.test(ctx.tenant))
    throw new TypeError("tenant must be a uuid");
  if (ctx.role !== undefined) {
    if (!ROLE_RE.test(ctx.role)) throw new TypeError(`bad role name: ${ctx.role}`);
    await db.query(`SET LOCAL ROLE ${ctx.role}`);
  }
  if (ctx.asyncCommit) await db.query("SET LOCAL synchronous_commit = off");
  await db.query(
    `SELECT set_config('app.current_tenant_id', $1, true),
            set_config('app.current_actor_id', $2, true),
            set_config('zettel.governance_override', $3, true)`,
    [ctx.tenant ?? "", ctx.actor, ctx.adminOverride ? "human_admin" : ""],
  );
}

/**
 * One pooled connection and one committed transaction per call. `readOnly`
 * opens every transaction READ ONLY, so Postgres itself refuses any write
 * (the public demo, where nothing a visitor does may change the database).
 */
export function poolTx(
  pool: pg.Pool,
  defaults: { role?: string; readOnly?: boolean } = {},
): TxRunner {
  const begin = defaults.readOnly ? "BEGIN READ ONLY" : "BEGIN";
  return async (ctx, fn) => {
    const db = await pool.connect();
    try {
      await db.query(begin);
      await applyContext(db, { ...ctx, role: ctx.role ?? defaults.role });
      const out = await fn(db);
      await db.query("COMMIT");
      return out;
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      db.release();
    }
  };
}

/**
 * Test runner: each call is a savepoint inside one outer transaction that the
 * test rolls back, so "committed" work is visible to later calls but never
 * persists. Released savepoints behave like commits.
 */
export function savepointTx(client: Db, defaults: { role?: string } = {}): TxRunner {
  let n = 0;
  return async (ctx, fn) => {
    const sp = `zg_tx_${++n}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      await client.query("RESET ROLE");
      await applyContext(client, { ...ctx, role: ctx.role ?? defaults.role });
      const out = await fn(client);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
      throw err;
    }
  };
}

/** Runs fn in a savepoint; on error rolls back just that part and returns the error. */
export async function attempt<T>(db: Db, name: string, fn: () => Promise<T>): Promise<T | Error> {
  await db.query(`SAVEPOINT ${name}`);
  try {
    const out = await fn();
    await db.query(`RELEASE SAVEPOINT ${name}`);
    return out;
  } catch (err) {
    await db.query(`ROLLBACK TO SAVEPOINT ${name}`);
    return err instanceof Error ? err : new Error(String(err));
  }
}
