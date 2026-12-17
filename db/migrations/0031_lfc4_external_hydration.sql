-- LFC-4: targeted external hydration bridge (ADR-0006 D4; ADR-0004 D4-D5).
--
-- Pointer handoff (the default) needs no schema: recall returns the upstream
-- `external_ref_id`s and `source_uri`s and the host agent fetches them itself.
-- This migration adds the optional governed federation proxy: per projection
-- source, an upstream MCP endpoint zgres may call on the caller's behalf to
-- fetch one high-fidelity node.
--
-- Adds to `external_graph_sources`:
--   federation_url          Streamable HTTP MCP endpoint (https; http only for
--                           local endpoints, see zg_is_local_endpoint).
--   federation_tool         Tool called with {graph_id, node_id}; default get_node.
--   federation_secret_name  Optional tenant_secrets name sent as a Bearer token.
--   federation_timeout_ms   Per call.
--   federation_enabled      Off by default.
--   federation_egress_consent (+ recorded_by/at): required before enabling a
--                           non-local endpoint, like ADR-0004 D4.
--
-- The host allow-list (ZG_FEDERATION_ALLOWED_HOSTS) and Tier 0 masking are
-- enforced in code at call time; every call writes an `lfc:external_hydration`
-- row to the hash-chained governance_audit_log. Upstream text is never stored.
-- Every change to these columns writes an `lfc:federation_config` audit row.

ALTER TABLE external_graph_sources
  ADD COLUMN federation_url TEXT
    CHECK (federation_url IS NULL OR (federation_url ~ '^https?://' AND length(federation_url) <= 2048)),
  ADD COLUMN federation_tool TEXT NOT NULL DEFAULT 'get_node'
    CHECK (federation_tool ~ '^[A-Za-z0-9_.-]{1,64}$'),
  ADD COLUMN federation_secret_name TEXT
    CHECK (federation_secret_name IS NULL OR length(federation_secret_name) BETWEEN 1 AND 128),
  ADD COLUMN federation_timeout_ms INT NOT NULL DEFAULT 10000
    CHECK (federation_timeout_ms BETWEEN 500 AND 60000),
  ADD COLUMN federation_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN federation_egress_consent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN federation_consent_recorded_by TEXT,
  ADD COLUMN federation_consent_recorded_at TIMESTAMPTZ,
  ADD CONSTRAINT chk_federation_consent_fields CHECK (
    federation_egress_consent =
      (federation_consent_recorded_by IS NOT NULL AND federation_consent_recorded_at IS NOT NULL)
  ),
  ADD CONSTRAINT chk_federation_enabled_needs_url CHECK (
    NOT federation_enabled OR federation_url IS NOT NULL
  );

CREATE FUNCTION zg_guard_and_audit_federation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.federation_url IS NOT DISTINCT FROM OLD.federation_url
     AND NEW.federation_tool IS NOT DISTINCT FROM OLD.federation_tool
     AND NEW.federation_secret_name IS NOT DISTINCT FROM OLD.federation_secret_name
     AND NEW.federation_timeout_ms IS NOT DISTINCT FROM OLD.federation_timeout_ms
     AND NEW.federation_enabled IS NOT DISTINCT FROM OLD.federation_enabled
     AND NEW.federation_egress_consent IS NOT DISTINCT FROM OLD.federation_egress_consent THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.federation_url IS NULL AND NOT NEW.federation_enabled THEN
    RETURN NEW;
  END IF;

  NEW.federation_url := nullif(btrim(coalesce(NEW.federation_url, '')), '');
  NEW.federation_secret_name := nullif(btrim(coalesce(NEW.federation_secret_name, '')), '');

  IF NEW.federation_url IS NOT NULL
     AND NEW.federation_url !~ '^https://'
     AND NOT zg_is_local_endpoint(NEW.federation_url) THEN
    PERFORM zg_deny('ERR-FEDERATION-URL', 'federation_url must use https unless the endpoint is local');
  END IF;
  IF NEW.federation_url ~ '^https?://[^/]*@' THEN
    PERFORM zg_deny('ERR-FEDERATION-URL', 'federation_url must not carry credentials');
  END IF;

  -- ADR-0004 D4 applied to federation: no egress to a hosted endpoint without consent.
  IF NEW.federation_enabled
     AND NOT zg_is_local_endpoint(NEW.federation_url)
     AND NOT NEW.federation_egress_consent THEN
    PERFORM zg_deny(
      'ERR-EGRESS-CONSENT',
      'federation_egress_consent is required before enabling federation to a hosted endpoint (ADR-0006 D4, ADR-0004 D4)'
    );
  END IF;

  INSERT INTO governance_audit_log (
    tenant_id, actor, action, target_table, target_id, previous_state, new_state, reason
  ) VALUES (
    NEW.tenant_id,
    zg_current_actor(),
    'lfc:federation_config',
    'external_graph_sources',
    NEW.id,
    CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object(
      'federation_url', OLD.federation_url, 'federation_tool', OLD.federation_tool,
      'federation_secret_name', OLD.federation_secret_name,
      'federation_timeout_ms', OLD.federation_timeout_ms,
      'federation_enabled', OLD.federation_enabled,
      'federation_egress_consent', OLD.federation_egress_consent) END,
    jsonb_build_object(
      'federation_url', NEW.federation_url, 'federation_tool', NEW.federation_tool,
      'federation_secret_name', NEW.federation_secret_name,
      'federation_timeout_ms', NEW.federation_timeout_ms,
      'federation_enabled', NEW.federation_enabled,
      'federation_egress_consent', NEW.federation_egress_consent),
    'external hydration federation config changed'
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_and_audit_federation
  BEFORE INSERT OR UPDATE ON external_graph_sources
  FOR EACH ROW EXECUTE FUNCTION zg_guard_and_audit_federation();
