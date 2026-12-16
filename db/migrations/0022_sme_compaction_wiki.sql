-- SME-4: "Beauty Sleep" compaction extensions, living SOP wiki and deflection
-- telemetry (doc 06 §5 Flow D, §6; ADR-0003 D1, D6, D7).

-- ---------------------------------------------------------------------------
-- 1. Track decay timestamp on malleable notes (quarantine grace preserved)
-- ---------------------------------------------------------------------------

ALTER TABLE atomic_notes
  ADD COLUMN IF NOT EXISTS decayed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_atomic_notes_sme_decay_candidates
  ON atomic_notes (tenant_id, coalesce(last_touched_at, created_at))
  WHERE status = 'active' AND effective_tier = 2 AND human_verified = false;

-- ---------------------------------------------------------------------------
-- 2. Direct-query deflection telemetry (GET /api/v1/metrics/deflection)
-- ---------------------------------------------------------------------------

CREATE TABLE sme_query_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  event_id TEXT NOT NULL,
  platform TEXT NOT NULL
    CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  outcome TEXT NOT NULL
    CHECK (outcome IN ('answered', 'escalated')),
  top_similarity NUMERIC(5,4),
  escalation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_sme_query_events_tenant_created
  ON sme_query_events (tenant_id, created_at DESC);

ALTER TABLE sme_query_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_sme_query_events_tenant ON sme_query_events
  USING (tenant_id = zg_current_tenant())
  WITH CHECK (zg_tenant_can_write(tenant_id));

REVOKE ALL ON sme_query_events FROM PUBLIC;
GRANT SELECT, INSERT ON sme_query_events TO zg_api, zg_worker, zg_admin;
