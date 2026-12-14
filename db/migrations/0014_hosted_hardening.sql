-- M6: hosted-Postgres hardening (Supabase profile, ADR-0001 D18).
--
-- Supabase exposes the public schema through PostgREST and, by default
-- privileges, grants anon, authenticated and service_role access to every new
-- table, sequence and function there. Zettel-Gress is never reached through
-- PostgREST: clients use the zettel-api (or MCP), workers and agents use
-- direct Postgres logins. So those API roles get nothing.
--
-- RLS already returns zero rows to a session with no tenant, but EXECUTE on a
-- SECURITY DEFINER function, or service_role (BYPASSRLS), would not care.
-- zg_harden_api_roles() revokes everything from them and stops the default
-- grants for objects the calling role creates later. scripts/migrate.ts calls
-- it after every run, so later migrations stay covered too. On a plain
-- Postgres the roles do not exist and it does nothing.

CREATE FUNCTION zg_harden_api_roles() RETURNS text[]
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  r text;
  done text[] := ARRAY[]::text[];
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    done := done || r;
  END LOOP;
  RETURN done;
END;
$$;
-- Only the migrator (owner or superuser) runs it.
REVOKE EXECUTE ON FUNCTION zg_harden_api_roles() FROM PUBLIC;

SELECT zg_harden_api_roles();
