-- M1: hash-chained governance_audit_log (ADR-0001 D12).
--
-- row_hash = sha256(prev_hash || canonical row text). One global chain,
-- serialised by a transaction-scoped advisory lock; the id is re-drawn after
-- the lock is held, so id order is chain order even when transactions that
-- drew ids earlier commit later. A plain chain cannot detect truncate and
-- re-chain by the table owner; the Merkle checkpoint in M8 covers that.

CREATE FUNCTION zg_audit_canonical(r governance_audit_log) RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
  SELECT jsonb_build_object(
    'id', r.id,
    'tenant_id', r.tenant_id,
    'actor', r.actor,
    'action', r.action,
    'target_table', r.target_table,
    'target_id', r.target_id,
    'previous_state', r.previous_state,
    'new_state', r.new_state,
    'reason', r.reason,
    'requires_review', r.requires_review,
    'resolves_audit_id', r.resolves_audit_id,
    -- Fixed UTC text so the hash does not depend on the session TimeZone.
    'created_at', to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  )::text
$$;

-- Reads the chain head across all tenants, so it bypasses RLS as the owner.
CREATE FUNCTION zg_audit_head() RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ SELECT row_hash FROM governance_audit_log ORDER BY id DESC LIMIT 1 $$;

CREATE FUNCTION zg_audit_chain_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('zg_governance_audit_chain'));
  NEW.id := nextval(pg_get_serial_sequence('governance_audit_log', 'id'));
  NEW.created_at := clock_timestamp();
  NEW.prev_hash := zg_audit_head();
  NEW.row_hash := sha256(coalesce(NEW.prev_hash, ''::bytea) || convert_to(zg_audit_canonical(NEW), 'UTF8'));
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_audit_chain_insert
  BEFORE INSERT ON governance_audit_log
  FOR EACH ROW EXECUTE FUNCTION zg_audit_chain_insert();

CREATE FUNCTION zg_audit_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM zg_deny('ERR-AUDIT-APPEND-ONLY', 'governance_audit_log rows cannot be updated, deleted or truncated; record a resolving row instead');
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_no_update_delete
  BEFORE UPDATE OR DELETE ON governance_audit_log
  FOR EACH ROW EXECUTE FUNCTION zg_audit_append_only();

CREATE TRIGGER trg_audit_no_truncate
  BEFORE TRUNCATE ON governance_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION zg_audit_append_only();

-- Returns the id of the first row whose hash or link does not verify, or
-- NULL when the whole chain is intact.
CREATE FUNCTION zg_verify_audit_chain() RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  r governance_audit_log;
  v_prev bytea := NULL;
BEGIN
  FOR r IN SELECT * FROM governance_audit_log ORDER BY id LOOP
    IF r.prev_hash IS DISTINCT FROM v_prev
       OR r.row_hash IS DISTINCT FROM sha256(coalesce(r.prev_hash, ''::bytea) || convert_to(zg_audit_canonical(r), 'UTF8')) THEN
      RETURN r.id;
    END IF;
    v_prev := r.row_hash;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Used by guardrail triggers to record every mutation that succeeded only
-- because of the human_admin override. Runs as owner so it can write a row
-- for the affected tenant whatever the session tenant is.
CREATE FUNCTION zg_audit_override(
  p_actor text, p_tenant uuid, p_table text, p_target uuid, p_op text,
  p_old jsonb, p_new jsonb, p_reason text
) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id, previous_state, new_state, reason)
  VALUES (p_tenant, p_actor, 'governance_override:' || lower(p_op), p_table, p_target, p_old, p_new, p_reason)
$$;
