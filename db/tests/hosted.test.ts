// M6 Supabase profile: the PostgREST roles reach nothing, even after a
// later migration creates new objects (ADR-0001 D18).
import assert from "node:assert/strict";
import { test } from "node:test";
import { inTx, skip } from "./helpers.ts";

const API_ROLES = ["anon", "authenticated", "service_role"];

test("zg_harden_api_roles strips Supabase-style grants, now and for new objects", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    for (const r of API_ROLES) {
      const has = await s.q("SELECT 1 FROM pg_roles WHERE rolname = $1", [r]);
      if (!has.rowCount) await s.q(`CREATE ROLE ${r} NOLOGIN`);
      // What a Supabase project does for the public schema.
      await s.q(`GRANT USAGE ON SCHEMA public TO ${r}`);
      await s.q(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${r}`);
      await s.q(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${r}`);
      await s.q(`GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO ${r}`);
      await s.q(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${r}`);
      await s.q(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO ${r}`);
    }
    const leaks = async () =>
      (
        await s.q<{ role: string; obj: string }>(
          `SELECT r.rolname AS role, c.relname AS obj
           FROM pg_class c CROSS JOIN pg_roles r
           WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'S')
             AND r.rolname = ANY($1)
             AND (has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE')
                  OR (c.relkind = 'S' AND has_sequence_privilege(r.oid, c.oid, 'USAGE')))
           UNION ALL
           -- Functions: no direct grant at all, and no SECURITY DEFINER function
           -- reachable even through PUBLIC. Invoker functions stay executable
           -- through PUBLIC (the Postgres default) but run with the caller's
           -- rights, and the API roles hold none on any table.
           SELECT r.rolname, p.oid::regprocedure::text
           FROM pg_proc p CROSS JOIN pg_roles r
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'zg\\_%'
             AND r.rolname = ANY($1)
             AND (EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = r.oid)
                  OR (p.prosecdef AND p.prorettype <> 'trigger'::regtype
                      AND has_function_privilege(r.oid, p.oid, 'EXECUTE')))`,
          [API_ROLES],
        )
      ).rows;
    assert.ok((await leaks()).length > 0, "the simulated Supabase grants took effect");

    const done = await s.one<{ r: string[] }>("SELECT zg_harden_api_roles() AS r");
    assert.deepEqual(done.r, API_ROLES);
    assert.deepEqual(await leaks(), []);

    // A later migration's new objects get nothing either.
    await s.q("CREATE TABLE zg_hardening_probe (id int)");
    await s.q("CREATE FUNCTION zg_hardening_probe_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    assert.deepEqual(await leaks(), [], "default privileges no longer grant to API roles");
  }),
);
