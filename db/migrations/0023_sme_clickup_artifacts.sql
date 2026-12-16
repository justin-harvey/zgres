-- SME-5: ClickUp & workflow artifact adapter extension (doc 06 §9; ADR-0003 D1, D7).
--
-- 0020_sme_foundation.sql already added 'clickup' to platform CHECK constraints,
-- external_ref_id / content_hash / explicit_priority + active partial unique
-- index on atomic_notes, and workflow_friction_events.
-- This migration adds:
-- 1. atomic_notes.artifact_type ('ticket' | 'doc') for fast Flow D SOP drift
--    cross-comparison between ticket rulings and synced doc sections.
-- 2. sme_doc_sync_state for durable Scheduled Doc Diff Sync polling watermarks.

-- ---------------------------------------------------------------------------
-- 1. Artifact provenance type on atomic_notes
-- ---------------------------------------------------------------------------

ALTER TABLE atomic_notes
  ADD COLUMN IF NOT EXISTS artifact_type TEXT
    CHECK (artifact_type IS NULL OR artifact_type IN ('ticket', 'doc'));

CREATE INDEX IF NOT EXISTS idx_atomic_notes_tenant_artifact_type
  ON atomic_notes (tenant_id, artifact_type, created_at DESC)
  WHERE artifact_type IS NOT NULL AND status = 'active';

-- ---------------------------------------------------------------------------
-- 2. Scheduled Doc Diff Sync watermark state (15-30 min poller, doc 06 §9.1)
-- ---------------------------------------------------------------------------

CREATE TABLE sme_doc_sync_state (
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  platform TEXT NOT NULL
    CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  workspace_id TEXT NOT NULL,
  last_date_updated_ms BIGINT NOT NULL DEFAULT 0 CHECK (last_date_updated_ms >= 0),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, platform, workspace_id)
);

ALTER TABLE sme_doc_sync_state ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_sme_doc_sync_state_tenant ON sme_doc_sync_state
  USING (tenant_id = zg_current_tenant())
  WITH CHECK (zg_tenant_can_write(tenant_id));

REVOKE ALL ON sme_doc_sync_state FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON sme_doc_sync_state TO zg_api, zg_worker, zg_admin;
