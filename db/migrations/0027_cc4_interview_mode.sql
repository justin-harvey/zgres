-- CC-4: Onboarding interview mode, gap scanner, and "lock as rule"
-- (ADR-0005 D4, D5, CC-4; ADR-0001 D20 ground-truth floor).
--
-- Adds:
--   1. `interview_sessions`: tracks gap-finding onboarding interviews per tenant.
--   2. `interview_messages`: ordered conversation turns (agent questions +
--      founder answers) with links to proposals generated from each turn.
--   3. `proposed_notes.interview_session_id` + `suggest_lock_as_rule`: links
--      interview proposals into the shared CC-3 review queue without ever
--      auto-locking Tier 1 rules (owner/admin must still explicitly lock).
--   4. `zg_interview_scan_gaps()`: read-only tenant-scoped gap scanner
--      surfacing open contradictions, pending escalations, unverified areas
--      below the 15% ground-truth floor, and thin tag clusters.

-- ---------------------------------------------------------------------------
-- 1. Interview sessions
-- ---------------------------------------------------------------------------

CREATE TABLE interview_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  title TEXT NOT NULL DEFAULT 'Onboarding interview' CHECK (length(btrim(title)) > 0),
  focus_topic TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'completed', 'archived')),
  agent_model TEXT NOT NULL DEFAULT 'stub',
  gaps_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  turn_count INT NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  proposal_count INT NOT NULL DEFAULT 0 CHECK (proposal_count >= 0),
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX idx_interview_sessions_tenant_created
  ON interview_sessions (tenant_id, created_at DESC);

ALTER TABLE interview_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_interview_sessions_tenant ON interview_sessions
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON interview_sessions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON interview_sessions TO zg_api, zg_admin;
GRANT SELECT ON interview_sessions TO zg_worker;

-- ---------------------------------------------------------------------------
-- 2. Interview messages
-- ---------------------------------------------------------------------------

CREATE TABLE interview_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  session_id UUID NOT NULL REFERENCES interview_sessions(id) ON DELETE CASCADE,
  turn_index INT NOT NULL CHECK (turn_index >= 0),
  role TEXT NOT NULL CHECK (role IN ('agent', 'user')),
  content TEXT NOT NULL CHECK (length(btrim(content)) > 0),
  gap_ref JSONB,
  proposed_note_ids UUID[] NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (session_id, turn_index)
);

CREATE INDEX idx_interview_messages_session_turn
  ON interview_messages (tenant_id, session_id, turn_index ASC);

ALTER TABLE interview_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_interview_messages_tenant ON interview_messages
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON interview_messages FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON interview_messages TO zg_api, zg_admin;
GRANT SELECT ON interview_messages TO zg_worker;

-- ---------------------------------------------------------------------------
-- 3. Link `proposed_notes` to interview sessions + rule-lock hint
-- ---------------------------------------------------------------------------

ALTER TABLE proposed_notes
  ADD COLUMN IF NOT EXISTS interview_session_id UUID REFERENCES interview_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS suggest_lock_as_rule BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_proposed_notes_interview_session
  ON proposed_notes (tenant_id, interview_session_id, created_at ASC)
  WHERE interview_session_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Read-only tenant gap scanner (`zg_interview_scan_gaps`)
-- ---------------------------------------------------------------------------
-- Identifies what the SME is missing or uncertain about:
--   * open_contradictions: active `contradicts` edges between two active notes
--   * pending_escalations: unanswered team questions waiting in the queue
--   * unverified_areas: tag clusters (or residual notes) below the 15% floor
--   * thin_clusters: Tier 2 tags with fewer than 3 active notes (or 0 verified)
--   * summary_stats: quick counts for the UI and interview prompt

CREATE FUNCTION zg_interview_scan_gaps() RETURNS JSONB
LANGUAGE sql STABLE
AS $$
  WITH cfg AS (
    SELECT
      zg_current_tenant() AS tenant_id,
      zg_config_num('human_ground_truth_floor', 0.15) AS floor
  ),
  active_notes_t AS (
    SELECT n.id, n.title, n.summary, n.ring, n.human_verified
    FROM atomic_notes n, cfg
    WHERE n.tenant_id = cfg.tenant_id AND n.status = 'active'
  ),
  locked_rules AS (
    SELECT count(DISTINCT nt.note_id)::int AS c
    FROM note_tags nt
    JOIN tags t ON t.id = nt.tag_id
    JOIN active_notes_t n ON n.id = nt.note_id
    CROSS JOIN cfg
    WHERE nt.tenant_id = cfg.tenant_id
      AND t.criticality_tier <= 1
  ),
  tag_notes AS (
    SELECT DISTINCT
      coalesce(t.canonical_tag_id, t.id) AS tag_key,
      coalesce((SELECT name FROM tags WHERE id = coalesce(t.canonical_tag_id, t.id)), t.name) AS tag_name,
      n.id AS note_id,
      coalesce(nullif(btrim(n.title), ''), left(n.summary, 80), n.id::text) AS note_title,
      n.human_verified
    FROM active_notes_t n
    JOIN note_tags nt ON nt.note_id = n.id
    JOIN tags t ON t.id = nt.tag_id
    CROSS JOIN cfg
    WHERE nt.tenant_id = cfg.tenant_id
      AND t.criticality_tier = 2
  ),
  tag_stats AS (
    SELECT
      tag_key,
      tag_name,
      count(*)::int AS active_notes,
      (count(*) FILTER (WHERE human_verified))::int AS verified_notes,
      (array_agg(note_id ORDER BY human_verified ASC, note_title ASC))[1:5] AS sample_note_ids,
      (array_agg(note_title ORDER BY human_verified ASC, note_title ASC))[1:5] AS sample_titles
    FROM tag_notes
    GROUP BY tag_key, tag_name
  ),
  thin_clusters AS (
    SELECT
      tag_name AS tag,
      active_notes,
      verified_notes,
      sample_note_ids,
      sample_titles
    FROM tag_stats
    WHERE active_notes < 3 OR verified_notes = 0
    ORDER BY verified_notes ASC, active_notes ASC, tag_name ASC
    LIMIT 12
  ),
  unverified_areas AS (
    SELECT
      ts.tag_name AS tag,
      ts.active_notes,
      ts.verified_notes,
      greatest(1, ceil(cfg.floor * ts.active_notes)::int - ts.verified_notes) AS needed_to_clear,
      ts.sample_note_ids,
      ts.sample_titles
    FROM tag_stats ts, cfg
    WHERE ts.verified_notes::numeric < cfg.floor * ts.active_notes
       OR ts.verified_notes = 0
    ORDER BY (ts.verified_notes = 0) DESC, ts.active_notes DESC, ts.tag_name ASC
    LIMIT 12
  ),
  open_contradictions AS (
    SELECT
      e.id AS edge_id,
      s.id AS source_note_id,
      coalesce(nullif(btrim(s.title), ''), left(s.summary, 80), s.id::text) AS source_title,
      coalesce(s.summary, '') AS source_summary,
      t.id AS target_note_id,
      coalesce(nullif(btrim(t.title), ''), left(t.summary, 80), t.id::text) AS target_title,
      coalesce(t.summary, '') AS target_summary
    FROM memory_edges e
    JOIN active_notes_t s ON s.id = e.source_note_id
    JOIN active_notes_t t ON t.id = e.target_note_id
    CROSS JOIN cfg
    WHERE e.tenant_id = cfg.tenant_id
      AND e.relation_type = 'contradicts'
    ORDER BY e.created_at DESC
    LIMIT 12
  ),
  pending_escalations AS (
    SELECT
      e.id,
      e.employee_question AS question,
      coalesce(e.detected_gap, '') AS detected_gap,
      e.created_at
    FROM escalations e, cfg
    WHERE e.tenant_id = cfg.tenant_id
      AND e.status = 'pending'
    ORDER BY e.created_at DESC
    LIMIT 8
  )
  SELECT jsonb_build_object(
    'floor', zg_ground_truth_live_status(),
    'thin_clusters', coalesce(
      (SELECT jsonb_agg(jsonb_build_object(
        'tag', tc.tag,
        'active_notes', tc.active_notes,
        'verified_notes', tc.verified_notes,
        'sample_note_ids', to_jsonb(tc.sample_note_ids),
        'sample_titles', to_jsonb(tc.sample_titles)
      )) FROM thin_clusters tc),
      '[]'::jsonb
    ),
    'unverified_areas', coalesce(
      (SELECT jsonb_agg(jsonb_build_object(
        'tag', ua.tag,
        'active_notes', ua.active_notes,
        'verified_notes', ua.verified_notes,
        'needed_to_clear', ua.needed_to_clear,
        'sample_note_ids', to_jsonb(ua.sample_note_ids),
        'sample_titles', to_jsonb(ua.sample_titles)
      )) FROM unverified_areas ua),
      '[]'::jsonb
    ),
    'open_contradictions', coalesce(
      (SELECT jsonb_agg(jsonb_build_object(
        'edge_id', oc.edge_id,
        'source_note_id', oc.source_note_id,
        'source_title', oc.source_title,
        'source_summary', oc.source_summary,
        'target_note_id', oc.target_note_id,
        'target_title', oc.target_title,
        'target_summary', oc.target_summary
      )) FROM open_contradictions oc),
      '[]'::jsonb
    ),
    'pending_escalations', coalesce(
      (SELECT jsonb_agg(jsonb_build_object(
        'id', pe.id,
        'question', pe.question,
        'detected_gap', pe.detected_gap,
        'created_at', pe.created_at
      )) FROM pending_escalations pe),
      '[]'::jsonb
    ),
    'summary_stats', jsonb_build_object(
      'active_notes', (SELECT count(*)::int FROM active_notes_t),
      'verified_notes', (SELECT count(*)::int FROM active_notes_t WHERE human_verified),
      'locked_rules', (SELECT c FROM locked_rules),
      'open_contradictions', (SELECT count(*)::int FROM open_contradictions),
      'thin_cluster_count', (SELECT count(*)::int FROM thin_clusters),
      'unverified_area_count', (SELECT count(*)::int FROM unverified_areas),
      'pending_escalations', (SELECT count(*)::int FROM pending_escalations)
    )
  );
$$;

REVOKE ALL ON FUNCTION zg_interview_scan_gaps() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_interview_scan_gaps() TO zg_api, zg_worker, zg_admin;
