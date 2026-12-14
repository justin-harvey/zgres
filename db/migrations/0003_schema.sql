-- M1: tables from doc 02 §2 plus the ADR-0001 D3, D5, D6, D7, D12, D13
-- additions, and the indexes from doc 02 §4.
--
-- tenant_id defaults to the session tenant, so app code never has to pass it;
-- with no tenant set the NOT NULL fails before RLS is even consulted.

CREATE TYPE note_status AS ENUM ('active', 'quarantined', 'pruned', 'superseded');
CREATE TYPE memory_ring AS ENUM ('core', 'connective', 'exterior');

-- ---------------------------------------------------------------------------
-- Control plane (global, not tenant-owned)
-- ---------------------------------------------------------------------------

CREATE TABLE tag_rulesets (
  criticality_tier SMALLINT PRIMARY KEY CHECK (criticality_tier BETWEEN 0 AND 2),
  tier_name TEXT NOT NULL UNIQUE,
  logic_weight NUMERIC(4,2) NOT NULL CHECK (logic_weight BETWEEN 0 AND 1),
  is_immutable BOOLEAN NOT NULL DEFAULT FALSE,
  decay_rate NUMERIC(5,4) NOT NULL CHECK (decay_rate >= 0),
  requires_human_approval BOOLEAN NOT NULL DEFAULT FALSE,
  description TEXT
);

-- ADR-0001 D7 values (doc 02 had 0.0100 for tier 2).
INSERT INTO tag_rulesets VALUES
  (0, 'Immutable Axiom',      1.00, TRUE,  0.0000, TRUE,
   'Absolute axioms, identity bounds, and governance rules. Cannot be pruned or updated programmatically.'),
  (1, 'High-Friction Anchor', 0.80, FALSE, 0.0005, TRUE,
   'High-confidence domain rules and foundational frameworks. High friction to modify.'),
  (2, 'Malleable Fact',       0.40, FALSE, 0.0150, FALSE,
   'Contextual, evolving facts and exploratory hypotheses. Subject to automatic Hebbian decay.');

CREATE TABLE system_config (
  key TEXT PRIMARY KEY,
  value_numeric NUMERIC,
  value_text TEXT,
  description TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('core_likeness_threshold',   0.330, 'Calibrated likeness above which a core candidate reinforces an existing card (doc 02 Query D).'),
  ('core_capacity_alert_pct',   0.200, 'Fractional headroom trigger for warning on core memory density.'),
  ('branch_ambiguity_margin',   0.120, 'Margin between top branches that prompts interactive clarification.'),
  ('route_session_ttl_minutes', 15,    'Expiration duration for pending interactive route sessions.'),
  ('sleep_max_batch_size',      500,   'Maximum notes processed in a single offline sleep/compaction cycle.'),
  ('cold_archive_days',         90,    'Days a note stays pruned before moving to atomic_notes_archive.'),
  ('quarantine_grace_days',     14,    'Minimum quarantine before a note may be pruned (axiom:quarantine_grace_period, ADR D6).'),
  ('human_ground_truth_floor',  0.150, 'Minimum human-verified share of active notes per cluster before pruning halts (axiom:human_ground_truth_floor).');

-- ---------------------------------------------------------------------------
-- Memory graph (tenant-owned)
-- ---------------------------------------------------------------------------

CREATE TABLE atomic_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  content TEXT NOT NULL,
  summary TEXT,
  source_uri TEXT,
  status note_status NOT NULL DEFAULT 'active',
  ring memory_ring NOT NULL DEFAULT 'connective',
  -- ADR D3: minimum tier of the note's tags, maintained from note_tags.
  effective_tier SMALLINT NOT NULL DEFAULT 2 REFERENCES tag_rulesets (criticality_tier),
  novelty_delta NUMERIC(4,3) NOT NULL DEFAULT 1.000,
  confidence NUMERIC(3,2) NOT NULL DEFAULT 0.50 CHECK (confidence BETWEEN 0 AND 1),
  routing_prompt TEXT,
  embedding VECTOR(1024),
  search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  human_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  quarantine_expires_at TIMESTAMPTZ,
  touch_count INT NOT NULL DEFAULT 0,
  last_touched_at TIMESTAMPTZ,
  last_consolidated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  -- Target for composite foreign keys that pin children to the same tenant.
  CONSTRAINT uq_atomic_notes_tenant UNIQUE (id, tenant_id),
  CONSTRAINT chk_verified_fields CHECK (human_verified OR (verified_by IS NULL AND verified_at IS NULL))
);

CREATE TABLE tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  name TEXT NOT NULL,
  canonical_tag_id UUID REFERENCES tags (id) ON DELETE SET NULL,
  criticality_tier SMALLINT NOT NULL DEFAULT 2 REFERENCES tag_rulesets (criticality_tier),
  -- Doc 05 §5 RuleExpression. JSONB rather than doc 02's TEXT so it is validated.
  rule_expression JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_tags_tenant_name UNIQUE (tenant_id, name),
  CONSTRAINT chk_rule_expression_shape CHECK (
    rule_expression IS NULL OR (
      jsonb_typeof(rule_expression) = 'object'
      AND jsonb_typeof(rule_expression -> 'version') = 'number'
      AND rule_expression ->> 'check_type' IN ('regex_deny', 'sql_invariant', 'semantic_veto', 'structural_check')
      AND rule_expression ->> 'scope' IN ('output', 'ingest', 'sleep_cycle', 'db_write')
      AND rule_expression ->> 'severity' IN ('veto', 'friction')
      AND jsonb_typeof(rule_expression -> 'fallback_instruction') = 'string'
      AND (rule_expression ->> 'check_type' <> 'regex_deny' OR jsonb_typeof(rule_expression -> 'pattern') = 'string')
    )
  ),
  -- Doc 05 Procedure B: Tier 0 checks must be deterministic.
  CONSTRAINT chk_tier0_deterministic CHECK (
    criticality_tier <> 0 OR rule_expression IS NULL OR rule_expression ->> 'check_type' <> 'semantic_veto'
  )
);

CREATE TABLE note_tags (
  note_id UUID NOT NULL,
  tag_id UUID NOT NULL REFERENCES tags (id) ON DELETE RESTRICT,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  confidence NUMERIC(3,2) NOT NULL DEFAULT 1.00 CHECK (confidence BETWEEN 0 AND 1),
  validated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  validated_by TEXT NOT NULL DEFAULT 'ingest',
  PRIMARY KEY (note_id, tag_id),
  FOREIGN KEY (note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE memory_edges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  source_note_id UUID NOT NULL,
  target_note_id UUID NOT NULL,
  -- ADR D2: doc 02 set plus topical_association.
  relation_type TEXT NOT NULL CHECK (relation_type IN (
    'extends', 'contradicts', 'exemplifies', 'depends_on',
    'superseded_by', 'duplicate_of', 'topical_association')),
  hebbian_weight NUMERIC(5,4) NOT NULL DEFAULT 0.5000 CHECK (hebbian_weight BETWEEN 0 AND 1),
  touch_count INT NOT NULL DEFAULT 0,
  cited_count INT NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'system',
  last_touched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_memory_edge UNIQUE (source_note_id, target_note_id, relation_type),
  CONSTRAINT chk_no_self_loops CHECK (source_note_id <> target_note_id),
  FOREIGN KEY (source_note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (target_note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- Work queues, sessions, history (tenant-owned)
-- ---------------------------------------------------------------------------

CREATE TABLE reconsolidation_queue (
  id BIGSERIAL PRIMARY KEY,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'touch_reinforce', 'friction_flag', 'suspected_duplicate', 'tag_drift')),
  note_id UUID NOT NULL,
  related_note_id UUID,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  processed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (related_note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE route_sessions (
  session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  query_text TEXT NOT NULL,
  hub_note_id UUID NOT NULL,
  candidate_branches JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (hub_note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE
);

-- ADR D5: cold storage for pruned notes, range-partitioned by created_at.
-- Partitions beyond the default are added by the sleep cycle (M5).
CREATE TABLE atomic_notes_archive (
  id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  content TEXT NOT NULL,
  summary TEXT,
  source_uri TEXT,
  status note_status NOT NULL,
  ring memory_ring NOT NULL,
  effective_tier SMALLINT NOT NULL,
  novelty_delta NUMERIC(4,3) NOT NULL,
  confidence NUMERIC(3,2) NOT NULL,
  routing_prompt TEXT,
  embedding VECTOR(1024),
  metadata JSONB NOT NULL,
  human_verified BOOLEAN NOT NULL,
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  quarantine_expires_at TIMESTAMPTZ,
  touch_count INT NOT NULL,
  last_touched_at TIMESTAMPTZ,
  last_consolidated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE atomic_notes_archive_default PARTITION OF atomic_notes_archive DEFAULT;

-- ADR D5: edges removed by decay (doc 03 Job 4) are kept here.
CREATE TABLE memory_edges_history (
  history_id BIGSERIAL PRIMARY KEY,
  edge_id UUID NOT NULL,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  source_note_id UUID NOT NULL,
  target_note_id UUID NOT NULL,
  relation_type TEXT NOT NULL,
  hebbian_weight NUMERIC(5,4) NOT NULL,
  touch_count INT NOT NULL,
  cited_count INT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  removed_reason TEXT NOT NULL,
  removed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- ADR D5: operational events (sleep-cycle runs, SLA breaches, retries).
CREATE TABLE system_event_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('debug', 'info', 'warn', 'error', 'critical')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- Doc 02 Table 7 plus ADR D12 hash chain. A resolution is a new row pointing
-- at the row it resolves (resolves_audit_id), never an UPDATE, so the chain
-- stays append-only; doc 02's mutable resolved_at is dropped (ADR D13).
CREATE TABLE governance_audit_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  actor TEXT NOT NULL DEFAULT zg_current_actor(),
  action TEXT NOT NULL,
  target_table TEXT NOT NULL,
  target_id UUID NOT NULL,
  previous_state JSONB,
  new_state JSONB,
  reason TEXT,
  requires_review BOOLEAN NOT NULL DEFAULT FALSE,
  resolves_audit_id BIGINT REFERENCES governance_audit_log (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  prev_hash BYTEA,
  row_hash BYTEA NOT NULL
);

-- ---------------------------------------------------------------------------
-- Indexes (doc 02 §4, plus tenant-leading indexes for RLS filters)
-- ---------------------------------------------------------------------------

-- Set hnsw.iterative_scan = 'relaxed_order' on filtered vector queries (M3).
CREATE INDEX idx_atomic_notes_embedding_hnsw ON atomic_notes
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 200);
CREATE INDEX idx_atomic_notes_search_tsv ON atomic_notes USING gin (search_tsv);
CREATE INDEX idx_atomic_notes_metadata_gin ON atomic_notes USING gin (metadata jsonb_path_ops);
CREATE INDEX idx_atomic_notes_active_ring ON atomic_notes (ring, status) WHERE status = 'active';
CREATE INDEX idx_atomic_notes_last_consolidated ON atomic_notes (last_consolidated_at NULLS FIRST);
CREATE INDEX idx_atomic_notes_tenant_status ON atomic_notes (tenant_id, status);
CREATE INDEX idx_atomic_notes_quarantine ON atomic_notes (quarantine_expires_at) WHERE status = 'quarantined';

CREATE INDEX idx_memory_edges_source_hebbian ON memory_edges (source_note_id, hebbian_weight DESC);
CREATE INDEX idx_memory_edges_target ON memory_edges (target_note_id);
CREATE INDEX idx_memory_edges_tenant ON memory_edges (tenant_id);

CREATE INDEX idx_note_tags_tag_id ON note_tags (tag_id);
CREATE INDEX idx_tags_tier ON tags (criticality_tier);

CREATE INDEX idx_reconsolidation_queue_unprocessed ON reconsolidation_queue (processed, created_at)
  WHERE processed = FALSE;
CREATE INDEX idx_route_sessions_expires ON route_sessions (status, expires_at);
CREATE INDEX idx_memory_edges_history_edge ON memory_edges_history (edge_id);
CREATE INDEX idx_system_event_log_tenant_time ON system_event_log (tenant_id, created_at);
CREATE INDEX idx_governance_audit_log_tenant ON governance_audit_log (tenant_id, created_at);
CREATE INDEX idx_governance_audit_log_review ON governance_audit_log (requires_review) WHERE requires_review;
