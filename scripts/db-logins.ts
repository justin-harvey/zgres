/**
 * Creates or updates the login roles the services connect as (BACKLOG M2):
 *
 *   zgres_api     member of zg_api     (zettel-api, zettel-mcp)
 *   zgres_worker  member of zg_worker  (zettel-worker)
 *
 * Passwords come from ZG_API_DB_PASSWORD and ZG_WORKER_DB_PASSWORD and are
 * sent as SCRAM-SHA-256 verifiers, so the plain text never reaches the
 * server or its logs. Idempotent: re-running rotates the passwords.
 * Run as the migrator (a superuser, or a role with CREATEROLE that holds
 * zg_api and zg_worker WITH ADMIN OPTION).
 *
 * Env: DATABASE_URL, ZG_API_DB_PASSWORD, ZG_WORKER_DB_PASSWORD.
 */
import { scramSha256Verifier } from "@zgres/store";
import pg from "pg";

const LOGINS = [
  { role: "zgres_api", member: "zg_api", env: "ZG_API_DB_PASSWORD" },
  { role: "zgres_worker", member: "zg_worker", env: "ZG_WORKER_DB_PASSWORD" },
] as const;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  for (const l of LOGINS) {
    const pw = process.env[l.env];
    if (!pw || pw.length < 16) throw new Error(`${l.env} must be set (16 or more characters)`);
    const verifier = scramSha256Verifier(pw).replaceAll("'", "''");
    const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [l.role]);
    // Identifiers are constants above; the verifier is escaped as a literal.
    await client.query(
      exists.rowCount
        ? `ALTER ROLE ${l.role} WITH LOGIN PASSWORD '${verifier}'`
        : `CREATE ROLE ${l.role} WITH LOGIN NOINHERIT PASSWORD '${verifier}'`,
    );
    // INHERIT on the grant only: the login gets exactly the app role's rights.
    await client.query(`GRANT ${l.member} TO ${l.role} WITH INHERIT TRUE`);
    console.log(`${exists.rowCount ? "updated" : "created"} ${l.role} (member of ${l.member})`);
  }
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  throw err;
} finally {
  await client.end();
}
