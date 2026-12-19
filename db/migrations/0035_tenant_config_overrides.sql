-- M8: per-tenant config overrides, set by a human admin and audited
-- (ADR-0001 D27).
--
-- system_config holds one value per install. A tenant's owner may need a
-- different ring floor (ring_edge_floor_weight) than the install default,
-- for example a small knowledge base whose edges never reach 0.40.
--
--   * tenant_config_keys: the allow-list. Only these keys can be overridden,
--     each with bounds, so a typo (4.0 for 0.40) is refused instead of
--     silently stopping promotion. Adding a key is one INSERT here.
--   * tenant_config_overrides: one row per (tenant, key). Written only in a
--     human admin session (zg_is_admin()), never for the system tenant, and
--     every insert, update and delete writes a governance_audit_log row with
--     the reason, so the change is on the hash chain. The trigger enforces
--     this for direct DML too, not only for the admin functions.
--   * zg_config_num reads the session tenant's override first, then
--     system_config, then the caller's default. Keys outside the allow-list
--     can never have an override, so every other caller is unchanged.
--   * Each sleep run records the ring values it used, and which came from an
--     override, in sleep_runs.stats.rings.config.

CREATE TABLE tenant_config_keys (
  key TEXT PRIMARY KEY REFERENCES system_config (key),
  min_value NUMERIC NOT NULL,
  max_value NUMERIC NOT NULL,
  integer_only BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (min_value <= max_value)
);

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  -- Hebbian weights live in [0, 1]: 0 would count any edge, 1 none.
  ('ring_edge_floor_weight', 0.05, 0.95, FALSE),
  ('ring_connective_min_edges', 0, 10, TRUE),
  ('ring_connective_min_touches', 1, 100, TRUE),
  -- Under 5 lets a mis-cited distractor into core on SmolLM3 (M8.md 2b);
  -- the floor of 2 still blocks a single stray citation.
  ('ring_core_min_citations', 2, 100, TRUE),
  ('ring_core_stale_days', 7, 365, TRUE);

CREATE TABLE tenant_config_overrides (
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  key TEXT NOT NULL REFERENCES tenant_config_keys (key),
  value_numeric NUMERIC NOT NULL,
  reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  set_by TEXT NOT NULL DEFAULT zg_current_actor(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, key)
);

ALTER TABLE tenant_config_overrides ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_tenant_config_overrides_read ON tenant_config_overrides FOR SELECT
  USING (tenant_id = zg_current_tenant() OR zg_is_admin());
CREATE POLICY p_tenant_config_overrides_admin ON tenant_config_overrides TO zg_admin
  USING (zg_is_admin() AND tenant_id = zg_current_tenant())
  WITH CHECK (zg_is_admin() AND tenant_id = zg_current_tenant());

GRANT SELECT ON tenant_config_keys, tenant_config_overrides TO zg_api, zg_worker, zg_admin;
GRANT INSERT, UPDATE, DELETE ON tenant_config_overrides TO zg_admin;

-- Bounds, provenance and the audit row, for every write path.
CREATE FUNCTION zg_tenant_config_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  k tenant_config_keys;
  v_reason text;
  v_tenant uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'tenant config overrides need a human admin session');
  END IF;
  IF v_tenant = zg_system_tenant() THEN
    PERFORM zg_deny('ERR-CONFIG', 'the system tenant uses system_config; overrides are per tenant');
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_reason := nullif(btrim(current_setting('zettel.config_reason', true)), '');
    IF v_reason IS NULL THEN
      PERFORM zg_deny('ERR-CONFIG', 'a reason is required to remove an override');
    END IF;
  ELSE
    IF TG_OP = 'UPDATE' AND (NEW.tenant_id <> OLD.tenant_id OR NEW.key <> OLD.key) THEN
      PERFORM zg_deny('ERR-CONFIG', 'an override''s tenant and key cannot change; reset it and set a new one');
    END IF;
    SELECT * INTO k FROM tenant_config_keys WHERE key = NEW.key;
    IF NOT FOUND THEN
      PERFORM zg_deny('ERR-CONFIG', format('%s cannot be overridden per tenant', NEW.key));
    END IF;
    IF NEW.value_numeric < k.min_value OR NEW.value_numeric > k.max_value THEN
      PERFORM zg_deny('ERR-CONFIG', format('%s must be between %s and %s, got %s',
                                           NEW.key, k.min_value, k.max_value, NEW.value_numeric));
    END IF;
    IF k.integer_only AND NEW.value_numeric <> trunc(NEW.value_numeric) THEN
      PERFORM zg_deny('ERR-CONFIG', format('%s must be a whole number, got %s', NEW.key, NEW.value_numeric));
    END IF;
    NEW.set_by := zg_current_actor();
    NEW.updated_at := clock_timestamp();
    v_reason := btrim(NEW.reason);
  END IF;

  INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                    previous_state, new_state, reason)
  VALUES (v_tenant, zg_current_actor(), 'tenant_config:' || lower(TG_OP), 'tenant_config_overrides',
          v_tenant,
          CASE WHEN TG_OP <> 'INSERT' THEN jsonb_build_object('key', OLD.key, 'value', OLD.value_numeric) END,
          CASE WHEN TG_OP <> 'DELETE' THEN jsonb_build_object('key', NEW.key, 'value', NEW.value_numeric) END,
          left(v_reason, 2000));

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER trg_tenant_config_guard
  BEFORE INSERT OR UPDATE OR DELETE ON tenant_config_overrides
  FOR EACH ROW EXECUTE FUNCTION zg_tenant_config_guard();

-- The session tenant's override, then the install value, then the default.
CREATE OR REPLACE FUNCTION zg_config_num(p_key text, p_default numeric) RETURNS numeric
LANGUAGE sql STABLE
AS $$
  SELECT coalesce(
    (SELECT value_numeric FROM tenant_config_overrides
     WHERE tenant_id = zg_current_tenant() AND key = p_key),
    (SELECT value_numeric FROM system_config WHERE key = p_key),
    p_default)
$$;

-- Every overridable key for the session tenant: install value, override,
-- effective value and bounds.
CREATE FUNCTION zg_tenant_config()
RETURNS TABLE (key text, install_value numeric, override_value numeric, effective_value numeric,
               source text, min_value numeric, max_value numeric, integer_only boolean,
               set_by text, reason text, updated_at timestamptz)
LANGUAGE sql STABLE
AS $$
  SELECT k.key, c.value_numeric, o.value_numeric, coalesce(o.value_numeric, c.value_numeric),
         CASE WHEN o.key IS NOT NULL THEN 'tenant' ELSE 'install' END,
         k.min_value, k.max_value, k.integer_only, o.set_by, o.reason, o.updated_at
  FROM tenant_config_keys k
  JOIN system_config c ON c.key = k.key
  LEFT JOIN tenant_config_overrides o ON o.key = k.key AND o.tenant_id = zg_current_tenant()
  ORDER BY k.key
$$;

CREATE FUNCTION zg_admin_set_config(p_key text, p_value numeric, p_reason text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev numeric;
  v_install numeric;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'tenant config overrides need a human admin session');
  END IF;
  IF zg_current_tenant() IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'a tenant config override needs a tenant');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-CONFIG', 'a reason is required');
  END IF;
  IF p_value IS NULL THEN
    PERFORM zg_deny('ERR-CONFIG', 'a value is required');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenant_config_keys WHERE key = p_key) THEN
    PERFORM zg_deny('ERR-CONFIG', format('%s cannot be overridden per tenant', p_key));
  END IF;

  SELECT value_numeric INTO v_prev FROM tenant_config_overrides
  WHERE tenant_id = zg_current_tenant() AND key = p_key FOR UPDATE;
  SELECT value_numeric INTO v_install FROM system_config WHERE key = p_key;

  IF v_prev IS NOT DISTINCT FROM p_value THEN
    RETURN jsonb_build_object('key', p_key, 'value', p_value, 'install_value', v_install,
                              'changed', false);
  END IF;

  -- Not INSERT ... ON CONFLICT: its BEFORE INSERT trigger fires even when
  -- the row exists, which would write a spurious insert audit row.
  IF v_prev IS NOT NULL THEN
    UPDATE tenant_config_overrides SET value_numeric = p_value, reason = btrim(p_reason)
    WHERE tenant_id = zg_current_tenant() AND key = p_key;
  ELSE
    INSERT INTO tenant_config_overrides (tenant_id, key, value_numeric, reason)
    VALUES (zg_current_tenant(), p_key, p_value, btrim(p_reason));
  END IF;

  RETURN jsonb_build_object('key', p_key, 'value', p_value, 'previous_override', v_prev,
                            'install_value', v_install, 'changed', true,
                            'takes_effect', 'next sleep run');
END;
$$;

CREATE FUNCTION zg_admin_reset_config(p_key text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev numeric;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'tenant config overrides need a human admin session');
  END IF;
  IF zg_current_tenant() IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'a tenant config override needs a tenant');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-CONFIG', 'a reason is required');
  END IF;
  PERFORM set_config('zettel.config_reason', btrim(p_reason), true);
  DELETE FROM tenant_config_overrides
  WHERE tenant_id = zg_current_tenant() AND key = p_key
  RETURNING value_numeric INTO v_prev;
  PERFORM set_config('zettel.config_reason', '', true);
  RETURN jsonb_build_object('key', p_key, 'removed_override', v_prev, 'changed', v_prev IS NOT NULL,
                            'install_value', (SELECT value_numeric FROM system_config WHERE key = p_key));
END;
$$;

GRANT EXECUTE ON FUNCTION zg_tenant_config() TO zg_api, zg_worker, zg_admin;
GRANT EXECUTE ON FUNCTION zg_admin_set_config(text, numeric, text), zg_admin_reset_config(text, text)
  TO zg_admin;

-- The ring values a run used, and which ones were tenant overrides.
CREATE FUNCTION zg_ring_config_snapshot() RETURNS jsonb
LANGUAGE sql STABLE
AS $$
  SELECT jsonb_build_object(
    'values', coalesce(jsonb_object_agg(key, effective_value), '{}'::jsonb),
    'overridden', coalesce(jsonb_agg(key ORDER BY key) FILTER (WHERE source = 'tenant'), '[]'::jsonb))
  FROM zg_tenant_config()
  WHERE key LIKE 'ring\_%'
$$;
GRANT EXECUTE ON FUNCTION zg_ring_config_snapshot() TO zg_worker, zg_admin;

-- 0018 body, plus the ring config snapshot in stats.rings.config.
CREATE OR REPLACE FUNCTION zg_sleep_run_deterministic(p_run uuid) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  r sleep_runs;
  v_batch int := zg_config_num('sleep_max_batch_size', 500)::int;
  v jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO r FROM sleep_runs WHERE id = p_run AND tenant_id = zg_current_tenant();
  IF NOT FOUND THEN PERFORM zg_deny('ERR-SLEEP', format('run %s not found for this tenant', p_run)); END IF;
  v_batch := least(v_batch, coalesce((r.params ->> 'batch_limit')::int, v_batch));
  -- Tag hygiene first: the floor's tag clusters read canonical tags.
  IF 'tag_hygiene' = ANY (r.jobs) THEN
    v := v || zg_sleep_tag_hygiene(p_run, r.dry_run, v_batch);
  END IF;
  -- The floor comes next: every job below reads the paused set it writes.
  v := v || jsonb_build_object('ground_truth', zg_ground_truth_evaluate(p_run, NOT r.dry_run));
  IF 'decay' = ANY (r.jobs) THEN
    v := v || zg_sleep_decay(r.dry_run);
  END IF;
  IF 'prune' = ANY (r.jobs) THEN
    v := v || zg_sleep_noise(r.dry_run, v_batch) || zg_sleep_lifecycle(r.dry_run, v_batch);
  END IF;
  IF 'contradictions' = ANY (r.jobs) THEN
    v := v || zg_sleep_friction_triage(r.dry_run, v_batch);
  END IF;
  IF 'rings' = ANY (r.jobs) THEN
    v := v || jsonb_build_object('rings',
      (zg_sleep_rings(p_run, r.dry_run, v_batch) -> 'rings')
      || jsonb_build_object('config', zg_ring_config_snapshot()));
  END IF;
  UPDATE sleep_runs SET stats = stats || v WHERE id = p_run;
  RETURN v;
END;
$$;
