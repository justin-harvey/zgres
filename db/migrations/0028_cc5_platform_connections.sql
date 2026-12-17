-- CC-5: Platform connections and backfill (ADR-0005 D4 path 3, D5, CC-5).
--
-- Adds:
--   1. `platform_connections`: one row per connected Slack workspace, Discord
--      guild or ClickUp workspace, with the privacy notice the admin confirmed,
--      the live-capture toggle, and disconnect bookkeeping. Credentials live
--      in `tenant_secrets` (names `platform.<connection id>.<kind>`), never here.
--   2. `import_jobs` columns for platform backfill batches: `connection_id`,
--      `scope` (channels + date range), progress counters and a `progress`
--      phase snapshot the Control Center polls.
--   3. `tenant_secrets.provider` gains 'slack', 'discord', 'clickup'.
--   4. `zg_platform_connection_route(id)`: SECURITY DEFINER lookup the
--      per-connection webhook URL uses to find its tenant BEFORE signature
--      verification. It returns routing fields only, never credentials, and
--      the caller then verifies the signature with that tenant's own secret.
--   5. `zg_platform_disconnect(id, remove_notes)`: SECURITY DEFINER disconnect.
--      Deletes the connection's secrets (audited by the tenant_secrets
--      trigger), rejects its pending proposals, and, when the admin chooses
--      "remove", quarantines the Tier 2 notes its backfills published
--      (quarantine keeps the normal grace period; Tier 0/1 rules are never
--      touched). One hash-chained `governance_audit_log` row records it.

-- ---------------------------------------------------------------------------
-- 1. Platform connections
-- ---------------------------------------------------------------------------

CREATE TABLE platform_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'discord', 'clickup')),
  display_name TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 255),
  external_workspace_id TEXT NOT NULL CHECK (length(btrim(external_workspace_id)) BETWEEN 1 AND 128),
  external_workspace_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected')),
  live_capture BOOLEAN NOT NULL DEFAULT TRUE,
  privacy_notice_version TEXT NOT NULL,
  privacy_confirmed_by TEXT NOT NULL DEFAULT zg_current_actor(),
  privacy_confirmed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_backfill_at TIMESTAMPTZ,
  disconnected_by TEXT,
  disconnected_at TIMESTAMPTZ,
  removed_notes BOOLEAN,
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- One active connection per tenant + workspace; reconnecting after a
-- disconnect creates a fresh row.
CREATE UNIQUE INDEX uq_platform_connections_active
  ON platform_connections (tenant_id, platform, external_workspace_id)
  WHERE status = 'active';

CREATE INDEX idx_platform_connections_tenant
  ON platform_connections (tenant_id, created_at DESC);

ALTER TABLE platform_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_platform_connections_tenant ON platform_connections
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON platform_connections FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON platform_connections TO zg_api, zg_admin;
GRANT SELECT ON platform_connections TO zg_worker;

-- ---------------------------------------------------------------------------
-- 2. Backfill batches reuse import_jobs (source_kind = 'platform')
-- ---------------------------------------------------------------------------

ALTER TABLE import_jobs
  ADD COLUMN connection_id UUID REFERENCES platform_connections(id) ON DELETE SET NULL,
  ADD COLUMN scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN items_scanned INT NOT NULL DEFAULT 0 CHECK (items_scanned >= 0),
  ADD COLUMN items_captured INT NOT NULL DEFAULT 0 CHECK (items_captured >= 0),
  ADD COLUMN items_dropped INT NOT NULL DEFAULT 0 CHECK (items_dropped >= 0),
  ADD COLUMN drop_reasons JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN progress JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX idx_import_jobs_connection
  ON import_jobs (tenant_id, connection_id, created_at DESC)
  WHERE connection_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Platform credential providers
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_secrets DROP CONSTRAINT tenant_secrets_provider_check;
ALTER TABLE tenant_secrets ADD CONSTRAINT tenant_secrets_provider_check
  CHECK (provider IN ('anthropic', 'openai', 'mistral', 'gemini', 'openrouter', 'local', 'custom',
                      'slack', 'discord', 'clickup'));

-- ---------------------------------------------------------------------------
-- 4. Webhook routing lookup (no credentials, active connections only)
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_platform_connection_route(p_connection_id UUID)
RETURNS TABLE (
  tenant_id UUID,
  platform TEXT,
  external_workspace_id TEXT,
  live_capture BOOLEAN
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT c.tenant_id, c.platform, c.external_workspace_id, c.live_capture
    FROM platform_connections c
   WHERE c.id = p_connection_id
     AND c.status = 'active';
$$;

REVOKE ALL ON FUNCTION zg_platform_connection_route(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_platform_connection_route(UUID) TO zg_api, zg_admin;

-- ---------------------------------------------------------------------------
-- 5. Disconnect
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_platform_disconnect(
  p_connection_id UUID,
  p_remove_notes BOOLEAN DEFAULT FALSE
) RETURNS TABLE (
  connection_id UUID,
  secrets_deleted INT,
  proposals_rejected INT,
  notes_quarantined INT,
  notes_kept_locked INT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant UUID := zg_current_tenant();
  v_actor TEXT := zg_current_actor();
  v_conn platform_connections%ROWTYPE;
  v_secrets INT := 0;
  v_rejected INT := 0;
  v_quarantined INT := 0;
  v_locked INT := 0;
  v_prev_override TEXT;
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'session tenant is not set');
  END IF;

  SELECT * INTO v_conn
    FROM platform_connections c
   WHERE c.id = p_connection_id
     AND c.tenant_id = v_tenant
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: connection % not found', p_connection_id
      USING ERRCODE = 'P0002';
  END IF;
  IF v_conn.status <> 'active' THEN
    RAISE EXCEPTION 'ERR-CONFLICT: connection % is already disconnected', p_connection_id
      USING ERRCODE = '23505';
  END IF;

  -- Credentials: drop every secret this connection owns (audited by trigger).
  DELETE FROM tenant_secrets s
   WHERE s.tenant_id = v_tenant
     AND s.name LIKE 'platform.' || p_connection_id::text || '.%';
  GET DIAGNOSTICS v_secrets = ROW_COUNT;

  -- Review queue: nothing from a disconnected source stays pending.
  UPDATE proposed_notes p
     SET status = 'rejected',
         reviewed_by = v_actor,
         reviewed_at = clock_timestamp(),
         review_note = 'source platform disconnected',
         updated_at = clock_timestamp()
    FROM import_jobs j
   WHERE j.id = p.import_job_id
     AND j.tenant_id = v_tenant
     AND j.connection_id = p_connection_id
     AND p.tenant_id = v_tenant
     AND p.status = 'pending';
  GET DIAGNOSTICS v_rejected = ROW_COUNT;

  -- Locked rules from this source are always kept and reported.
  SELECT count(*)::int INTO v_locked
    FROM proposed_notes p
    JOIN import_jobs j ON j.id = p.import_job_id
    JOIN atomic_notes n ON n.id = p.published_note_id
   WHERE j.tenant_id = v_tenant
     AND j.connection_id = p_connection_id
     AND n.tenant_id = v_tenant
     AND n.status = 'active'
     AND n.effective_tier < 2;

  IF coalesce(p_remove_notes, FALSE) THEN
    v_prev_override := coalesce(current_setting('zettel.governance_override', true), '');
    PERFORM set_config('zettel.governance_override', 'human_admin', true);
    BEGIN
      UPDATE atomic_notes n
         SET status = 'quarantined',
             status_changed_at = clock_timestamp()
        FROM proposed_notes p
        JOIN import_jobs j ON j.id = p.import_job_id
       WHERE n.id = p.published_note_id
         AND j.tenant_id = v_tenant
         AND j.connection_id = p_connection_id
         AND n.tenant_id = v_tenant
         AND n.status = 'active'
         AND n.effective_tier = 2;
      GET DIAGNOSTICS v_quarantined = ROW_COUNT;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('zettel.governance_override', v_prev_override, true);
      RAISE;
    END;
    PERFORM set_config('zettel.governance_override', v_prev_override, true);
  END IF;

  UPDATE platform_connections c
     SET status = 'disconnected',
         live_capture = FALSE,
         disconnected_by = v_actor,
         disconnected_at = clock_timestamp(),
         removed_notes = coalesce(p_remove_notes, FALSE),
         updated_at = clock_timestamp()
   WHERE c.id = p_connection_id;

  INSERT INTO governance_audit_log (
    tenant_id, actor, action, target_table, target_id,
    previous_state, new_state, reason
  ) VALUES (
    v_tenant, v_actor, 'platform:disconnected', 'platform_connections', p_connection_id,
    jsonb_build_object('status', v_conn.status, 'platform', v_conn.platform,
                       'external_workspace_id', v_conn.external_workspace_id),
    jsonb_build_object('status', 'disconnected', 'remove_notes', coalesce(p_remove_notes, FALSE),
                       'secrets_deleted', v_secrets, 'proposals_rejected', v_rejected,
                       'notes_quarantined', v_quarantined, 'notes_kept_locked', v_locked),
    CASE WHEN coalesce(p_remove_notes, FALSE)
      THEN 'disconnected; imported notes removed (quarantined)'
      ELSE 'disconnected; imported notes kept' END
  );

  RETURN QUERY SELECT p_connection_id, v_secrets, v_rejected, v_quarantined, v_locked;
END;
$$;

REVOKE ALL ON FUNCTION zg_platform_disconnect(UUID, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_platform_disconnect(UUID, BOOLEAN) TO zg_api, zg_admin;

-- Connection lifecycle events are audited too (create + live toggle).
CREATE FUNCTION zg_platform_connection_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                      previous_state, new_state, reason)
    VALUES (NEW.tenant_id, zg_current_actor(), 'platform:connected', 'platform_connections', NEW.id,
            NULL,
            jsonb_build_object('platform', NEW.platform, 'external_workspace_id', NEW.external_workspace_id,
                               'live_capture', NEW.live_capture,
                               'privacy_notice_version', NEW.privacy_notice_version),
            'privacy notice confirmed by ' || NEW.privacy_confirmed_by);
  ELSIF TG_OP = 'UPDATE' AND NEW.live_capture IS DISTINCT FROM OLD.live_capture
        AND NEW.status = 'active' THEN
    INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                      previous_state, new_state, reason)
    VALUES (NEW.tenant_id, zg_current_actor(), 'platform:live_capture', 'platform_connections', NEW.id,
            jsonb_build_object('live_capture', OLD.live_capture),
            jsonb_build_object('live_capture', NEW.live_capture),
            CASE WHEN NEW.live_capture THEN 'live capture turned on' ELSE 'live capture turned off' END);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION zg_platform_connection_audit() FROM PUBLIC;

CREATE TRIGGER trg_platform_connection_audit
  AFTER INSERT OR UPDATE ON platform_connections
  FOR EACH ROW EXECUTE FUNCTION zg_platform_connection_audit();
