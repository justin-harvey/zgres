-- M1: application roles and governance helpers (ADR-0001 D4, D13).
--
-- Roles are NOLOGIN groups. Deployments create login users and grant one of
-- these to each. Roles are cluster-wide, so creation is idempotent.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zg_api') THEN
    CREATE ROLE zg_api NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zg_worker') THEN
    CREATE ROLE zg_worker NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zg_admin') THEN
    CREATE ROLE zg_admin NOLOGIN;
  END IF;
  -- A non-superuser migrator must be able to seed the constitution (0007).
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT zg_admin TO %I', current_user);
  END IF;
END $$;

-- Reserved tenant that owns the constitution (doc 05 seed). Every tenant can
-- read it; only zg_admin can write it.
CREATE FUNCTION zg_system_tenant() RETURNS uuid
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT '00000000-0000-0000-0000-000000000000'::uuid $$;

-- Tenant of the current session, or NULL when unset (RLS then denies all).
CREATE FUNCTION zg_current_tenant() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.current_tenant_id', true), '')::uuid $$;

-- Who is acting, for audit rows.
CREATE FUNCTION zg_current_actor() RETURNS text
LANGUAGE sql STABLE
AS $$ SELECT coalesce(nullif(current_setting('app.current_actor_id', true), ''), current_user::text) $$;

-- ADR-0001 D4 override. The GUC alone is not enough (doc 02 would let any
-- session elevate itself): the current role must be a superuser or a member
-- of zg_admin that is NOT also a member of zg_api or zg_worker, so a
-- mistaken GRANT zg_admin TO zg_worker still does not elevate the worker
-- (axiom:no_self_escalation). SECURITY INVOKER on purpose: current_user must
-- be the caller.
CREATE FUNCTION zg_is_admin() RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT coalesce(current_setting('zettel.governance_override', true) = 'human_admin', false)
     AND (
       coalesce((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false)
       OR (pg_has_role(current_user, 'zg_admin', 'MEMBER')
           AND NOT pg_has_role(current_user, 'zg_api', 'MEMBER')
           AND NOT pg_has_role(current_user, 'zg_worker', 'MEMBER'))
     )
$$;

-- Every guardrail raises SQLSTATE ZG000 with a stable message prefix
-- (ERR-T0-IMMUTABLE, ERR-APPEND-ONLY, ERR-NO-ESCALATION, ERR-GRACE,
-- ERR-LIFECYCLE-EXEMPT, ERR-TENANT, ERR-AUDIT-APPEND-ONLY).
CREATE FUNCTION zg_deny(code text, detail text) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF code = 'ERR-T0-IMMUTABLE' THEN
    RAISE EXCEPTION 'ERR-T0-IMMUTABLE: Mutation prohibited by system guardrail'
      USING ERRCODE = 'ZG000', DETAIL = detail;
  END IF;
  RAISE EXCEPTION '%: %', code, detail USING ERRCODE = 'ZG000';
END;
$$;
