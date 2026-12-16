-- SME-2: Online SME router RPC, multi-hop edge traversal, and atomic
-- escalation resolution (doc 06 §5 Flows B/C, §10; ADR-0003 D1, D3, D7).

-- ---------------------------------------------------------------------------
-- 1. Ring-weighted hybrid vector search with signal-driven importance boost
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_sme_match_memory(
  p_query_embedding vector(1024),
  p_match_count int DEFAULT 10,
  p_min_similarity double precision DEFAULT 0.0
) RETURNS TABLE (
  id uuid,
  title text,
  content text,
  ring memory_ring,
  effective_tier smallint,
  human_verified boolean,
  confidence double precision,
  touch_count int,
  mention_count int,
  explicit_priority smallint,
  cosine_similarity double precision,
  final_score double precision,
  has_contradiction boolean
)
LANGUAGE sql STABLE
AS $$
  WITH scored AS (
    SELECT
      n.id,
      coalesce(n.title, n.summary, left(split_part(btrim(n.content), E'\n', 1), 120)) AS title,
      n.content,
      n.ring,
      n.effective_tier,
      n.human_verified,
      n.confidence::double precision AS confidence,
      n.touch_count,
      n.mention_count,
      n.explicit_priority,
      greatest(0.0, 1.0 - (n.embedding <=> p_query_embedding))::double precision AS cosine_similarity,
      CASE n.ring
        WHEN 'core' THEN 1.5
        WHEN 'connective' THEN 1.2
        ELSE 1.0
      END AS ring_multiplier,
      -- ADR-0003 D7: bounded signal-driven importance boost from chat prevalence
      -- (mention_count + touch_count) and workflow explicit_priority (1..4).
      (
        1.0
        + least(0.15, ln(1.0 + greatest(0, n.mention_count + n.touch_count)) * 0.03)
        + CASE n.explicit_priority
            WHEN 4 THEN 0.15
            WHEN 3 THEN 0.08
            WHEN 2 THEN 0.03
            ELSE 0.0
          END
      ) AS importance_multiplier,
      EXISTS (
        SELECT 1
          FROM memory_edges e
          JOIN atomic_notes other
            ON other.id = CASE WHEN e.source_note_id = n.id THEN e.target_note_id ELSE e.source_note_id END
           AND other.tenant_id = n.tenant_id
           AND other.status = 'active'
         WHERE e.tenant_id = n.tenant_id
           AND e.relation_type = 'contradicts'
           AND (e.source_note_id = n.id OR e.target_note_id = n.id)
      ) AS has_contradiction
    FROM atomic_notes n
    WHERE n.tenant_id = zg_current_tenant()
      AND n.status = 'active'
      AND n.embedding IS NOT NULL
  )
  SELECT
    s.id,
    s.title,
    s.content,
    s.ring,
    s.effective_tier,
    s.human_verified,
    s.confidence,
    s.touch_count,
    s.mention_count,
    s.explicit_priority,
    s.cosine_similarity,
    (s.cosine_similarity * s.ring_multiplier * s.importance_multiplier)::double precision AS final_score,
    s.has_contradiction
  FROM scored s
  WHERE s.cosine_similarity >= p_min_similarity
  ORDER BY final_score DESC, s.id
  LIMIT greatest(1, least(p_match_count, 50))
$$;

REVOKE EXECUTE ON FUNCTION zg_sme_match_memory(vector(1024), int, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_sme_match_memory(vector(1024), int, double precision)
  TO zg_api, zg_worker, zg_admin;

-- ---------------------------------------------------------------------------
-- 2. 1-to-2 hop memory_edges traversal from seed nodes
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_sme_traverse_edges(
  p_seed_ids uuid[],
  p_max_hops int DEFAULT 2,
  p_limit int DEFAULT 30
) RETURNS TABLE (
  note_id uuid,
  via_edge_id uuid,
  from_note_id uuid,
  relation_type text,
  hebbian_weight double precision,
  hop_depth int,
  title text,
  content text,
  ring memory_ring,
  effective_tier smallint,
  human_verified boolean,
  confidence double precision
)
LANGUAGE sql STABLE
AS $$
  WITH RECURSIVE walk AS (
    -- Hop 1 from seed nodes
    SELECT
      CASE WHEN e.source_note_id = s.seed_id THEN e.target_note_id ELSE e.source_note_id END AS note_id,
      e.id AS via_edge_id,
      s.seed_id AS from_note_id,
      e.relation_type,
      e.hebbian_weight::double precision AS hebbian_weight,
      1 AS hop_depth,
      ARRAY[s.seed_id, CASE WHEN e.source_note_id = s.seed_id THEN e.target_note_id ELSE e.source_note_id END] AS visited
    FROM unnest(p_seed_ids) AS s(seed_id)
    JOIN memory_edges e
      ON e.tenant_id = zg_current_tenant()
     AND e.relation_type IN ('supports', 'refines', 'contradicts', 'superseded_by', 'extends', 'depends_on')
     AND (
       e.source_note_id = s.seed_id
       OR (e.target_note_id = s.seed_id AND e.relation_type IN ('contradicts', 'supports', 'refines'))
     )

    UNION ALL

    -- Hop 2 (capped at least(greatest(p_max_hops, 1), 2))
    SELECT
      CASE WHEN e.source_note_id = w.note_id THEN e.target_note_id ELSE e.source_note_id END AS note_id,
      e.id AS via_edge_id,
      w.note_id AS from_note_id,
      e.relation_type,
      e.hebbian_weight::double precision AS hebbian_weight,
      w.hop_depth + 1 AS hop_depth,
      w.visited || CASE WHEN e.source_note_id = w.note_id THEN e.target_note_id ELSE e.source_note_id END AS visited
    FROM walk w
    JOIN memory_edges e
      ON e.tenant_id = zg_current_tenant()
     AND e.relation_type IN ('supports', 'refines', 'contradicts', 'superseded_by', 'extends', 'depends_on')
     AND (
       e.source_note_id = w.note_id
       OR (e.target_note_id = w.note_id AND e.relation_type IN ('contradicts', 'supports', 'refines'))
     )
    WHERE w.hop_depth < least(greatest(p_max_hops, 1), 2)
      AND NOT (
        (CASE WHEN e.source_note_id = w.note_id THEN e.target_note_id ELSE e.source_note_id END)
        = ANY(w.visited)
      )
  )
  SELECT DISTINCT ON (w.note_id, w.relation_type)
    w.note_id,
    w.via_edge_id,
    w.from_note_id,
    w.relation_type,
    w.hebbian_weight,
    w.hop_depth,
    coalesce(n.title, n.summary, left(split_part(btrim(n.content), E'\n', 1), 120)) AS title,
    n.content,
    n.ring,
    n.effective_tier,
    n.human_verified,
    n.confidence::double precision AS confidence
  FROM walk w
  JOIN atomic_notes n
    ON n.id = w.note_id
   AND n.tenant_id = zg_current_tenant()
   AND n.status = 'active'
  ORDER BY w.note_id, w.relation_type, w.hop_depth ASC, w.hebbian_weight DESC
  LIMIT greatest(1, least(p_limit, 100))
$$;

REVOKE EXECUTE ON FUNCTION zg_sme_traverse_edges(uuid[], int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_sme_traverse_edges(uuid[], int, int)
  TO zg_api, zg_worker, zg_admin;

-- ---------------------------------------------------------------------------
-- 3. Atomic Escalation Resolution (ADR-0003 D3, Spec 06 Flow C)
-- ---------------------------------------------------------------------------
-- Verifies tenant ownership, pending status, and founder/admin identity in
-- identities; locks a new Tier 1 core/human_verified rule (on approve/edit)
-- and appends a hash-chained governance_audit_log entry in one transaction.
-- Preserves ADR-0001 D4: zg_api never gains zg_admin and cannot set
-- human_verified outside this validated function.

CREATE FUNCTION zg_sme_resolve_escalation(
  p_escalation_id uuid,
  p_action text,
  p_resolver_identity_id uuid,
  p_content text DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_embedding vector(1024) DEFAULT NULL
) RETURNS TABLE (
  escalation_id uuid,
  status text,
  locked_note_id uuid,
  resolved_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_esc escalations%ROWTYPE;
  v_identity identities%ROWTYPE;
  v_tag_id uuid;
  v_note_id uuid := NULL;
  v_new_status text;
  v_title text;
  v_resolved_at timestamptz;
  v_prev_override text;
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'session tenant is not set');
  END IF;

  IF p_action NOT IN ('approve', 'edit', 'reject') THEN
    RAISE EXCEPTION 'ERR-INVALID-ACTION: action must be approve, edit, or reject'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_esc
    FROM escalations
   WHERE id = p_escalation_id
     AND tenant_id = v_tenant
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: escalation % not found', p_escalation_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_esc.status <> 'pending' THEN
    RAISE EXCEPTION 'ERR-CONFLICT: escalation % is already %', p_escalation_id, v_esc.status
      USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_identity
    FROM identities
   WHERE id = p_resolver_identity_id
     AND tenant_id = v_tenant;

  IF NOT FOUND OR v_identity.role NOT IN ('founder', 'admin') THEN
    PERFORM zg_deny(
      'ERR-NO-ESCALATION',
      'only a verified founder or admin identity in this tenant may resolve escalations'
    );
  END IF;

  IF p_action IN ('approve', 'edit') THEN
    IF p_content IS NULL OR btrim(p_content) = '' THEN
      RAISE EXCEPTION 'ERR-INVALID-CONTENT: approved or edited ruling requires non-empty content'
        USING ERRCODE = '22023';
    END IF;
    IF p_embedding IS NULL THEN
      RAISE EXCEPTION 'ERR-INVALID-EMBEDDING: approved or edited ruling requires an embedding'
        USING ERRCODE = '22023';
    END IF;

    v_title := coalesce(
      nullif(btrim(p_title), ''),
      left(split_part(btrim(p_content), E'\n', 1), 120)
    );
    v_new_status := CASE WHEN p_action = 'edit' THEN 'edited_and_approved' ELSE 'approved' END;

    -- Temporarily elevate within this validated SECURITY DEFINER scope to lock
    -- the Tier 1 sme:founder_rule note, restoring the prior GUC immediately.
    v_prev_override := coalesce(current_setting('zettel.governance_override', true), '');
    PERFORM set_config('zettel.governance_override', 'human_admin', true);
    BEGIN
      SELECT t.id INTO v_tag_id
        FROM tags t
       WHERE t.tenant_id = v_tenant
         AND t.name = 'sme:founder_rule';

      IF v_tag_id IS NULL THEN
        INSERT INTO tags (tenant_id, name, criticality_tier)
        VALUES (v_tenant, 'sme:founder_rule', 1)
        RETURNING id INTO v_tag_id;
      END IF;

      INSERT INTO atomic_notes (
        tenant_id, content, title, summary, ring, status,
        embedding, confidence, human_verified, verified_by, verified_at,
        touch_count, last_touched_at, source_uri, source_event_id, created_by_role
      ) VALUES (
        v_tenant,
        p_content,
        v_title,
        left(v_title, 200),
        'core',
        'active',
        p_embedding,
        1.0,
        true,
        v_identity.role || ':' || v_identity.internal_user_id,
        clock_timestamp(),
        1,
        clock_timestamp(),
        'sme://escalation/' || p_escalation_id::text,
        v_esc.source_event->>'event_id',
        v_identity.role
      )
      RETURNING id INTO v_note_id;

      INSERT INTO note_tags (tenant_id, note_id, tag_id)
      VALUES (v_tenant, v_note_id, v_tag_id);
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('zettel.governance_override', v_prev_override, true);
      RAISE;
    END;
    PERFORM set_config('zettel.governance_override', v_prev_override, true);
  ELSE
    v_new_status := 'rejected';
  END IF;

  UPDATE escalations
     SET status = v_new_status,
         founder_response = p_content,
         locked_note_id = v_note_id,
         resolved_at = clock_timestamp()
   WHERE id = p_escalation_id
   RETURNING escalations.resolved_at INTO v_resolved_at;

  INSERT INTO governance_audit_log (
    tenant_id, actor, action, target_table, target_id,
    previous_state, new_state, reason
  ) VALUES (
    v_tenant,
    v_identity.role || ':' || v_identity.internal_user_id,
    'sme:escalation_resolved',
    'escalations',
    p_escalation_id,
    jsonb_build_object('status', v_esc.status),
    jsonb_build_object(
      'status', v_new_status,
      'locked_note_id', v_note_id,
      'resolver_identity_id', p_resolver_identity_id,
      'action', p_action
    ),
    coalesce(nullif(btrim(p_content), ''), 'Escalation ' || v_new_status)
  );

  RETURN QUERY SELECT p_escalation_id, v_new_status, v_note_id, v_resolved_at;
END;
$$;

REVOKE EXECUTE ON FUNCTION zg_sme_resolve_escalation(uuid, text, uuid, text, text, vector(1024)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_sme_resolve_escalation(uuid, text, uuid, text, text, vector(1024))
  TO zg_api, zg_admin;
