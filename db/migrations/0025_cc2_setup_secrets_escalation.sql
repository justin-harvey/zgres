-- CC-2 + ADR-0004 ESC-2/ESC-3:
--   1. Workspace profile fields on `tenants` (domain, description, setup_completed_at)
--   2. `tenant_secrets`: write-only encrypted secrets with hash-chained audit trail (ADR-0005 D2)
--   3. `tenant_escalation_policy`: per-tenant cascade config, two-way cross-family
--      guardrail, egress consent check, and audit trail (ADR-0004 D2-D4, ESC-2)
--   4. `escalation_shadow_results` & `escalation_usage_events`: shadow comparison
--      report and hourly/monthly cap tracking (ADR-0004 D2, D6, ESC-3)
--   5. `tenant_sleep_policy` teacher_family + zg_api write access for SME admins

-- ---------------------------------------------------------------------------
-- 1. Workspace profile extensions on `tenants`
-- ---------------------------------------------------------------------------

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS domain TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS setup_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

GRANT UPDATE ON tenants TO zg_api;

-- ---------------------------------------------------------------------------
-- 2. Sleep policy extensions (teacher_family + SME owner/admin write via zg_api)
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_sleep_policy
  ADD COLUMN IF NOT EXISTS teacher_family TEXT NOT NULL DEFAULT 'claude'
    CHECK (length(btrim(teacher_family)) > 0);

CREATE POLICY p_tenant_sleep_policy_api ON tenant_sleep_policy FOR ALL TO zg_api
  USING (tenant_id = zg_current_tenant())
  WITH CHECK (zg_tenant_can_write(tenant_id));

GRANT INSERT, UPDATE ON tenant_sleep_policy TO zg_api;

-- ---------------------------------------------------------------------------
-- 3. Encrypted tenant secrets (ADR-0005 D2)
-- ---------------------------------------------------------------------------

CREATE TABLE tenant_secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  name TEXT NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  provider TEXT NOT NULL DEFAULT 'custom'
    CHECK (provider IN ('anthropic', 'openai', 'mistral', 'gemini', 'openrouter', 'local', 'custom')),
  storage_kind TEXT NOT NULL DEFAULT 'envelope'
    CHECK (storage_kind IN ('envelope', 'vault', 'env_ref')),
  encrypted_value BYTEA,
  wrapped_dek BYTEA,
  iv BYTEA,
  dek_iv BYTEA,
  key_version INT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  vault_secret_id UUID,
  env_var_name TEXT,
  last4 TEXT NOT NULL CHECK (length(last4) BETWEEN 1 AND 8),
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  updated_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_tenant_secrets_tenant_name UNIQUE (tenant_id, name),
  CONSTRAINT chk_tenant_secrets_storage CHECK (
    (storage_kind = 'envelope'
      AND encrypted_value IS NOT NULL
      AND wrapped_dek IS NOT NULL
      AND iv IS NOT NULL
      AND dek_iv IS NOT NULL)
    OR (storage_kind = 'vault' AND vault_secret_id IS NOT NULL)
    OR (storage_kind = 'env_ref' AND env_var_name IS NOT NULL AND length(btrim(env_var_name)) > 0)
  )
);

CREATE INDEX idx_tenant_secrets_tenant ON tenant_secrets (tenant_id, updated_at DESC);

ALTER TABLE tenant_secrets ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_tenant_secrets_tenant ON tenant_secrets
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON tenant_secrets FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_secrets TO zg_api, zg_admin;
GRANT SELECT ON tenant_secrets TO zg_worker;

-- Hash-chained audit on create, rotate, and delete. Never logs ciphertext or plaintext.
CREATE FUNCTION zg_audit_tenant_secrets() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_action TEXT;
  v_prev JSONB;
  v_next JSONB;
  v_tenant UUID;
  v_target UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := zg_current_actor();
    NEW.updated_by := zg_current_actor();
    NEW.updated_at := clock_timestamp();
    v_action := 'secret:created';
    v_tenant := NEW.tenant_id;
    v_target := NEW.id;
    v_prev := NULL;
    v_next := jsonb_build_object(
      'name', NEW.name, 'provider', NEW.provider,
      'storage_kind', NEW.storage_kind, 'last4', NEW.last4,
      'key_version', NEW.key_version
    );
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.updated_by := zg_current_actor();
    NEW.updated_at := clock_timestamp();
    v_action := 'secret:rotated';
    v_tenant := NEW.tenant_id;
    v_target := NEW.id;
    v_prev := jsonb_build_object(
      'name', OLD.name, 'provider', OLD.provider,
      'storage_kind', OLD.storage_kind, 'last4', OLD.last4,
      'key_version', OLD.key_version
    );
    v_next := jsonb_build_object(
      'name', NEW.name, 'provider', NEW.provider,
      'storage_kind', NEW.storage_kind, 'last4', NEW.last4,
      'key_version', NEW.key_version
    );
  ELSIF TG_OP = 'DELETE' THEN
    v_action := 'secret:deleted';
    v_tenant := OLD.tenant_id;
    v_target := OLD.id;
    v_prev := jsonb_build_object(
      'name', OLD.name, 'provider', OLD.provider,
      'storage_kind', OLD.storage_kind, 'last4', OLD.last4,
      'key_version', OLD.key_version
    );
    v_next := NULL;
  END IF;

  INSERT INTO governance_audit_log (
    tenant_id, actor, action, target_table, target_id, previous_state, new_state, reason
  ) VALUES (
    v_tenant, zg_current_actor(), v_action, 'tenant_secrets', v_target,
    v_prev, v_next, 'tenant secret ' || split_part(v_action, ':', 2)
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_audit_tenant_secrets
  BEFORE INSERT OR UPDATE OR DELETE ON tenant_secrets
  FOR EACH ROW EXECUTE FUNCTION zg_audit_tenant_secrets();

-- ---------------------------------------------------------------------------
-- 4. Per-tenant escalation policy (ADR-0004 D2-D4, ESC-2)
-- ---------------------------------------------------------------------------

-- Returns TRUE for loopback and local compose service hosts (no external egress).
CREATE FUNCTION zg_is_local_endpoint(p_url TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
  v_host TEXT;
BEGIN
  IF p_url IS NULL OR btrim(p_url) = '' THEN
    RETURN TRUE;
  END IF;
  -- Extract host from http(s)://[host][:port][/...]
  v_host := lower(regexp_replace(btrim(p_url), '^https?://([^/:?#]+).*$','\1'));
  -- Handle bracketed IPv6 like [::1]
  IF left(btrim(p_url), 9) ~* '^https?://\[' THEN
    v_host := lower(regexp_replace(btrim(p_url), '^https?://\[([^\]]+)\].*$', '\1'));
  END IF;
  RETURN v_host IN (
    'localhost', '127.0.0.1', '::1', '0.0.0.0',
    'llm-chat', 'llm-embed', 'ollama', 'vllm', 'llama-cpp', 'zettel-llm'
  ) OR v_host LIKE '%.local' OR v_host LIKE '%.internal';
END;
$$;

GRANT EXECUTE ON FUNCTION zg_is_local_endpoint(TEXT) TO zg_api, zg_worker, zg_admin;

CREATE TABLE tenant_escalation_policy (
  tenant_id UUID PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'none' CHECK (mode IN ('none', 'shadow', 'live')),
  endpoint_kind TEXT NOT NULL DEFAULT 'openai_compatible'
    CHECK (endpoint_kind IN ('openai_compatible', 'anthropic', 'stub')),
  endpoint_url TEXT,
  model_id TEXT,
  model_family TEXT,
  secret_name TEXT,
  credential_ref TEXT,
  triggers JSONB NOT NULL DEFAULT '{"on_contradictions":true,"on_max_hops":true,"on_ambiguity":true,"ambiguity_margin":0.15}'::jsonb,
  timeout_ms INT NOT NULL DEFAULT 15000 CHECK (timeout_ms BETWEEN 500 AND 120000),
  max_output_tokens INT NOT NULL DEFAULT 512 CHECK (max_output_tokens BETWEEN 32 AND 8192),
  max_escalations_per_hour INT NOT NULL DEFAULT 60 CHECK (max_escalations_per_hour BETWEEN 0 AND 100000),
  monthly_token_cap INT NOT NULL DEFAULT 2000000 CHECK (monthly_token_cap BETWEEN 0 AND 1000000000),
  external_egress_consent BOOLEAN NOT NULL DEFAULT FALSE,
  consent_recorded_by TEXT,
  consent_recorded_at TIMESTAMPTZ,
  last_test_at TIMESTAMPTZ,
  last_test_result JSONB,
  updated_by TEXT NOT NULL DEFAULT zg_current_actor(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT chk_escalation_consent_fields CHECK (
    external_egress_consent = (consent_recorded_by IS NOT NULL AND consent_recorded_at IS NOT NULL)
  )
);

ALTER TABLE tenant_escalation_policy ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_tenant_escalation_policy_read ON tenant_escalation_policy FOR SELECT
  USING (tenant_id = zg_current_tenant() OR zg_is_admin());
CREATE POLICY p_tenant_escalation_policy_write ON tenant_escalation_policy FOR ALL TO zg_api, zg_admin
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON tenant_escalation_policy FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_escalation_policy TO zg_api, zg_admin;
GRANT SELECT ON tenant_escalation_policy TO zg_worker;

-- Collects all teacher families configured or recorded for a tenant (ADR-0004 D3).
CREATE FUNCTION zg_tenant_teacher_families(p_tenant_id UUID) RETURNS TEXT[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_fams TEXT[] := ARRAY[]::TEXT[];
  v_mode TEXT;
  v_fam TEXT;
  v_rec RECORD;
BEGIN
  SELECT teacher_mode, lower(btrim(teacher_family))
    INTO v_mode, v_fam
  FROM tenant_sleep_policy
  WHERE tenant_id = p_tenant_id;

  IF NOT FOUND THEN
    -- Default tenant sleep policy uses Claude via API (ADR-0002, ADR-0004 D3).
    v_fams := array_append(v_fams, 'claude');
  ELSIF v_mode <> 'none' AND v_fam IS NOT NULL AND v_fam <> '' THEN
    v_fams := array_append(v_fams, v_fam);
  END IF;

  FOR v_rec IN
    SELECT DISTINCT lower(btrim(teacher_model)) AS m
    FROM teacher_agents
    WHERE tenant_id = p_tenant_id AND revoked_at IS NULL AND btrim(teacher_model) <> ''
  LOOP
    v_fams := array_append(v_fams, v_rec.m);
  END LOOP;

  FOR v_rec IN
    SELECT DISTINCT lower(btrim(teacher_model)) AS m
    FROM sleep_verdicts
    WHERE tenant_id = p_tenant_id AND btrim(teacher_model) <> ''
  LOOP
    v_fams := array_append(v_fams, v_rec.m);
  END LOOP;

  RETURN v_fams;
END;
$$;

REVOKE ALL ON FUNCTION zg_tenant_teacher_families(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_tenant_teacher_families(UUID) TO zg_api, zg_worker, zg_admin;

-- Guard + hash-chain audit trigger for tenant_escalation_policy.
CREATE FUNCTION zg_guard_and_audit_escalation_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_fam TEXT;
  v_teacher TEXT;
BEGIN
  NEW.model_family := nullif(lower(btrim(coalesce(NEW.model_family, ''))), '');
  NEW.model_id := nullif(btrim(coalesce(NEW.model_id, '')), '');
  NEW.endpoint_url := nullif(btrim(coalesce(NEW.endpoint_url, '')), '');
  NEW.secret_name := nullif(btrim(coalesce(NEW.secret_name, '')), '');
  NEW.credential_ref := nullif(btrim(coalesce(NEW.credential_ref, '')), '');

  -- ADR-0004 D3: escalation family must not match any configured/recorded teacher family.
  IF NEW.model_family IS NOT NULL THEN
    FOREACH v_teacher IN ARRAY zg_tenant_teacher_families(NEW.tenant_id) LOOP
      IF position(NEW.model_family IN v_teacher) > 0 OR position(v_teacher IN NEW.model_family) > 0 THEN
        PERFORM zg_deny(
          'ERR-CROSS-FAMILY',
          format(
            'escalation family %s conflicts with tenant teacher %s (ADR-0004 D3; move the teacher to another family first)',
            NEW.model_family, v_teacher
          )
        );
      END IF;
    END LOOP;
  END IF;

  -- ADR-0004 D4: hosted endpoints require recorded external_egress_consent for shadow/live.
  IF NEW.mode IN ('shadow', 'live')
     AND NEW.endpoint_kind <> 'stub'
     AND NOT zg_is_local_endpoint(NEW.endpoint_url)
     AND NOT NEW.external_egress_consent THEN
    PERFORM zg_deny(
      'ERR-EGRESS-CONSENT',
      'external_egress_consent is required before enabling shadow or live mode on a hosted escalation endpoint (ADR-0004 D4)'
    );
  END IF;

  NEW.updated_at := clock_timestamp();
  NEW.updated_by := zg_current_actor();

  INSERT INTO governance_audit_log (
    tenant_id, actor, action, target_table, target_id, previous_state, new_state, reason
  ) VALUES (
    NEW.tenant_id,
    zg_current_actor(),
    'escalation_policy:' || lower(TG_OP),
    'tenant_escalation_policy',
    NEW.tenant_id,
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END,
    to_jsonb(NEW),
    'tenant escalation policy changed'
  );

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_and_audit_escalation_policy
  BEFORE INSERT OR UPDATE ON tenant_escalation_policy
  FOR EACH ROW EXECUTE FUNCTION zg_guard_and_audit_escalation_policy();

-- Extend ADR-0001 D10 / ADR-0004 D3 cross-family check to be two-way per tenant:
-- submitting a teacher verdict or starting a sleep run fails if the teacher's model
-- shares a family with either global online_model_families OR the tenant's escalation model.
CREATE OR REPLACE FUNCTION zg_assert_cross_family(p_model text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  fam text;
  v_esc_fam text;
  v_tenant uuid;
BEGIN
  IF p_model IS NULL OR btrim(p_model) = '' THEN
    PERFORM zg_deny('ERR-TEACHER', 'teacher_model is required');
  END IF;

  FOR fam IN
    SELECT btrim(f) FROM system_config,
      regexp_split_to_table(coalesce(value_text, ''), ',') AS f
    WHERE key = 'online_model_families' AND btrim(f) <> ''
  LOOP
    IF position(lower(fam) IN lower(p_model)) > 0 THEN
      PERFORM zg_deny('ERR-CROSS-FAMILY',
        format('teacher %s shares the %s family with an online model (anchor:prefer_cross_family_teacher)', p_model, fam));
    END IF;
  END LOOP;

  v_tenant := zg_current_tenant();
  IF v_tenant IS NOT NULL THEN
    SELECT lower(btrim(model_family)) INTO v_esc_fam
    FROM tenant_escalation_policy
    WHERE tenant_id = v_tenant
      AND mode <> 'none'
      AND model_family IS NOT NULL
      AND btrim(model_family) <> '';

    IF v_esc_fam IS NOT NULL AND position(v_esc_fam IN lower(p_model)) > 0 THEN
      PERFORM zg_deny('ERR-CROSS-FAMILY',
        format('teacher %s shares the %s family with this tenant''s escalation model (ADR-0004 D3)', p_model, v_esc_fam));
    END IF;
  END IF;
END;
$$;

-- Also prevent saving a tenant_sleep_policy whose teacher_family collides with an active escalation policy.
CREATE FUNCTION zg_guard_sleep_policy_cross_family() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_esc_fam TEXT;
BEGIN
  NEW.teacher_family := lower(btrim(coalesce(NEW.teacher_family, 'claude')));
  IF NEW.teacher_mode <> 'none' THEN
    SELECT lower(btrim(model_family)) INTO v_esc_fam
    FROM tenant_escalation_policy
    WHERE tenant_id = NEW.tenant_id
      AND mode <> 'none'
      AND model_family IS NOT NULL
      AND btrim(model_family) <> '';

    IF v_esc_fam IS NOT NULL
       AND (position(v_esc_fam IN NEW.teacher_family) > 0 OR position(NEW.teacher_family IN v_esc_fam) > 0) THEN
      PERFORM zg_deny(
        'ERR-CROSS-FAMILY',
        format('teacher family %s conflicts with active escalation model family %s (ADR-0004 D3)', NEW.teacher_family, v_esc_fam)
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_sleep_policy_cross_family
  BEFORE INSERT OR UPDATE ON tenant_sleep_policy
  FOR EACH ROW EXECUTE FUNCTION zg_guard_sleep_policy_cross_family();

-- ---------------------------------------------------------------------------
-- 5. Escalation shadow results & usage cap events (ADR-0004 ESC-3)
-- ---------------------------------------------------------------------------

CREATE TABLE escalation_shadow_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  recall_id UUID NOT NULL,
  trigger_reason TEXT NOT NULL CHECK (trigger_reason IN ('contradictions', 'max_hops', 'ambiguity')),
  fast_model TEXT NOT NULL,
  fast_answer TEXT NOT NULL,
  fast_latency_ms INT NOT NULL CHECK (fast_latency_ms >= 0),
  fast_citation_count INT NOT NULL DEFAULT 0 CHECK (fast_citation_count >= 0),
  escalation_model TEXT NOT NULL,
  escalation_family TEXT NOT NULL,
  escalation_answer TEXT,
  escalation_latency_ms INT CHECK (escalation_latency_ms IS NULL OR escalation_latency_ms >= 0),
  escalation_citation_count INT NOT NULL DEFAULT 0 CHECK (escalation_citation_count >= 0),
  estimated_tokens INT NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
  status TEXT NOT NULL CHECK (status IN ('ok', 'timeout', 'error', 'skipped')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_escalation_shadow_tenant_created
  ON escalation_shadow_results (tenant_id, created_at DESC);

ALTER TABLE escalation_shadow_results ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_escalation_shadow_tenant ON escalation_shadow_results
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON escalation_shadow_results FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON escalation_shadow_results TO zg_api, zg_worker, zg_admin;

CREATE TABLE escalation_usage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  recall_id UUID NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shadow', 'live')),
  trigger_reason TEXT NOT NULL CHECK (trigger_reason IN ('contradictions', 'max_hops', 'ambiguity')),
  model_id TEXT NOT NULL,
  model_family TEXT NOT NULL,
  estimated_tokens INT NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
  latency_ms INT NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_escalation_usage_tenant_created
  ON escalation_usage_events (tenant_id, created_at DESC);

ALTER TABLE escalation_usage_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_escalation_usage_tenant ON escalation_usage_events
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON escalation_usage_events FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON escalation_usage_events TO zg_api, zg_worker, zg_admin;
