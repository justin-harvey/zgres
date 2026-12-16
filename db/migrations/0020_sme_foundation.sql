-- SME-1: Multi-Channel SME foundation schema (ADR-0003 D1, D2, D3, D7).
--
-- Numbered 0020 so core M7/M8 migrations (0015..0019) merge cleanly without
-- filename collisions. Extends atomic_notes and memory_edges in place and adds
-- tenant-isolated SME tables, Postgres-first idempotency and ingest queue.

-- ---------------------------------------------------------------------------
-- 1. Extend atomic_notes and memory_edges (ADR-0003 D1, D7)
-- ---------------------------------------------------------------------------

ALTER TABLE atomic_notes
  ADD COLUMN title TEXT,
  ADD COLUMN source_event_id TEXT,
  ADD COLUMN external_ref_id TEXT,
  ADD COLUMN content_hash VARCHAR(64),
  ADD COLUMN created_by_role TEXT
    CHECK (created_by_role IS NULL OR created_by_role IN ('founder', 'admin', 'employee', 'external')),
  ADD COLUMN mention_count INT NOT NULL DEFAULT 1
    CHECK (mention_count >= 0),
  ADD COLUMN explicit_priority SMALLINT
    CHECK (explicit_priority IS NULL OR explicit_priority BETWEEN 1 AND 4);

-- One active note per external artifact section; superseded revisions keep full
-- append-only history (axiom:raw_note_immutability, ADR-0003 D1).
CREATE UNIQUE INDEX idx_atomic_notes_tenant_external_ref
  ON atomic_notes (tenant_id, external_ref_id)
  WHERE external_ref_id IS NOT NULL AND status = 'active';

CREATE INDEX idx_atomic_notes_tenant_ring_tier
  ON atomic_notes (tenant_id, ring, effective_tier)
  WHERE status = 'active';

-- Extend memory_edges relation_type CHECK with doc 06 edge types.
ALTER TABLE memory_edges DROP CONSTRAINT IF EXISTS memory_edges_relation_type_check;
ALTER TABLE memory_edges ADD CONSTRAINT memory_edges_relation_type_check
  CHECK (relation_type IN (
    'extends', 'contradicts', 'exemplifies', 'depends_on',
    'superseded_by', 'duplicate_of', 'topical_association',
    'supports', 'refines'
  ));

-- ---------------------------------------------------------------------------
-- 2. SME tenant registry and platform identities
-- ---------------------------------------------------------------------------

CREATE TABLE tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  founder_preferred_channel TEXT NOT NULL DEFAULT 'slack'
    CHECK (founder_preferred_channel IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  internal_user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('founder', 'admin', 'employee', 'external')),
  platform TEXT NOT NULL
    CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  platform_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_identities_tenant_platform_user UNIQUE (tenant_id, platform, platform_user_id)
);

-- ---------------------------------------------------------------------------
-- 3. Escalations, living wiki, compaction runs, workflow friction
-- ---------------------------------------------------------------------------

CREATE TABLE escalations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  source_event JSONB NOT NULL,
  employee_question TEXT NOT NULL,
  detected_gap TEXT NOT NULL,
  candidate_note_ids UUID[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'edited_and_approved', 'rejected')),
  routed_platform TEXT NOT NULL
    CHECK (routed_platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  founder_response TEXT,
  locked_note_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  resolved_at TIMESTAMPTZ,
  FOREIGN KEY (locked_note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE SET NULL
);

CREATE INDEX idx_escalations_tenant_status
  ON escalations (tenant_id, status, created_at DESC);

CREATE TABLE wiki_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  markdown_body TEXT NOT NULL,
  source_note_ids UUID[] NOT NULL DEFAULT '{}',
  version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_wiki_documents_tenant_slug UNIQUE (tenant_id, slug)
);

CREATE TABLE compaction_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  sleep_run_id UUID REFERENCES sleep_runs (id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  completed_at TIMESTAMPTZ,
  nodes_merged INT NOT NULL DEFAULT 0,
  conflicts_flagged INT NOT NULL DEFAULT 0,
  nodes_promoted INT NOT NULL DEFAULT 0,
  nodes_decayed INT NOT NULL DEFAULT 0,
  diff_summary JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_compaction_runs_tenant_completed
  ON compaction_runs (tenant_id, completed_at DESC NULLS LAST);

CREATE TABLE workflow_friction_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  platform TEXT NOT NULL
    CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  external_ref_id TEXT NOT NULL,
  friction_type TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_workflow_friction_tenant_ref
  ON workflow_friction_events (tenant_id, external_ref_id, friction_type);

-- ---------------------------------------------------------------------------
-- 4. Postgres-first idempotency cache and async ingest queue (ADR-0003 D2)
-- ---------------------------------------------------------------------------

CREATE UNLOGGED TABLE sme_event_idempotency (
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  platform TEXT NOT NULL
    CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  event_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp() + INTERVAL '24 hours',
  PRIMARY KEY (tenant_id, platform, event_id)
);

CREATE INDEX idx_sme_event_idempotency_expires
  ON sme_event_idempotency (expires_at);

CREATE TABLE sme_ingest_queue (
  id BIGSERIAL PRIMARY KEY,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  event_id TEXT NOT NULL,
  platform TEXT NOT NULL
    CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX idx_sme_ingest_queue_pending
  ON sme_ingest_queue (tenant_id, id)
  WHERE status = 'pending';

-- ---------------------------------------------------------------------------
-- 5. Row-Level Security and Grants (default deny, ADR-0001 D5, ADR-0003 D3)
-- ---------------------------------------------------------------------------

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_tenants_read ON tenants FOR SELECT
  USING (id = zg_current_tenant() OR zg_is_admin());
CREATE POLICY p_tenants_write ON tenants FOR ALL
  USING (id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (id = zg_current_tenant() OR zg_is_admin());

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'identities', 'escalations', 'wiki_documents', 'compaction_runs',
    'workflow_friction_events', 'sme_event_idempotency', 'sme_ingest_queue'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY p_%s_tenant ON %I USING (tenant_id = zg_current_tenant()) WITH CHECK (zg_tenant_can_write(tenant_id))',
      t, t
    );
  END LOOP;
END $$;

REVOKE ALL ON tenants, identities, escalations, wiki_documents, compaction_runs,
  workflow_friction_events, sme_event_idempotency, sme_ingest_queue FROM PUBLIC;

GRANT USAGE ON SEQUENCE sme_ingest_queue_id_seq TO zg_api, zg_worker, zg_admin;

GRANT SELECT ON tenants TO zg_api, zg_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants TO zg_admin;

GRANT SELECT, INSERT, UPDATE, DELETE ON identities, escalations, wiki_documents,
  compaction_runs, workflow_friction_events, sme_event_idempotency, sme_ingest_queue
  TO zg_api, zg_worker, zg_admin;
