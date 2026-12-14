/**
 * Forward-only SQL migration runner.
 * Applies db/migrations/*.sql in name order, once each, inside a transaction,
 * recording a SHA-256 checksum so an edited, already-applied file fails loudly.
 * After every run it re-applies zg_harden_api_roles() (migration 0014), so
 * objects a later migration creates are never reachable by Supabase's API
 * roles (anon, authenticated, service_role). A no-op on plain Postgres.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const dir = join(import.meta.dirname, "..", "db", "migrations");

export async function migrate(databaseUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`);
    const done = new Map<string, string>(
      (await client.query("SELECT name, checksum FROM schema_migrations")).rows.map((r) => [
        r.name,
        r.checksum,
      ]),
    );
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const sql = await readFile(join(dir, file), "utf8");
      const sum = createHash("sha256").update(sql).digest("hex");
      const prior = done.get(file);
      if (prior !== undefined) {
        if (prior !== sum) throw new Error(`migration ${file} changed after it was applied`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [
          file,
          sum,
        ]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
      applied.push(file);
    }
    const hardening = await client.query(
      "SELECT 1 FROM pg_proc WHERE proname = 'zg_harden_api_roles' AND pronamespace = 'public'::regnamespace",
    );
    if (hardening.rowCount) await client.query("SELECT zg_harden_api_roles()");
  } finally {
    await client.end();
  }
  return applied;
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  const applied = await migrate(url);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
}
