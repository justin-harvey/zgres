-- M7: interactive decision-tree route sessions (doc 04 §1.2, doc 02 Table 9, ADR-0001 D24).
--
-- Extends route_sessions (created in 0003) with resolution metadata and adds a
-- worker-callable sweep function to expire pending sessions past expires_at and
-- prune old terminal rows after a 24-hour retention window (so recently expired
-- sessions still return HTTP 410 Gone instead of 404).

ALTER TABLE route_sessions
  ADD COLUMN resolved_branch_id UUID,
  ADD COLUMN resolved_at TIMESTAMPTZ;

-- Expires pending route sessions past expires_at across all tenants, and deletes
-- terminal (resolved/expired) rows whose expires_at is older than p_retain_hours.
-- Security definer so zg_worker can sweep across tenants without a tenant GUC.
CREATE FUNCTION zg_expire_route_sessions(p_retain_hours int DEFAULT 24)
RETURNS TABLE (expired_count int, deleted_count int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_expired int := 0;
  v_deleted int := 0;
BEGIN
  UPDATE route_sessions
     SET status = 'expired'
   WHERE status = 'pending'
     AND expires_at <= clock_timestamp();
  GET DIAGNOSTICS v_expired = ROW_COUNT;

  DELETE FROM route_sessions
   WHERE status IN ('expired', 'resolved')
     AND expires_at < clock_timestamp() - make_interval(hours => greatest(1, p_retain_hours));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN QUERY SELECT v_expired, v_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION zg_expire_route_sessions(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_expire_route_sessions(int) TO zg_worker, zg_admin;
