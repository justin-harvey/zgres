-- CC-1: Human sign-in, tenant_members roles, and SME workspace lifecycle (ADR-0005 D1, D6).
--
-- Maps Supabase Auth subjects (`sub`) to one or more tenants (SMEs) with
-- roles `owner`, `admin`, and `member`. RLS enforces strict tenant isolation;
-- SECURITY DEFINER helpers are locked down to zg_api and zg_admin only.

-- ---------------------------------------------------------------------------
-- 1. tenant_members table
-- ---------------------------------------------------------------------------

CREATE TABLE tenant_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL CHECK (length(trim(user_id)) > 0),
  email TEXT NOT NULL CHECK (length(trim(email)) > 0),
  display_name TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_tenant_members_tenant_user UNIQUE (tenant_id, user_id)
);

CREATE INDEX idx_tenant_members_user_id ON tenant_members (user_id);
CREATE UNIQUE INDEX idx_tenant_members_tenant_email
  ON tenant_members (tenant_id, lower(email));

-- ---------------------------------------------------------------------------
-- 2. Last-owner protection and updated_at stamp
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION zg_tenant_members_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_other_owners INT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.email := lower(trim(NEW.email));
    NEW.user_id := trim(NEW.user_id);
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.email := lower(trim(NEW.email));
    NEW.user_id := trim(NEW.user_id);
    NEW.updated_at := clock_timestamp();
    IF OLD.role = 'owner' AND NEW.role <> 'owner' THEN
      SELECT count(*)::int INTO v_other_owners
      FROM tenant_members
      WHERE tenant_id = OLD.tenant_id AND role = 'owner' AND id <> OLD.id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'ERR-LAST-OWNER: cannot demote the last owner of tenant %', OLD.tenant_id
          USING ERRCODE = 'ZG000';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.role = 'owner' THEN
      SELECT count(*)::int INTO v_other_owners
      FROM tenant_members
      WHERE tenant_id = OLD.tenant_id AND role = 'owner' AND id <> OLD.id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'ERR-LAST-OWNER: cannot remove the last owner of tenant %', OLD.tenant_id
          USING ERRCODE = 'ZG000';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_tenant_members_guard
  BEFORE INSERT OR UPDATE OR DELETE ON tenant_members
  FOR EACH ROW EXECUTE FUNCTION zg_tenant_members_guard();

-- ---------------------------------------------------------------------------
-- 3. Row-Level Security and grants
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_members ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_tenant_members_tenant ON tenant_members
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON tenant_members FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_members TO zg_api, zg_admin;
GRANT SELECT ON tenant_members TO zg_worker;

-- ---------------------------------------------------------------------------
-- 4. SECURITY DEFINER helpers for cross-tenant user lookup & SME creation
-- ---------------------------------------------------------------------------

-- Returns every SME (tenant) that the authenticated user belongs to, along with
-- their role. Called by the API after JWT verification before a tenant GUC is set.
CREATE OR REPLACE FUNCTION zg_user_tenants(p_user_id TEXT)
RETURNS TABLE (
  tenant_id UUID,
  tenant_name TEXT,
  role TEXT,
  email TEXT,
  display_name TEXT,
  founder_preferred_channel TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    t.id AS tenant_id,
    t.name AS tenant_name,
    m.role,
    m.email,
    m.display_name,
    t.founder_preferred_channel,
    t.created_at
  FROM tenant_members m
  JOIN tenants t ON t.id = m.tenant_id
  WHERE m.user_id = trim(p_user_id)
  ORDER BY t.created_at ASC, t.id ASC;
$$;

-- Atomically creates a new SME tenant and assigns the authenticated user as its
-- initial owner. Refuses blank names/identities and never touches the system tenant.
CREATE OR REPLACE FUNCTION zg_create_tenant_with_owner(
  p_name TEXT,
  p_user_id TEXT,
  p_email TEXT,
  p_display_name TEXT DEFAULT NULL,
  p_founder_preferred_channel TEXT DEFAULT 'simulator'
)
RETURNS TABLE (
  tenant_id UUID,
  tenant_name TEXT,
  role TEXT,
  founder_preferred_channel TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_name TEXT := trim(coalesce(p_name, ''));
  v_user_id TEXT := trim(coalesce(p_user_id, ''));
  v_email TEXT := lower(trim(coalesce(p_email, '')));
  v_channel TEXT := coalesce(nullif(trim(p_founder_preferred_channel), ''), 'simulator');
  v_tenant_id UUID;
  v_created_at TIMESTAMPTZ;
BEGIN
  IF length(v_name) = 0 OR length(v_name) > 120 THEN
    RAISE EXCEPTION 'ERR-TENANT-INVALID: tenant name must be 1..120 characters'
      USING ERRCODE = 'ZG000';
  END IF;
  IF length(v_user_id) = 0 THEN
    RAISE EXCEPTION 'ERR-TENANT-INVALID: user_id is required'
      USING ERRCODE = 'ZG000';
  END IF;
  IF length(v_email) = 0 OR position('@' in v_email) = 0 THEN
    RAISE EXCEPTION 'ERR-TENANT-INVALID: valid email is required'
      USING ERRCODE = 'ZG000';
  END IF;

  INSERT INTO tenants (name, founder_preferred_channel)
  VALUES (v_name, v_channel)
  RETURNING id, tenants.created_at INTO v_tenant_id, v_created_at;

  INSERT INTO tenant_members (tenant_id, user_id, email, display_name, role)
  VALUES (v_tenant_id, v_user_id, v_email, nullif(trim(coalesce(p_display_name, '')), ''), 'owner');

  RETURN QUERY SELECT v_tenant_id, v_name, 'owner'::text, v_channel, v_created_at;
END;
$$;

REVOKE ALL ON FUNCTION zg_user_tenants(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_user_tenants(TEXT) TO zg_api, zg_admin;

REVOKE ALL ON FUNCTION zg_create_tenant_with_owner(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_create_tenant_with_owner(TEXT, TEXT, TEXT, TEXT, TEXT) TO zg_api, zg_admin;
