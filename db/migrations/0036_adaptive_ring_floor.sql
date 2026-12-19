-- M8: adaptive ring floor (ADR-0001 D28).
--
-- The exterior -> connective edge floor (ring_edge_floor_weight, 0016, D21)
-- is one absolute number. On real models it froze the rings: ingest edges
-- start at cosine / 2 (0.24 to 0.34) and a 0.40 floor is out of reach
-- (M8.md 2b, 2c). Lowering it for everyone would let weak edges through on a
-- large, dense graph. So the floor can now follow the tenant's own graph:
--
--   * ring_floor_adaptive (0 = off, the install default; 1 = on). Off, the
--     floor is ring_edge_floor_weight, as before.
--   * On, the target is the ring_floor_percentile (0.75) of the hebbian
--     weights of the tenant's active linking edges (both ends active; not
--     contradicts, superseded_by or duplicate_of), clamped to
--     [ring_floor_min, ring_floor_max] (0.20, 0.50). A sparse graph gets a
--     floor near its best edges; a dense one a higher floor.
--   * The floor moves toward the target by at most ring_floor_max_step
--     (0.05) per run, from the floor the tenant's last non-dry rings run
--     used (or ring_edge_floor_weight on the first run), so a bulk import
--     cannot swing it in one night. The owner's min and max are hard limits.
--   * Under ring_floor_min_sample (20) linking edges there is too little to
--     measure, and the fixed floor applies.
--   * Every key is on the per-tenant allow-list (0035, D27). min > max is
--     refused when set per tenant, and falls back to the fixed floor if the
--     install values are inverted.
--   * Each rings run records how it chose the floor in stats.rings.floor
--     (mode, effective, target, percentile value, sample, previous).
--
-- The signal is the graph itself, not weekly ingest volume: volume is a
-- noisy proxy (a bulk import swings it) and says nothing about how well
-- connected the notes are.

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('ring_floor_adaptive', 0,
   'Adaptive ring edge floor: 1 follows the tenant''s edge-weight percentile, 0 uses ring_edge_floor_weight (ADR-0001 D28).'),
  ('ring_floor_percentile', 0.75,
   'Percentile of the tenant''s active linking-edge weights the adaptive floor targets (ADR-0001 D28).'),
  ('ring_floor_min', 0.20,
   'Lowest adaptive ring edge floor (ADR-0001 D28).'),
  ('ring_floor_max', 0.50,
   'Highest adaptive ring edge floor (ADR-0001 D28).'),
  ('ring_floor_max_step', 0.05,
   'Most the adaptive ring edge floor moves in one rings run (ADR-0001 D28).'),
  ('ring_floor_min_sample', 20,
   'Linking edges a tenant needs before the adaptive floor applies; below it the fixed floor does (ADR-0001 D28).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('ring_floor_adaptive', 0, 1, TRUE),
  ('ring_floor_percentile', 0.50, 0.95, FALSE),
  ('ring_floor_min', 0.05, 0.95, FALSE),
  ('ring_floor_max', 0.05, 0.95, FALSE),
  ('ring_floor_max_step', 0.01, 0.50, FALSE),
  ('ring_floor_min_sample', 5, 100000, TRUE);

-- A tenant's min may not exceed its max (fires before the 0035 guard, so a
-- refused value writes no audit row).
CREATE FUNCTION zg_tenant_config_floor_bounds() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_other numeric;
BEGIN
  SELECT coalesce(
           (SELECT o.value_numeric FROM tenant_config_overrides o
            WHERE o.tenant_id = NEW.tenant_id
              AND o.key = CASE NEW.key WHEN 'ring_floor_min' THEN 'ring_floor_max' ELSE 'ring_floor_min' END),
           (SELECT c.value_numeric FROM system_config c
            WHERE c.key = CASE NEW.key WHEN 'ring_floor_min' THEN 'ring_floor_max' ELSE 'ring_floor_min' END))
  INTO v_other;
  IF (NEW.key = 'ring_floor_min' AND NEW.value_numeric > v_other)
     OR (NEW.key = 'ring_floor_max' AND NEW.value_numeric < v_other) THEN
    PERFORM zg_deny('ERR-CONFIG', format('ring_floor_min must not exceed ring_floor_max (%s would cross %s)',
                                         NEW.value_numeric, v_other));
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_tenant_config_floor_bounds
  BEFORE INSERT OR UPDATE ON tenant_config_overrides
  FOR EACH ROW WHEN (NEW.key IN ('ring_floor_min', 'ring_floor_max'))
  EXECUTE FUNCTION zg_tenant_config_floor_bounds();

-- The edge floor a rings run uses for the session tenant, and how it was
-- chosen. p_run is the run asking (its own row is not a previous run); NULL
-- previews the floor a run would use now.
CREATE FUNCTION zg_ring_floor(p_run uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_fixed numeric := zg_config_num('ring_edge_floor_weight', 0.40);
  v_on boolean := zg_config_num('ring_floor_adaptive', 0) >= 1;
  v_pct numeric := zg_config_num('ring_floor_percentile', 0.75);
  v_min numeric := zg_config_num('ring_floor_min', 0.20);
  v_max numeric := zg_config_num('ring_floor_max', 0.50);
  v_step numeric := zg_config_num('ring_floor_max_step', 0.05);
  v_need int := zg_config_num('ring_floor_min_sample', 20)::int;
  v_sample int;
  v_q numeric;
  v_prev numeric;
  v_start numeric;
  v_target numeric;
  v_eff numeric;
BEGIN
  IF NOT v_on THEN
    RETURN jsonb_build_object('mode', 'fixed', 'reason', 'adaptive_off', 'effective', v_fixed);
  END IF;
  IF v_min > v_max THEN
    RETURN jsonb_build_object('mode', 'fixed', 'reason', 'bounds_inverted', 'effective', v_fixed,
                              'min', v_min, 'max', v_max);
  END IF;

  SELECT count(*)::int,
         round(percentile_cont(v_pct::float8) WITHIN GROUP (ORDER BY e.hebbian_weight::float8)::numeric, 4)
  INTO v_sample, v_q
  FROM memory_edges e
  JOIN atomic_notes s ON s.id = e.source_note_id AND s.status = 'active'
  JOIN atomic_notes t ON t.id = e.target_note_id AND t.status = 'active'
  WHERE e.tenant_id = v_tenant
    AND e.relation_type NOT IN ('contradicts', 'superseded_by', 'duplicate_of');

  IF v_sample < v_need THEN
    RETURN jsonb_build_object('mode', 'fixed', 'reason', 'too_few_edges', 'effective', v_fixed,
                              'sample', v_sample, 'min_sample', v_need);
  END IF;

  SELECT (r.stats -> 'rings' -> 'floor' ->> 'effective')::numeric INTO v_prev
  FROM sleep_runs r
  WHERE r.tenant_id = v_tenant AND NOT r.dry_run AND r.id IS DISTINCT FROM p_run
    AND r.stats -> 'rings' -> 'floor' ? 'effective'
  ORDER BY r.created_at DESC, r.id DESC
  LIMIT 1;

  v_start := coalesce(v_prev, v_fixed);
  v_target := least(greatest(v_q, v_min), v_max);
  v_eff := v_start + least(greatest(v_target - v_start, -v_step), v_step);
  v_eff := round(least(greatest(v_eff, v_min), v_max), 4);

  RETURN jsonb_build_object(
    'mode', 'adaptive', 'effective', v_eff, 'target', v_target,
    'percentile', v_pct, 'percentile_value', v_q, 'sample', v_sample,
    'previous', v_prev, 'start', v_start, 'fixed', v_fixed,
    'min', v_min, 'max', v_max, 'max_step', v_step,
    'reason', CASE WHEN v_eff = v_target THEN 'at_target' ELSE 'stepping' END);
END;
$$;

GRANT EXECUTE ON FUNCTION zg_ring_floor(uuid) TO zg_worker, zg_admin;

-- 0016 body; the edge floor now comes from zg_ring_floor, and the run
-- records it in stats.rings.floor.
CREATE OR REPLACE FUNCTION zg_sleep_rings(p_run uuid, p_dry_run boolean, p_limit int) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_touches int := zg_config_num('ring_connective_min_touches', 3)::int;
  v_edges int := zg_config_num('ring_connective_min_edges', 1)::int;
  v_floor jsonb := zg_ring_floor(p_run);
  v_wfloor numeric := (v_floor ->> 'effective')::numeric;
  v_cites int := zg_config_num('ring_core_min_citations', 5)::int;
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
      AND greatest(coalesce(n.last_cited_at, n.created_at), n.ring_changed_at) < clock_timestamp() - v_stale
    ORDER BY greatest(coalesce(n.last_cited_at, n.created_at), n.ring_changed_at), n.id
    LIMIT p_limit) s;

  -- 2. Exterior -> connective: node touches plus a structural edge floor.
  WITH c AS (
    SELECT n.id, (h.note_id IS NOT NULL AND NOT n.human_verified) AS held
    FROM atomic_notes n
    LEFT JOIN unnest(v_held) AS h(note_id) ON h.note_id = n.id
    WHERE n.tenant_id = v_tenant AND n.ring = 'exterior' AND n.status = 'active' AND n.effective_tier = 2
      AND n.touch_count >= v_touches
      AND (SELECT count(*) FROM memory_edges e
           JOIN atomic_notes o ON o.id = CASE WHEN e.source_note_id = n.id THEN e.target_note_id
                                              ELSE e.source_note_id END
           WHERE (e.source_note_id = n.id OR e.target_note_id = n.id)
             AND e.relation_type NOT IN ('contradicts', 'superseded_by', 'duplicate_of')
             AND e.hebbian_weight >= v_wfloor AND o.status = 'active') >= v_edges)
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
    SELECT n.id, n.cited_count, n.last_cited_at,
           (h.note_id IS NOT NULL AND NOT n.human_verified) AS held
    FROM atomic_notes n
    LEFT JOIN unnest(v_held) AS h(note_id) ON h.note_id = n.id
    WHERE n.tenant_id = v_tenant AND n.ring = 'connective' AND n.status = 'active' AND n.effective_tier = 2
      AND NOT (n.id = ANY (v_to_conn))
      AND n.cited_count >= v_cites
      AND n.novelty_delta >= v_novelty
      AND n.last_cited_at >= clock_timestamp() - v_stale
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
