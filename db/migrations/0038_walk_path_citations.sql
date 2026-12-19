-- M8: citation routes into the inner rings (ADR-0001 D29, BACKLOG P1 3).
--
-- Under SmolLM3 core stayed empty in every bench run (M8.md 2b to 2e). Two
-- signals, both recorded or computed always and both OFF by default, so at
-- the shipped values the rings job is exactly the 0036 job:
--
-- (A) Walk-path citations. The model may cite the last fact of a chain and
--     not the notes that led to it. The touch worker now records that second,
--     weaker signal and a tenant may weigh it toward core:
--
--   * atomic_notes.path_cited_count / last_path_cited_at: written only by
--     the touch worker. A context note on the walk path from an anchor to a
--     cited note (the anchor included, the cited note itself excluded) gets
--     one path citation per recall (touch payload path_node_ids).
--   * ring_core_path_citation_weight (0 = off, the install default; at most
--     1): the core gate reads cited_count + weight * path_cited_count
--     against ring_core_min_citations, and the cited-within-the-stale-window
--     check and the stale demotion clock also read last_path_cited_at. At 0
--     the rings job is exactly the 0036 job.
--
-- (B) Cited bypass of the exterior edge requirement. Exterior -> connective
--     needs a linking edge at the ring floor (D21, D28), so a standalone
--     fact that the model cites again and again never leaves exterior and
--     can never reach core, although D21 meant node utility to carry such a
--     note (on the M8.md 2e run, b1 cited 7 times and g1 cited 5 times stayed
--     exterior). ring_connective_cited_bypass (0 = off, the install default):
--     an exterior note with at least that many direct citations
--     (cited_count, not path citations) and ring_connective_min_touches
--     touches moves to connective without the edge.
--
--   * Both keys are on the per-tenant allow-list (0035, D27) and so are
--     recorded in sleep_runs.stats.rings.config.
--   * Archiving a note does not copy the path counters: atomic_notes_archive
--     keeps the 0017 columns (cited_count, last_cited_at, ring_changed_at).

ALTER TABLE atomic_notes
  ADD COLUMN path_cited_count INT NOT NULL DEFAULT 0 CHECK (path_cited_count >= 0),
  ADD COLUMN last_path_cited_at TIMESTAMPTZ;

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('ring_core_path_citation_weight', 0,
   'Weight of a walk-path citation (atomic_notes.path_cited_count) toward ring_core_min_citations; 0 = direct citations only (ADR-0001 D29).'),
  ('ring_connective_cited_bypass', 0,
   'Direct citations that let an exterior note reach connective without a linking edge at the ring floor; 0 = off (ADR-0001 D29).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('ring_core_path_citation_weight', 0, 1, FALSE),
  ('ring_connective_cited_bypass', 0, 100, TRUE);

-- 0036 body; the core gate and the stale clock now read path citations
-- weighted by ring_core_path_citation_weight, and exterior -> connective
-- takes the cited bypass.
CREATE OR REPLACE FUNCTION zg_sleep_rings(p_run uuid, p_dry_run boolean, p_limit int) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_touches int := zg_config_num('ring_connective_min_touches', 3)::int;
  v_edges int := zg_config_num('ring_connective_min_edges', 1)::int;
  v_bypass int := greatest(zg_config_num('ring_connective_cited_bypass', 0)::int, 0);
  v_floor jsonb := zg_ring_floor(p_run);
  v_wfloor numeric := (v_floor ->> 'effective')::numeric;
  v_cites int := zg_config_num('ring_core_min_citations', 5)::int;
  v_pw numeric := least(greatest(zg_config_num('ring_core_path_citation_weight', 0), 0), 1);
  v_novelty numeric := 1 - zg_config_num('core_likeness_threshold', 0.33);
  v_stale interval := make_interval(days => zg_config_num('ring_core_stale_days', 45)::int);
  v_core_pct numeric := zg_config_num('core_capacity_alert_pct', 0.20);
  v_ext_pct numeric := zg_config_num('ring_exterior_alert_pct', 0.60);
  v_active int;
  v_core int;
  v_room int;
  v_held uuid[];
  v_demoted uuid[];
  v_to_conn uuid[];
  v_to_core uuid[];
  v_held_floor int;
  v_held_cap int;
  r record;
  v_alerts jsonb := '[]'::jsonb;
  v jsonb;
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'ring migration runs per tenant');
  END IF;
  p_limit := greatest(coalesce(p_limit, 500), 0);

  v_held := ARRAY(SELECT DISTINCT note_id FROM zg_ring_promotion_paused_notes());

  -- 1. Outward first: stale core notes make room. Never paused by the floor.
  SELECT coalesce(array_agg(id), '{}') INTO v_demoted FROM (
    SELECT n.id FROM atomic_notes n
    WHERE n.tenant_id = v_tenant AND n.ring = 'core' AND n.status = 'active' AND n.effective_tier = 2
      AND greatest(coalesce(n.last_cited_at, n.created_at), n.ring_changed_at,
                   CASE WHEN v_pw > 0 THEN n.last_path_cited_at END) < clock_timestamp() - v_stale
    ORDER BY greatest(coalesce(n.last_cited_at, n.created_at), n.ring_changed_at,
                      CASE WHEN v_pw > 0 THEN n.last_path_cited_at END), n.id
    LIMIT p_limit) s;

  -- 2. Exterior -> connective: node touches plus a structural edge floor.
  WITH c AS (
    SELECT n.id, (h.note_id IS NOT NULL AND NOT n.human_verified) AS held
    FROM atomic_notes n
    LEFT JOIN unnest(v_held) AS h(note_id) ON h.note_id = n.id
    WHERE n.tenant_id = v_tenant AND n.ring = 'exterior' AND n.status = 'active' AND n.effective_tier = 2
      AND n.touch_count >= v_touches
      AND ((v_bypass > 0 AND n.cited_count >= v_bypass)
        OR (SELECT count(*) FROM memory_edges e
           JOIN atomic_notes o ON o.id = CASE WHEN e.source_note_id = n.id THEN e.target_note_id
                                              ELSE e.source_note_id END
           WHERE (e.source_note_id = n.id OR e.target_note_id = n.id)
             AND e.relation_type NOT IN ('contradicts', 'superseded_by', 'duplicate_of')
             AND e.hebbian_weight >= v_wfloor AND o.status = 'active') >= v_edges))
  SELECT coalesce((SELECT array_agg(id) FROM (SELECT id FROM c WHERE NOT held ORDER BY id LIMIT p_limit) x), '{}'),
         (SELECT count(*) FROM c WHERE held)::int
  INTO v_to_conn, v_held_floor FROM (SELECT 1) one;

  -- 3. Connective -> core: node citations, novelty, no open friction, capacity.
  SELECT count(*) FILTER (WHERE status = 'active')::int,
         count(*) FILTER (WHERE status = 'active' AND ring = 'core')::int
  INTO v_active, v_core
  FROM atomic_notes WHERE tenant_id = v_tenant;
  v_room := greatest(floor(v_core_pct * v_active)::int - (v_core - cardinality(v_demoted)), 0);

  WITH c AS (
    SELECT n.id,
           n.cited_count + v_pw * n.path_cited_count AS cited_count,
           greatest(n.last_cited_at, CASE WHEN v_pw > 0 THEN n.last_path_cited_at END) AS last_cited_at,
           (h.note_id IS NOT NULL AND NOT n.human_verified) AS held
    FROM atomic_notes n
    LEFT JOIN unnest(v_held) AS h(note_id) ON h.note_id = n.id
    WHERE n.tenant_id = v_tenant AND n.ring = 'connective' AND n.status = 'active' AND n.effective_tier = 2
      AND NOT (n.id = ANY (v_to_conn))
      AND n.cited_count + v_pw * n.path_cited_count >= v_cites
      AND n.novelty_delta >= v_novelty
      AND greatest(n.last_cited_at, CASE WHEN v_pw > 0 THEN n.last_path_cited_at END)
          >= clock_timestamp() - v_stale
      AND NOT EXISTS (SELECT 1 FROM reconsolidation_queue q
                      WHERE q.tenant_id = v_tenant AND q.event_type = 'friction_flag' AND NOT q.processed
                        AND (q.note_id = n.id OR q.related_note_id = n.id))
      AND NOT zg_note_has_open_escalation(n.id)),
  ok AS (SELECT * FROM c WHERE NOT held ORDER BY cited_count DESC, last_cited_at DESC, id)
  SELECT coalesce((SELECT array_agg(id) FROM (SELECT id FROM ok LIMIT least(v_room, p_limit)) x), '{}'),
         v_held_floor + (SELECT count(*) FROM c WHERE held)::int,
         greatest((SELECT count(*) FROM ok)::int - least(v_room, p_limit), 0)
  INTO v_to_core, v_held_floor, v_held_cap FROM (SELECT 1) one;

  IF NOT p_dry_run THEN
    UPDATE atomic_notes SET ring = 'connective' WHERE id = ANY (v_demoted);
    UPDATE atomic_notes SET ring = 'connective' WHERE id = ANY (v_to_conn);
    UPDATE atomic_notes SET ring = 'core' WHERE id = ANY (v_to_core);
    IF cardinality(v_demoted) + cardinality(v_to_conn) + cardinality(v_to_core) > 0 THEN
      INSERT INTO system_event_log (event_type, severity, payload)
      VALUES ('ring_migration', 'info', jsonb_build_object(
        'run_id', p_run,
        'core_to_connective', to_jsonb(v_demoted[1:100]),
        'exterior_to_connective', to_jsonb(v_to_conn[1:100]),
        'connective_to_core', to_jsonb(v_to_core[1:100])));
    END IF;
  END IF;

  -- 4. Ring health, as the graph stands after the moves (or would, dry).
  SELECT count(*)::int AS active,
         (count(*) FILTER (WHERE ring = 'core'))::int AS core,
         (count(*) FILTER (WHERE ring = 'connective'))::int AS connective,
         (count(*) FILTER (WHERE ring = 'exterior'))::int AS exterior
  INTO r
  FROM (SELECT CASE WHEN p_dry_run AND id = ANY (v_to_core) THEN 'core'::memory_ring
                    WHEN p_dry_run AND (id = ANY (v_demoted) OR id = ANY (v_to_conn)) THEN 'connective'::memory_ring
                    ELSE ring END AS ring
        FROM atomic_notes WHERE tenant_id = v_tenant AND status = 'active') s;

  IF r.active > 0 AND r.core::numeric > v_core_pct * r.active THEN
    v_alerts := v_alerts || jsonb_build_object('alert', 'core_over_capacity',
      'core_pct', round(r.core::numeric / r.active, 4), 'limit', v_core_pct);
  END IF;
  IF r.active > 0 AND r.exterior::numeric > v_ext_pct * r.active AND cardinality(v_to_conn) = 0 THEN
    v_alerts := v_alerts || jsonb_build_object('alert', 'exterior_stagnant',
      'exterior_pct', round(r.exterior::numeric / r.active, 4), 'limit', v_ext_pct);
  END IF;
  IF NOT p_dry_run AND jsonb_array_length(v_alerts) > 0 THEN
    INSERT INTO system_event_log (event_type, severity, payload)
    VALUES ('ring_health_alert', 'warn', jsonb_build_object('run_id', p_run, 'alerts', v_alerts,
            'active', r.active, 'core', r.core, 'connective', r.connective, 'exterior', r.exterior));
  END IF;

  v := jsonb_build_object(
    'core_to_connective', cardinality(v_demoted),
    'exterior_to_connective', cardinality(v_to_conn),
    'connective_to_core', cardinality(v_to_core),
    'promotion_floor_held', v_held_floor,
    'promotion_capacity_held', v_held_cap,
    'active', r.active, 'core', r.core, 'connective', r.connective, 'exterior', r.exterior,
    'core_pct', CASE WHEN r.active > 0 THEN round(r.core::numeric / r.active, 4) END,
    'exterior_pct', CASE WHEN r.active > 0 THEN round(r.exterior::numeric / r.active, 4) END,
    'alerts', v_alerts,
    'floor', v_floor);
  RETURN jsonb_build_object('rings', v);
END;
$$;

