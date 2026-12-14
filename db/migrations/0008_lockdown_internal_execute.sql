-- M2 first fix (M1 follow-up): internal SECURITY DEFINER helpers kept the
-- default EXECUTE grant to PUBLIC, so any role could call them directly.
-- Confirmed impact: zg_api could call zg_audit_override(...) and write a
-- forged governance_override:* row into another tenant's audit trail.
--
-- Fix:
--   * New functions no longer get EXECUTE for PUBLIC by default; every later
--     migration grants what each role needs explicitly.
--   * Write helpers (zg_audit_override, zg_sync_effective_tier) and the chain
--     head reader (zg_audit_head) are reachable only from triggers that run
--     as the owner. zg_audit_override is granted to zg_admin only (it is
--     called solely on the human_admin override path) and refuses direct
--     calls outside a trigger.
--   * Read-only tier lookups used by invoker-run guard triggers
--     (zg_note_true_tier, zg_tag_info) are granted to the app roles only,
--     not PUBLIC. They return a tier (and tag tenant) for a known uuid and
--     cannot write.

ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Audit chain: the BEFORE INSERT trigger reads the global chain head, so it
-- runs as the owner. RLS WITH CHECK on the inserted row still applies to the
-- inserting role.
ALTER FUNCTION zg_audit_chain_insert() SECURITY DEFINER SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION zg_audit_head() FROM PUBLIC;

-- Override audit rows: admin path only, and only from inside a guard trigger.
CREATE OR REPLACE FUNCTION zg_audit_override(
  p_actor text, p_tenant uuid, p_table text, p_target uuid, p_op text,
  p_old jsonb, p_new jsonb, p_reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() = 0 THEN
    RAISE EXCEPTION 'zg_audit_override is internal to the guardrail triggers'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id, previous_state, new_state, reason)
  VALUES (p_tenant, p_actor, 'governance_override:' || lower(p_op), p_table, p_target, p_old, p_new, p_reason);
END;
$$;
REVOKE EXECUTE ON FUNCTION zg_audit_override(text, uuid, text, uuid, text, jsonb, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_audit_override(text, uuid, text, uuid, text, jsonb, jsonb, text) TO zg_admin;

-- Tier sync: called from AFTER triggers on note_tags and tags, which now both
-- run as the owner.
ALTER FUNCTION zg_note_tags_sync() SECURITY DEFINER SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION zg_sync_effective_tier(uuid) FROM PUBLIC;

-- Read-only lookups used by the invoker-run guards on atomic_notes and
-- note_tags (those guards stay invoker-run because zg_is_admin() checks the
-- calling role).
REVOKE EXECUTE ON FUNCTION zg_note_true_tier(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION zg_tag_info(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_note_true_tier(uuid) TO zg_api, zg_worker, zg_admin;
GRANT EXECUTE ON FUNCTION zg_tag_info(uuid) TO zg_api, zg_worker, zg_admin;
