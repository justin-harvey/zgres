-- M1: row-level security and grants (axiom:tenant_isolation,
-- anchor:rls_default_deny, ADR-0001 D5, D13).
--
-- Default deny: with app.current_tenant_id unset, no tenant-owned row is
-- visible or writable. The session tenant is asserted by the API from its
-- authenticated caller; the database cannot verify it, so app roles must only
-- ever be reachable through the API and worker (documented in ADR D13).
--
-- Tables are owned by the migrator, which bypasses RLS (no FORCE). App roles
-- never own tables.

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;

-- Readable by a tenant: its own rows, plus the constitution in the system tenant.
CREATE FUNCTION zg_tenant_can_read(p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT zg_current_tenant() IS NOT NULL
     AND (p_tenant = zg_current_tenant() OR p_tenant = zg_system_tenant())
$$;

-- Writable: only the session tenant, and the system tenant only for admins.
CREATE FUNCTION zg_tenant_can_write(p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT p_tenant = zg_current_tenant()
     AND (p_tenant <> zg_system_tenant() OR zg_is_admin())
$$;

DO $$
DECLARE
  t text;
BEGIN
  -- Graph tables: the constitution is shared read-only.
  FOREACH t IN ARRAY ARRAY['atomic_notes', 'tags', 'note_tags', 'memory_edges'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_%s_read ON %I FOR SELECT USING (zg_tenant_can_read(tenant_id))', t, t);
    EXECUTE format('CREATE POLICY p_%s_insert ON %I FOR INSERT WITH CHECK (zg_tenant_can_write(tenant_id))', t, t);
    EXECUTE format('CREATE POLICY p_%s_update ON %I FOR UPDATE USING (zg_tenant_can_write(tenant_id)) WITH CHECK (zg_tenant_can_write(tenant_id))', t, t);
    EXECUTE format('CREATE POLICY p_%s_delete ON %I FOR DELETE USING (zg_tenant_can_write(tenant_id))', t, t);
  END LOOP;

  -- Private per-tenant tables.
  FOREACH t IN ARRAY ARRAY['reconsolidation_queue', 'route_sessions', 'atomic_notes_archive',
                           'memory_edges_history', 'system_event_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY p_%s_tenant ON %I USING (tenant_id = zg_current_tenant()) WITH CHECK (zg_tenant_can_write(tenant_id))', t, t);
  END LOOP;
END $$;

-- Audit: tenants see their own trail; an admin with the override sees all.
ALTER TABLE governance_audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_governance_audit_log_read ON governance_audit_log FOR SELECT
  USING (tenant_id = zg_current_tenant() OR zg_is_admin());
CREATE POLICY p_governance_audit_log_insert ON governance_audit_log FOR INSERT
  WITH CHECK (zg_tenant_can_write(tenant_id));

-- Control plane: readable by all app roles, writable by admins only.
ALTER TABLE tag_rulesets ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_config ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_tag_rulesets_read ON tag_rulesets FOR SELECT USING (true);
CREATE POLICY p_tag_rulesets_admin ON tag_rulesets TO zg_admin USING (zg_is_admin()) WITH CHECK (zg_is_admin());
CREATE POLICY p_system_config_read ON system_config FOR SELECT USING (true);
CREATE POLICY p_system_config_admin ON system_config TO zg_admin USING (zg_is_admin()) WITH CHECK (zg_is_admin());

-- ---------------------------------------------------------------------------
-- Grants. Triggers, not grants, decide what a row change may do; grants only
-- remove whole verbs a role never needs.
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA public TO zg_api, zg_worker, zg_admin;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO zg_api, zg_worker, zg_admin;

GRANT SELECT ON tag_rulesets, system_config TO zg_api, zg_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON tag_rulesets, system_config TO zg_admin;

GRANT SELECT, INSERT, UPDATE ON atomic_notes TO zg_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON atomic_notes TO zg_worker, zg_admin;

GRANT SELECT, INSERT, UPDATE, DELETE ON tags, note_tags, memory_edges, reconsolidation_queue, route_sessions
  TO zg_api, zg_worker, zg_admin;

GRANT SELECT ON atomic_notes_archive, memory_edges_history TO zg_api;
GRANT SELECT, INSERT ON atomic_notes_archive, memory_edges_history TO zg_worker, zg_admin;

GRANT SELECT, INSERT ON system_event_log, governance_audit_log TO zg_api, zg_worker, zg_admin;

REVOKE EXECUTE ON FUNCTION zg_verify_audit_chain() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_verify_audit_chain() TO zg_admin;
