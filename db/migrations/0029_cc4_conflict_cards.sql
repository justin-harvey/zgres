-- CC-4 follow-up: side-by-side conflict cards (ADR-0005 CC-4, decided 2026-12-17).
--
-- An open conflict is a `contradicts` edge between two ACTIVE notes of the
-- tenant (the same definition `zg_interview_scan_gaps()` uses). The engine
-- never picks a side (ADR-0003 D8, ADR-0001 D20); these functions let an
-- owner or admin do it from one card in the review queue.
--
-- Adds:
--   1. `zg_conflict_list(limit)`: one row per unordered note pair (an A->B and
--      a B->A edge make ONE card), both versions with source, date, author,
--      tier, lock and verification state. A = older note, B = newer.
--   2. `zg_conflict_resolve(edge, action, ...)`: SECURITY DEFINER resolver.
--      Actions:
--        keep_a / keep_b  the kept note is marked human_verified (unless it
--                         is Tier 0, which is frozen); the other is
--                         superseded with a `superseded_by` edge to it.
--        reconcile        one new human_verified note (caller embeds it);
--                         BOTH originals are superseded by it.
--        scope_both       "both true, in different cases": two new scoped
--                         human_verified notes, each superseding its
--                         original; no contradicts edge between them.
--      Rules:
--        * Superseded, never deleted. The `contradicts` edge stays as history
--          (the card disappears because one side is no longer active).
--        * Resolving is not locking: new notes carry Tier 2 tags only, never
--          `sme:founder_rule`, `axiom:*` or `anchor:*`. Locking stays the
--          separate review-queue step.
--        * A Tier 0 note is never superseded here (Procedure B amends axioms).
--        * Superseding a Tier 1 note (a locked rule) needs p_confirm_rule =
--          true; the API only passes it for owners and admins (ADR-0003 D7).
--        * One hash-chained `governance_audit_log` row ('conflict:<action>')
--          records both prior states, the choice and who made it; the guard
--          trigger adds its usual governance_override rows.

-- ---------------------------------------------------------------------------
-- 1. List open conflicts
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_conflict_note_card(p_note uuid) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', n.id,
    'title', coalesce(nullif(btrim(n.title), ''), left(coalesce(n.summary, n.content), 80)),
    'summary', coalesce(n.summary, ''),
    'content', n.content,
    'ring', n.ring,
    'tier', n.effective_tier,
    'human_verified', n.human_verified,
    'locked_rule', EXISTS (
      SELECT 1 FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id = n.id AND t.name = 'sme:founder_rule'),
    'tags', coalesce((
      SELECT jsonb_agg(t.name ORDER BY t.name)
        FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id = n.id), '[]'::jsonb),
    'created_at', n.created_at,
    -- Published proposals carry metadata.import; older rows only a source_uri
    -- such as import://<kind>/<name>#<section> or <scheme>://<rest>.
    'source_kind', coalesce(
      n.metadata #>> '{import,source_kind}',
      CASE WHEN n.source_uri LIKE 'import://%' THEN split_part(substr(n.source_uri, 10), '/', 1) END,
      CASE WHEN n.source_event_id IS NOT NULL THEN 'platform' END,
      CASE WHEN n.source_uri LIKE '%://%' THEN split_part(n.source_uri, '://', 1) END,
      'note'),
    'source_name', coalesce(
      n.metadata #>> '{import,source_name}',
      CASE WHEN n.source_uri LIKE 'import://%'
           THEN nullif(split_part(substr(n.source_uri, 10 + length(split_part(substr(n.source_uri, 10), '/', 1)) + 1), '#', 1), '') END,
      n.source_uri),
    'source_section', coalesce(
      n.metadata #>> '{import,source_section}',
      CASE WHEN n.source_uri LIKE 'import://%#%' THEN nullif(split_part(n.source_uri, '#', 2), '') END),
    'author', coalesce(p.created_by, n.verified_by, n.created_by_role)
  )
  FROM atomic_notes n
  LEFT JOIN LATERAL (
    SELECT pn.created_by FROM proposed_notes pn
     WHERE pn.published_note_id = n.id AND pn.tenant_id = n.tenant_id
     ORDER BY pn.reviewed_at DESC NULLS LAST LIMIT 1
  ) p ON true
  WHERE n.id = p_note AND n.tenant_id = zg_current_tenant()
$$;

CREATE FUNCTION zg_conflict_list(p_limit int DEFAULT 50) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  WITH pairs AS (
    SELECT DISTINCT ON (least(e.source_note_id, e.target_note_id), greatest(e.source_note_id, e.target_note_id))
      e.id AS edge_id, e.created_at, e.created_by,
      CASE WHEN s.created_at <= t.created_at THEN s.id ELSE t.id END AS note_a,
      CASE WHEN s.created_at <= t.created_at THEN t.id ELSE s.id END AS note_b
    FROM memory_edges e
    JOIN atomic_notes s ON s.id = e.source_note_id AND s.status = 'active'
    JOIN atomic_notes t ON t.id = e.target_note_id AND t.status = 'active'
    WHERE e.tenant_id = zg_current_tenant()
      AND e.relation_type = 'contradicts'
    ORDER BY least(e.source_note_id, e.target_note_id), greatest(e.source_note_id, e.target_note_id), e.created_at
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'conflict_id', p.edge_id,
      'flagged_at', p.created_at,
      'flagged_by', p.created_by,
      'a', zg_conflict_note_card(p.note_a),
      'b', zg_conflict_note_card(p.note_b)
    ) ORDER BY p.created_at DESC), '[]'::jsonb)
  FROM (SELECT * FROM pairs ORDER BY created_at DESC LIMIT greatest(1, least(coalesce(p_limit, 50), 200))) p
$$;

REVOKE ALL ON FUNCTION zg_conflict_note_card(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION zg_conflict_list(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_conflict_note_card(uuid) TO zg_api, zg_admin;
GRANT EXECUTE ON FUNCTION zg_conflict_list(int) TO zg_api, zg_admin;

-- ---------------------------------------------------------------------------
-- 2. Resolve one conflict
-- ---------------------------------------------------------------------------

-- Internal: publish one human_verified note that supersedes p_from (1 or 2
-- notes), carrying forward Tier 2 tags and graph edges except superseded_by
-- edges and edges between the conflicting pair itself.
CREATE FUNCTION zg_conflict_publish(
  p_tenant uuid, p_actor text, p_from uuid[], p_pair uuid[],
  p_content text, p_title text, p_embedding vector(1024), p_embedding_model text,
  p_ring memory_ring, p_edge uuid, p_action text
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
  v_content text := btrim(replace(p_content, E'\r\n', E'\n'));
  v_title text;
BEGIN
  IF v_content IS NULL OR v_content = '' THEN
    RAISE EXCEPTION 'ERR-INVALID-CONTENT: % needs non-empty content', p_action USING ERRCODE = '22023';
  END IF;
  IF p_embedding IS NULL THEN
    RAISE EXCEPTION 'ERR-INVALID-EMBEDDING: % needs an embedding', p_action USING ERRCODE = '22023';
  END IF;
  v_title := coalesce(nullif(btrim(p_title), ''), left(split_part(v_content, E'\n', 1), 120));

  INSERT INTO atomic_notes (
    tenant_id, content, title, summary, ring, status, embedding, confidence,
    human_verified, verified_by, verified_at, touch_count, last_touched_at,
    source_uri, content_hash, metadata
  ) VALUES (
    p_tenant, v_content, v_title, left(v_content, 240), p_ring, 'active', p_embedding, 1.0,
    TRUE, p_actor, clock_timestamp(), 1, clock_timestamp(),
    'conflict://' || p_edge::text || '/' || p_action,
    encode(sha256(convert_to(v_content, 'UTF8')), 'hex'),
    jsonb_build_object(
      'conflict', jsonb_build_object('conflict_id', p_edge, 'action', p_action, 'supersedes', to_jsonb(p_from)),
      'embedding_model', coalesce(p_embedding_model, 'unknown'))
  ) RETURNING id INTO v_id;

  UPDATE atomic_notes SET status = 'superseded', status_changed_at = clock_timestamp()
   WHERE id = ANY (p_from) AND tenant_id = p_tenant;

  INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
  SELECT p_tenant, f, v_id, 'superseded_by', 1.0, 'conflict:' || p_actor FROM unnest(p_from) f
  ON CONFLICT DO NOTHING;

  INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
  SELECT DISTINCT p_tenant, v_id, nt.tag_id, 'conflict:carry_forward'
    FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
   WHERE nt.note_id = ANY (p_from) AND nt.tenant_id = p_tenant AND t.criticality_tier = 2
  ON CONFLICT DO NOTHING;

  INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
  SELECT DISTINCT ON (e.target_note_id, e.relation_type)
         p_tenant, v_id, e.target_note_id, e.relation_type, e.hebbian_weight, 'conflict:carry_forward'
    FROM memory_edges e
   WHERE e.tenant_id = p_tenant AND e.source_note_id = ANY (p_from)
     AND e.relation_type <> 'superseded_by' AND NOT (e.target_note_id = ANY (p_pair))
   ORDER BY e.target_note_id, e.relation_type, e.hebbian_weight DESC
  ON CONFLICT DO NOTHING;

  INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
  SELECT DISTINCT ON (e.source_note_id, e.relation_type)
         p_tenant, e.source_note_id, v_id, e.relation_type, e.hebbian_weight, 'conflict:carry_forward'
    FROM memory_edges e
   WHERE e.tenant_id = p_tenant AND e.target_note_id = ANY (p_from)
     AND e.relation_type <> 'superseded_by' AND NOT (e.source_note_id = ANY (p_pair))
   ORDER BY e.source_note_id, e.relation_type, e.hebbian_weight DESC
  ON CONFLICT DO NOTHING;

  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION zg_conflict_publish(uuid, text, uuid[], uuid[], text, text, vector, text, memory_ring, uuid, text) FROM PUBLIC;

CREATE FUNCTION zg_conflict_resolve(
  p_conflict_id uuid,
  p_action text,
  p_content_a text DEFAULT NULL,
  p_embedding_a vector(1024) DEFAULT NULL,
  p_content_b text DEFAULT NULL,
  p_embedding_b vector(1024) DEFAULT NULL,
  p_title_a text DEFAULT NULL,
  p_title_b text DEFAULT NULL,
  p_embedding_model text DEFAULT NULL,
  p_confirm_rule boolean DEFAULT FALSE,
  p_reason text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_actor text := zg_current_actor();
  e memory_edges;
  a atomic_notes;
  b atomic_notes;
  v_tmp atomic_notes;
  v_keep atomic_notes;
  v_lose atomic_notes;
  v_superseded uuid[] := '{}';
  v_kept uuid[] := '{}';
  v_new uuid[] := '{}';
  v_id uuid;
  v_prev_override text;
  v_audit bigint;
  v_pair uuid[];
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'session tenant is not set');
  END IF;
  IF p_action NOT IN ('keep_a', 'keep_b', 'reconcile', 'scope_both') THEN
    RAISE EXCEPTION 'ERR-INVALID-ACTION: action must be keep_a, keep_b, reconcile or scope_both'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO e FROM memory_edges
   WHERE id = p_conflict_id AND tenant_id = v_tenant AND relation_type = 'contradicts';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: conflict % not found', p_conflict_id USING ERRCODE = 'P0002';
  END IF;

  -- Lock both notes in a stable order, then orient A = older, B = newer
  -- (the same orientation zg_conflict_list shows).
  SELECT * INTO a FROM atomic_notes WHERE id = least(e.source_note_id, e.target_note_id) AND tenant_id = v_tenant FOR UPDATE;
  SELECT * INTO b FROM atomic_notes WHERE id = greatest(e.source_note_id, e.target_note_id) AND tenant_id = v_tenant FOR UPDATE;
  IF a.id IS NULL OR b.id IS NULL OR a.status <> 'active' OR b.status <> 'active' THEN
    RAISE EXCEPTION 'ERR-CONFLICT: conflict % is no longer open (one version is not active)', p_conflict_id
      USING ERRCODE = '23505';
  END IF;
  IF b.created_at < a.created_at THEN
    v_tmp := a; a := b; b := v_tmp;
  END IF;
  v_pair := ARRAY[a.id, b.id];

  IF p_action = 'keep_a' THEN v_keep := a; v_lose := b;
  ELSIF p_action = 'keep_b' THEN v_keep := b; v_lose := a;
  END IF;

  -- Which notes this action supersedes
  v_superseded := CASE WHEN p_action IN ('keep_a', 'keep_b') THEN ARRAY[v_lose.id] ELSE v_pair END;

  IF EXISTS (SELECT 1 FROM atomic_notes WHERE id = ANY (v_superseded) AND effective_tier = 0) THEN
    PERFORM zg_deny('ERR-T0-IMMUTABLE', 'a Tier 0 note cannot be superseded from a conflict card: amend the axiom under Procedure B');
  END IF;
  IF EXISTS (SELECT 1 FROM atomic_notes WHERE id = ANY (v_superseded) AND effective_tier = 1)
     AND NOT coalesce(p_confirm_rule, FALSE) THEN
    RAISE EXCEPTION 'ERR-RULE-CONFIRM: this resolution supersedes a locked rule; an owner or admin must confirm it'
      USING ERRCODE = '42501';
  END IF;

  v_prev_override := coalesce(current_setting('zettel.governance_override', true), '');
  PERFORM set_config('zettel.governance_override', 'human_admin', true);
  BEGIN
    IF p_action IN ('keep_a', 'keep_b') THEN
      UPDATE atomic_notes SET status = 'superseded', status_changed_at = clock_timestamp()
       WHERE id = v_lose.id;
      INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
      VALUES (v_tenant, v_lose.id, v_keep.id, 'superseded_by', 1.0, 'conflict:' || v_actor)
      ON CONFLICT DO NOTHING;
      IF NOT v_keep.human_verified AND v_keep.effective_tier <> 0 THEN
        UPDATE atomic_notes SET human_verified = TRUE, verified_by = v_actor, verified_at = clock_timestamp()
         WHERE id = v_keep.id;
      END IF;
      v_kept := ARRAY[v_keep.id];
    ELSIF p_action = 'reconcile' THEN
      v_id := zg_conflict_publish(v_tenant, v_actor, v_pair, v_pair, p_content_a, p_title_a, p_embedding_a,
                                  p_embedding_model, least(a.ring, b.ring), p_conflict_id, p_action);
      v_new := ARRAY[v_id];
    ELSE
      IF btrim(coalesce(p_content_a, '')) = btrim(coalesce(p_content_b, '')) THEN
        RAISE EXCEPTION 'ERR-INVALID-CONTENT: scope_both needs two different scoped versions' USING ERRCODE = '22023';
      END IF;
      v_id := zg_conflict_publish(v_tenant, v_actor, ARRAY[a.id], v_pair, p_content_a, p_title_a, p_embedding_a,
                                  p_embedding_model, a.ring, p_conflict_id, p_action);
      v_new := ARRAY[v_id];
      v_id := zg_conflict_publish(v_tenant, v_actor, ARRAY[b.id], v_pair, p_content_b, p_title_b, p_embedding_b,
                                  p_embedding_model, b.ring, p_conflict_id, p_action);
      v_new := v_new || v_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('zettel.governance_override', v_prev_override, true);
    RAISE;
  END;
  PERFORM set_config('zettel.governance_override', v_prev_override, true);

  INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                    previous_state, new_state, reason)
  VALUES (
    v_tenant, v_actor, 'conflict:' || p_action, 'memory_edges', p_conflict_id,
    jsonb_build_object('a', zg_note_audit_state(a), 'b', zg_note_audit_state(b)),
    jsonb_build_object('action', p_action, 'kept', to_jsonb(v_kept), 'published', to_jsonb(v_new),
                       'superseded', to_jsonb(v_superseded), 'confirmed_rule', coalesce(p_confirm_rule, FALSE)),
    left(coalesce(nullif(btrim(p_reason), ''), 'conflict resolved in review queue'), 2000)
  ) RETURNING id INTO v_audit;

  RETURN jsonb_build_object(
    'conflict_id', p_conflict_id, 'action', p_action,
    'kept_note_ids', to_jsonb(v_kept), 'published_note_ids', to_jsonb(v_new),
    'superseded_note_ids', to_jsonb(v_superseded), 'audit_id', v_audit);
END;
$$;

REVOKE ALL ON FUNCTION zg_conflict_resolve(uuid, text, text, vector, text, vector, text, text, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_conflict_resolve(uuid, text, text, vector, text, vector, text, text, text, boolean, text) TO zg_api, zg_admin;
