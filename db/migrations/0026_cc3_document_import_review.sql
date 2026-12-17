-- CC-3: Document import, extraction agent, and unified review queue
-- (ADR-0005 D4, D5, CC-3; ADR-0001 D20 ground-truth floor).
--
-- Adds:
--   1. `import_jobs`: tracks uploaded documents (and future interview/platform
--      backfill batches) with file hash, chunk counts, extractor model, and status.
--   2. `proposed_notes`: unified review queue for extracted atomic notes with
--      provenance (`source_name`, `source_section`, `source_excerpt`,
--      `external_ref_id`, `content_hash`), dedupe hints (`dedupe_status`,
--      `matched_note_id`, `matched_similarity`), and review outcomes.
--   3. `zg_review_decide_proposal`: SECURITY DEFINER function that publishes
--      approved/edited/merged proposals as `human_verified = true` notes
--      (preserving append-only `superseded_by` revisioning and edge carry-forward
--      on in-place updates or merges, keeping extracted notes at Tier 2 unless
--      explicitly locked as a Tier 1 rule by an owner/admin) and logs a
--      hash-chained `governance_audit_log` row.
--   4. `zg_ground_truth_live_status`: read-only live ground-truth floor meter
--      matching `zg_ground_truth_evaluate` semantics for real-time UI feedback.

-- ---------------------------------------------------------------------------
-- 1. Import jobs
-- ---------------------------------------------------------------------------

CREATE TABLE import_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  source_kind TEXT NOT NULL DEFAULT 'document'
    CHECK (source_kind IN ('document', 'interview', 'platform')),
  source_name TEXT NOT NULL CHECK (length(btrim(source_name)) > 0),
  mime_type TEXT NOT NULL DEFAULT 'text/plain',
  file_hash VARCHAR(64) NOT NULL,
  byte_size INT NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  extractor_model TEXT NOT NULL DEFAULT 'stub',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'extracting', 'ready', 'failed')),
  chunk_count INT NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  proposal_count INT NOT NULL DEFAULT 0 CHECK (proposal_count >= 0),
  unchanged_count INT NOT NULL DEFAULT 0 CHECK (unchanged_count >= 0),
  error_message TEXT,
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_import_jobs_tenant_created
  ON import_jobs (tenant_id, created_at DESC);

ALTER TABLE import_jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_import_jobs_tenant ON import_jobs
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON import_jobs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON import_jobs TO zg_api, zg_admin;
GRANT SELECT, UPDATE ON import_jobs TO zg_worker;

-- ---------------------------------------------------------------------------
-- 2. Unified review queue (`proposed_notes`)
-- ---------------------------------------------------------------------------

CREATE TABLE proposed_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  import_job_id UUID REFERENCES import_jobs(id) ON DELETE SET NULL,
  source_kind TEXT NOT NULL DEFAULT 'document'
    CHECK (source_kind IN ('document', 'interview', 'platform')),
  source_name TEXT NOT NULL CHECK (length(btrim(source_name)) > 0),
  source_section TEXT,
  source_excerpt TEXT NOT NULL,
  external_ref_id TEXT,
  content_hash VARCHAR(64) NOT NULL,
  title TEXT,
  summary TEXT NOT NULL CHECK (length(btrim(summary)) > 0),
  content TEXT NOT NULL CHECK (length(btrim(content)) > 0),
  proposed_tags TEXT[] NOT NULL DEFAULT '{}',
  suggested_edges JSONB NOT NULL DEFAULT '[]'::jsonb,
  dedupe_status TEXT NOT NULL DEFAULT 'new'
    CHECK (dedupe_status IN ('new', 'update_existing', 'near_duplicate')),
  matched_note_id UUID REFERENCES atomic_notes(id) ON DELETE SET NULL,
  matched_similarity NUMERIC(5,4),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'edited_and_approved', 'merged', 'rejected')),
  lock_as_rule BOOLEAN NOT NULL DEFAULT FALSE,
  published_note_id UUID REFERENCES atomic_notes(id) ON DELETE SET NULL,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_proposed_notes_tenant_status
  ON proposed_notes (tenant_id, status, created_at DESC);

CREATE INDEX idx_proposed_notes_job
  ON proposed_notes (tenant_id, import_job_id)
  WHERE import_job_id IS NOT NULL;

CREATE INDEX idx_proposed_notes_external_ref
  ON proposed_notes (tenant_id, external_ref_id)
  WHERE external_ref_id IS NOT NULL AND status = 'pending';

ALTER TABLE proposed_notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_proposed_notes_tenant ON proposed_notes
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON proposed_notes FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON proposed_notes TO zg_api, zg_admin;
GRANT SELECT ON proposed_notes TO zg_worker;

-- ---------------------------------------------------------------------------
-- 3. SECURITY DEFINER proposal decision & human_verified publisher
-- ---------------------------------------------------------------------------
-- Publishes approved/edited/merged proposals into `atomic_notes` as
-- `human_verified = true` (counting toward the 15% ground-truth floor).
-- Enforces:
--   * tenant isolation & pending state (FOR UPDATE)
--   * append-only revisioning (`superseded_by`) + tag/edge carry-forward when
--     updating an existing `external_ref_id` or merging into a target note
--   * Tier 2 by default; Tier 1 `sme:founder_rule` ONLY when `p_lock_as_rule`
--     is explicitly true (API layer gates this to owner/admin)
--   * hash-chained `governance_audit_log` entry on every decision

CREATE FUNCTION zg_review_decide_proposal(
  p_proposal_id UUID,
  p_action TEXT,
  p_title TEXT DEFAULT NULL,
  p_summary TEXT DEFAULT NULL,
  p_content TEXT DEFAULT NULL,
  p_tags TEXT[] DEFAULT NULL,
  p_embedding vector(1024) DEFAULT NULL,
  p_embedding_model TEXT DEFAULT NULL,
  p_merge_target_note_id UUID DEFAULT NULL,
  p_lock_as_rule BOOLEAN DEFAULT FALSE,
  p_review_note TEXT DEFAULT NULL
) RETURNS TABLE (
  proposal_id UUID,
  status TEXT,
  published_note_id UUID,
  superseded_note_id UUID,
  reviewed_at TIMESTAMPTZ
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant UUID := zg_current_tenant();
  v_actor TEXT := zg_current_actor();
  v_prop proposed_notes%ROWTYPE;
  v_new_status TEXT;
  v_final_title TEXT;
  v_final_summary TEXT;
  v_final_content TEXT;
  v_final_tags TEXT[];
  v_final_hash TEXT;
  v_prior_id UUID := NULL;
  v_prior_ring memory_ring := NULL;
  v_note_id UUID := NULL;
  v_ring memory_ring;
  v_tag_name TEXT;
  v_tag_id UUID;
  v_rule_tag_id UUID;
  v_reviewed_at TIMESTAMPTZ;
  v_prev_override TEXT;
  v_source_uri TEXT;
  v_meta JSONB;
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'session tenant is not set');
  END IF;

  IF p_action NOT IN ('approve', 'edit', 'merge', 'reject') THEN
    RAISE EXCEPTION 'ERR-INVALID-ACTION: action must be approve, edit, merge, or reject'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_prop
    FROM proposed_notes
   WHERE id = p_proposal_id
     AND tenant_id = v_tenant
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: proposal % not found', p_proposal_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_prop.status <> 'pending' THEN
    RAISE EXCEPTION 'ERR-CONFLICT: proposal % is already %', p_proposal_id, v_prop.status
      USING ERRCODE = '23505';
  END IF;

  IF p_action = 'reject' THEN
    v_new_status := 'rejected';
    UPDATE proposed_notes
       SET status = v_new_status,
           reviewed_by = v_actor,
           reviewed_at = clock_timestamp(),
           review_note = p_review_note,
           updated_at = clock_timestamp()
     WHERE id = p_proposal_id
     RETURNING proposed_notes.reviewed_at INTO v_reviewed_at;

    INSERT INTO governance_audit_log (
      tenant_id, actor, action, target_table, target_id,
      previous_state, new_state, reason
    ) VALUES (
      v_tenant, v_actor, 'review:proposal_rejected', 'proposed_notes', p_proposal_id,
      jsonb_build_object('status', v_prop.status, 'source_name', v_prop.source_name),
      jsonb_build_object('status', v_new_status),
      coalesce(nullif(btrim(p_review_note), ''), 'rejected in review queue')
    );

    RETURN QUERY SELECT p_proposal_id, v_new_status, NULL::UUID, NULL::UUID, v_reviewed_at;
    RETURN;
  END IF;

  -- Approve, edit, or merge: publish a human_verified note
  v_final_content := coalesce(nullif(btrim(p_content), ''), v_prop.content);
  IF v_final_content IS NULL OR btrim(v_final_content) = '' THEN
    RAISE EXCEPTION 'ERR-INVALID-CONTENT: approved proposal requires non-empty content'
      USING ERRCODE = '22023';
  END IF;

  IF p_embedding IS NULL THEN
    RAISE EXCEPTION 'ERR-INVALID-EMBEDDING: approved proposal requires an embedding'
      USING ERRCODE = '22023';
  END IF;

  v_final_title := coalesce(
    nullif(btrim(p_title), ''),
    v_prop.title,
    left(split_part(btrim(v_final_content), E'\n', 1), 120)
  );
  v_final_summary := coalesce(
    nullif(btrim(p_summary), ''),
    v_prop.summary,
    left(v_final_title, 240)
  );
  v_final_tags := coalesce(p_tags, v_prop.proposed_tags, '{}'::TEXT[]);
  v_final_hash := encode(sha256(convert_to(btrim(replace(v_final_content, E'\r\n', E'\n')), 'UTF8')), 'hex');

  v_new_status := CASE p_action
    WHEN 'edit' THEN 'edited_and_approved'
    WHEN 'merge' THEN 'merged'
    ELSE 'approved'
  END;

  -- Locate prior active note to supersede on merge or matching external_ref_id
  IF p_action = 'merge' THEN
    IF p_merge_target_note_id IS NULL THEN
      RAISE EXCEPTION 'ERR-INVALID-TARGET: merge action requires merge_target_note_id'
        USING ERRCODE = '22023';
    END IF;
    SELECT n.id, n.ring INTO v_prior_id, v_prior_ring
      FROM atomic_notes n
     WHERE n.id = p_merge_target_note_id
       AND n.tenant_id = v_tenant
       AND n.status = 'active'
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ERR-NOT-FOUND: active merge target note % not found', p_merge_target_note_id
        USING ERRCODE = 'P0002';
    END IF;
  ELSIF v_prop.external_ref_id IS NOT NULL THEN
    SELECT n.id, n.ring INTO v_prior_id, v_prior_ring
      FROM atomic_notes n
     WHERE n.tenant_id = v_tenant
       AND n.external_ref_id = v_prop.external_ref_id
       AND n.status = 'active'
     FOR UPDATE;
  END IF;

  v_ring := CASE
    WHEN coalesce(p_lock_as_rule, FALSE) THEN 'core'::memory_ring
    WHEN v_prior_ring IS NOT NULL THEN v_prior_ring
    ELSE 'connective'::memory_ring
  END;

  v_source_uri := 'import://' || v_prop.source_kind || '/' || v_prop.source_name
    || CASE WHEN v_prop.source_section IS NOT NULL THEN '#' || v_prop.source_section ELSE '' END;

  v_meta := jsonb_build_object(
    'import', jsonb_build_object(
      'proposal_id', p_proposal_id,
      'import_job_id', v_prop.import_job_id,
      'source_kind', v_prop.source_kind,
      'source_name', v_prop.source_name,
      'source_section', v_prop.source_section
    ),
    'embedding_model', coalesce(p_embedding_model, 'unknown')
  );

  -- Temporarily elevate within this validated SECURITY DEFINER scope to write
  -- `human_verified = true` (and Tier 1 rule tag if explicitly requested).
  v_prev_override := coalesce(current_setting('zettel.governance_override', true), '');
  PERFORM set_config('zettel.governance_override', 'human_admin', true);
  BEGIN
    -- If superseding a prior active note with the same external_ref_id, mark it
    -- superseded BEFORE inserting the replacement so the partial unique index
    -- (tenant_id, external_ref_id) WHERE status = 'active' stays satisfied.
    IF v_prior_id IS NOT NULL THEN
      UPDATE atomic_notes
         SET status = 'superseded',
             status_changed_at = clock_timestamp()
       WHERE id = v_prior_id
         AND tenant_id = v_tenant;
    END IF;

    INSERT INTO atomic_notes (
      tenant_id, content, title, summary, ring, status,
      embedding, confidence, human_verified, verified_by, verified_at,
      touch_count, last_touched_at, source_uri, external_ref_id,
      content_hash, artifact_type, metadata
    ) VALUES (
      v_tenant,
      v_final_content,
      v_final_title,
      v_final_summary,
      v_ring,
      'active',
      p_embedding,
      1.0,
      TRUE,
      v_actor,
      clock_timestamp(),
      1,
      clock_timestamp(),
      v_source_uri,
      v_prop.external_ref_id,
      v_final_hash,
      CASE WHEN v_prop.source_kind = 'document' THEN 'doc' ELSE NULL END,
      v_meta
    )
    RETURNING id INTO v_note_id;

    -- Carry forward superseded_by edge, tags, and graph edges from prior note
    IF v_prior_id IS NOT NULL THEN
      INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
      VALUES (v_tenant, v_prior_id, v_note_id, 'superseded_by', 1.0, 'review:approved')
      ON CONFLICT DO NOTHING;

      INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
      SELECT v_tenant, v_note_id, nt.tag_id, 'review:carry_forward'
        FROM note_tags nt
       WHERE nt.note_id = v_prior_id
         AND nt.tenant_id = v_tenant
      ON CONFLICT DO NOTHING;

      -- Carry forward outgoing non-superseded_by edges
      INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
      SELECT v_tenant, v_note_id, e.target_note_id, e.relation_type, e.hebbian_weight, 'review:carry_forward'
        FROM memory_edges e
       WHERE e.tenant_id = v_tenant
         AND e.source_note_id = v_prior_id
         AND e.target_note_id <> v_note_id
         AND e.relation_type <> 'superseded_by'
      ON CONFLICT DO NOTHING;

      -- Carry forward incoming non-superseded_by edges
      INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
      SELECT v_tenant, e.source_note_id, v_note_id, e.relation_type, e.hebbian_weight, 'review:carry_forward'
        FROM memory_edges e
       WHERE e.tenant_id = v_tenant
         AND e.target_note_id = v_prior_id
         AND e.source_note_id <> v_note_id
         AND e.relation_type <> 'superseded_by'
      ON CONFLICT DO NOTHING;
    END IF;

    -- Attach Tier 2 tags only (skip any Tier 0/1 tag names unless lock_as_rule)
    FOREACH v_tag_name IN ARRAY v_final_tags LOOP
      v_tag_name := lower(btrim(v_tag_name));
      IF v_tag_name = '' OR v_tag_name LIKE 'axiom:%' OR v_tag_name LIKE 'anchor:%' OR v_tag_name = 'sme:founder_rule' THEN
        CONTINUE;
      END IF;

      SELECT t.id INTO v_tag_id
        FROM tags t
       WHERE t.tenant_id = v_tenant
         AND t.name = v_tag_name;

      IF v_tag_id IS NULL THEN
        INSERT INTO tags (tenant_id, name, criticality_tier)
        VALUES (v_tenant, v_tag_name, 2)
        RETURNING id INTO v_tag_id;
      ELSE
        -- Never silently escalate to a pre-existing Tier 0/1 tag
        IF EXISTS (SELECT 1 FROM tags WHERE id = v_tag_id AND criticality_tier < 2) THEN
          CONTINUE;
        END IF;
      END IF;

      INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
      VALUES (v_tenant, v_note_id, v_tag_id, 'review:approved')
      ON CONFLICT DO NOTHING;
    END LOOP;

    -- Explicit "lock as rule" attaches Tier 1 `sme:founder_rule`
    IF coalesce(p_lock_as_rule, FALSE) THEN
      SELECT t.id INTO v_rule_tag_id
        FROM tags t
       WHERE t.tenant_id = v_tenant
         AND t.name = 'sme:founder_rule';

      IF v_rule_tag_id IS NULL THEN
        INSERT INTO tags (tenant_id, name, criticality_tier)
        VALUES (v_tenant, 'sme:founder_rule', 1)
        RETURNING id INTO v_rule_tag_id;
      END IF;

      INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
      VALUES (v_tenant, v_note_id, v_rule_tag_id, 'review:lock_as_rule')
      ON CONFLICT DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('zettel.governance_override', v_prev_override, true);
    RAISE;
  END;
  PERFORM set_config('zettel.governance_override', v_prev_override, true);

  UPDATE proposed_notes
     SET status = v_new_status,
         title = v_final_title,
         summary = v_final_summary,
         content = v_final_content,
         proposed_tags = v_final_tags,
         content_hash = v_final_hash,
         lock_as_rule = coalesce(p_lock_as_rule, FALSE),
         published_note_id = v_note_id,
         reviewed_by = v_actor,
         reviewed_at = clock_timestamp(),
         review_note = p_review_note,
         updated_at = clock_timestamp()
   WHERE id = p_proposal_id
   RETURNING proposed_notes.reviewed_at INTO v_reviewed_at;

  INSERT INTO governance_audit_log (
    tenant_id, actor, action, target_table, target_id,
    previous_state, new_state, reason
  ) VALUES (
    v_tenant, v_actor, 'review:proposal_' || v_new_status, 'proposed_notes', p_proposal_id,
    jsonb_build_object('status', v_prop.status, 'source_name', v_prop.source_name, 'prior_note_id', v_prior_id),
    jsonb_build_object('status', v_new_status, 'published_note_id', v_note_id, 'lock_as_rule', coalesce(p_lock_as_rule, FALSE)),
    coalesce(nullif(btrim(p_review_note), ''), 'approved in review queue')
  );

  RETURN QUERY SELECT p_proposal_id, v_new_status, v_note_id, v_prior_id, v_reviewed_at;
END;
$$;

REVOKE ALL ON FUNCTION zg_review_decide_proposal(UUID, TEXT, TEXT, TEXT, TEXT, TEXT[], vector, TEXT, UUID, BOOLEAN, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_review_decide_proposal(UUID, TEXT, TEXT, TEXT, TEXT, TEXT[], vector, TEXT, UUID, BOOLEAN, TEXT) TO zg_api, zg_admin;

-- ---------------------------------------------------------------------------
-- 4. Live ground-truth floor meter (read-only, real-time for Control Center)
-- ---------------------------------------------------------------------------
-- Computes the exact same tag-cluster + residual-cluster floor ratios as
-- `zg_ground_truth_evaluate` without mutating `ground_truth_clusters`, so the
-- Review Queue UI shows live progress toward the 15% floor after every approval.

CREATE FUNCTION zg_ground_truth_live_status() RETURNS JSONB
LANGUAGE sql STABLE
AS $$
  WITH cfg AS (
    SELECT
      zg_current_tenant() AS tenant_id,
      zg_config_num('human_ground_truth_floor', 0.15) AS floor,
      greatest(zg_config_num('ground_truth_min_cluster_size', 10)::int, 1) AS min_size,
      zg_config_num('ground_truth_waiver_days', 7)::int AS waiver_days
  ),
  totals AS (
    SELECT
      count(*)::int AS active_notes,
      (count(*) FILTER (WHERE n.human_verified))::int AS verified_notes
    FROM atomic_notes n, cfg
    WHERE n.tenant_id = cfg.tenant_id AND n.status = 'active'
  ),
  tagged AS (
    SELECT DISTINCT nt.note_id, coalesce(t.canonical_tag_id, t.id) AS key, n.human_verified
    FROM atomic_notes n
    JOIN note_tags nt ON nt.note_id = n.id
    JOIN tags t ON t.id = nt.tag_id
    CROSS JOIN cfg
    WHERE n.tenant_id = cfg.tenant_id AND n.status = 'active' AND t.criticality_tier = 2
  ),
  sized AS (
    SELECT key, count(*)::int AS active, (count(*) FILTER (WHERE human_verified))::int AS verified
    FROM tagged, cfg
    GROUP BY key, cfg.min_size
    HAVING count(*) >= cfg.min_size
  ),
  residual AS (
    SELECT count(*)::int AS active, (count(*) FILTER (WHERE n.human_verified))::int AS verified
    FROM atomic_notes n, cfg
    WHERE n.tenant_id = cfg.tenant_id AND n.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM tagged x JOIN sized s ON s.key = x.key WHERE x.note_id = n.id)
  ),
  allc AS (
    SELECT s.key AS cluster_key, 'tag'::text AS kind,
           coalesce((SELECT name FROM tags WHERE id = s.key), s.key::text) AS label,
           s.active, s.verified
    FROM sized s
    UNION ALL
    SELECT cfg.tenant_id, 'residual', 'notes outside every tag cluster', r.active, r.verified
    FROM residual r, cfg WHERE r.active > 0
  ),
  scored AS (
    SELECT
      c.cluster_key,
      c.kind,
      c.label,
      c.active AS active_notes,
      c.verified AS verified_notes,
      CASE WHEN c.active > 0 THEN round(c.verified::numeric / c.active, 4) ELSE NULL END AS ratio,
      cfg.floor,
      (c.verified::numeric < cfg.floor * c.active) AS breached,
      greatest(0, ceil(cfg.floor * c.active)::int - c.verified) AS needed_to_clear,
      (SELECT max(r.created_at) + make_interval(days => cfg.waiver_days)
         FROM governance_audit_log a
         JOIN governance_audit_log r ON r.resolves_audit_id = a.id
        WHERE a.tenant_id = cfg.tenant_id AND a.target_id = c.cluster_key
          AND a.action = 'sleep:ground_truth_floor_breach'
          AND r.action = 'resolve:approve_mutation') AS waived_until
    FROM allc c, cfg
  )
  SELECT jsonb_build_object(
    'floor', cfg.floor,
    'min_cluster_size', cfg.min_size,
    'active_notes', totals.active_notes,
    'verified_notes', totals.verified_notes,
    'overall_ratio', CASE WHEN totals.active_notes > 0
      THEN round(totals.verified_notes::numeric / totals.active_notes, 4)
      ELSE 0 END,
    'needed_overall', greatest(0, ceil(cfg.floor * totals.active_notes)::int - totals.verified_notes),
    'any_breached', EXISTS (SELECT 1 FROM scored WHERE breached),
    'any_paused', EXISTS (SELECT 1 FROM scored WHERE breached AND (waived_until IS NULL OR waived_until <= clock_timestamp())),
    'clusters', coalesce(
      (SELECT jsonb_agg(jsonb_build_object(
        'cluster_key', s.cluster_key,
        'kind', s.kind,
        'label', s.label,
        'active_notes', s.active_notes,
        'verified_notes', s.verified_notes,
        'ratio', s.ratio,
        'floor', s.floor,
        'breached', s.breached,
        'paused', s.breached AND (s.waived_until IS NULL OR s.waived_until <= clock_timestamp()),
        'waived_until', s.waived_until,
        'needed_to_clear', s.needed_to_clear
      ) ORDER BY s.kind, s.label) FROM scored s),
      '[]'::jsonb
    )
  )
  FROM cfg, totals;
$$;

REVOKE ALL ON FUNCTION zg_ground_truth_live_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_ground_truth_live_status() TO zg_api, zg_worker, zg_admin;
