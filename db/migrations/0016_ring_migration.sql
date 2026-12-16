-- M7: inward densification and ring migration (doc 03 Job 6, ADR-0001 D21).
--
-- Doc 03 Job 6, as built here:
--   * exterior -> connective: touch_count >= ring_connective_min_touches (3)
--     and at least ring_connective_min_edges (1) incident linking edge with
--     hebbian_weight >= ring_edge_floor_weight (0.40). Doc 03 asks for two
--     extends/exemplifies edges at 0.60; ingest only ever writes
--     topical_association edges, so that rule could never fire (D21).
--   * connective -> core: notes.cited_count >= ring_core_min_citations (5),
--     novelty_delta >= 1 - core_likeness_threshold, cited within the stale
--     window, no unprocessed friction flag and no open escalation on the
--     note, and core stays at or under core_capacity_alert_pct (20%) of the
--     tenant's active notes. Edge weights play no part (D21).
--   * core -> connective: a Tier 2 core note neither cited nor moved for
--     ring_core_stale_days (45).
--   * telemetry: sleep_runs.stats.rings, plus a warn event when core exceeds
--     core_capacity_alert_pct or exterior exceeds ring_exterior_alert_pct
--     (60%) in a run that promoted nothing out of exterior.
--
-- Citation counts. memory_edges.cited_count stays path utility (an edge that
-- led to a cited note). atomic_notes.cited_count is node utility: every
-- citation of the note in a final answer, including 0-hop entry hits that
-- no edge reached. last_cited_at is stamped only by the touch worker, so
-- housekeeping writes cannot reset the 45-day clock.
--
-- The ground-truth floor (0015) is asymmetric for rings: inward promotion
-- skips notes in a paused cluster, unless the note itself is
-- human_verified or the paused cluster is the residual one and smaller than
-- ground_truth_min_cluster_size; demotion always runs. Verifying a note
-- re-evaluates the floor at once, so a lifted pause holds from the next run.
-- "Redundant parallel paths compressed" is not built yet (BACKLOG).

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('ring_connective_min_touches', 3,
   'Touches an exterior note needs before promotion to connective (doc 03 Job 6).'),
  ('ring_connective_min_edges', 1,
   'Linking edges at or above ring_edge_floor_weight an exterior note needs before promotion to connective (ADR-0001 D21).'),
  ('ring_edge_floor_weight', 0.40,
   'Structural floor: minimum hebbian_weight of an edge counted for exterior -> connective promotion (ADR-0001 D21).'),
  ('ring_core_min_citations', 5,
   'Note-level citations (atomic_notes.cited_count) a connective note needs before promotion to core (doc 03 Job 6).'),
  ('ring_core_stale_days', 45,
   'Days without a citation (or a ring move) after which a Tier 2 core note is demoted to connective (doc 03 Job 6).'),
  ('ring_exterior_alert_pct', 0.60,
   'Exterior share of active notes above which a run with no exterior promotions raises a ring-health alert (doc 03 Job 6).');

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------

ALTER TABLE atomic_notes
  ADD COLUMN cited_count INT NOT NULL DEFAULT 0 CHECK (cited_count >= 0),
  ADD COLUMN last_cited_at TIMESTAMPTZ,
  ADD COLUMN ring_changed_at TIMESTAMPTZ;

-- Backfill before the stamp trigger exists (it would revert the write).
UPDATE atomic_notes SET ring_changed_at = created_at;
ALTER TABLE atomic_notes ALTER COLUMN ring_changed_at SET NOT NULL;

-- ring_changed_at is set by the database, never the caller (as
-- status_changed_at in 0012), so the stale clock cannot be backdated.
CREATE FUNCTION zg_stamp_ring_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT zg_is_admin() OR NEW.ring_changed_at IS NULL THEN
      NEW.ring_changed_at := clock_timestamp();
    END IF;
  ELSIF NEW.ring IS DISTINCT FROM OLD.ring THEN
    NEW.ring_changed_at := clock_timestamp();
  ELSIF NEW.ring_changed_at IS DISTINCT FROM OLD.ring_changed_at AND NOT zg_is_admin() THEN
    NEW.ring_changed_at := OLD.ring_changed_at;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_stamp_ring_change
  BEFORE INSERT OR UPDATE ON atomic_notes
  FOR EACH ROW EXECUTE FUNCTION zg_stamp_ring_change();


-- Backfill note citations from the touch events still in the queue
-- (final events carry cited_node_ids since M4).
WITH c AS (
  SELECT x.id::uuid AS note_id, count(*)::int AS n, max(q.created_at) AS at
  FROM reconsolidation_queue q
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(q.payload -> 'cited_node_ids') = 'array' THEN q.payload -> 'cited_node_ids'
         ELSE '[]'::jsonb END) AS x(id)
  WHERE q.event_type = 'touch_reinforce' AND q.processed AND q.payload ->> 'state' = 'final'
    AND x.id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  GROUP BY 1)
UPDATE atomic_notes n SET cited_count = c.n, last_cited_at = c.at
FROM c WHERE n.id = c.note_id;

-- The nightly stale scan reads only active Tier 2 core notes.
CREATE INDEX idx_atomic_notes_core_stale
  ON atomic_notes (tenant_id, (greatest(coalesce(last_cited_at, created_at), ring_changed_at)))
  WHERE ring = 'core' AND status = 'active' AND effective_tier = 2;

-- ---------------------------------------------------------------------------
-- The rings job
-- ---------------------------------------------------------------------------

ALTER TABLE sleep_runs DROP CONSTRAINT sleep_runs_jobs_check;
ALTER TABLE sleep_runs ADD CONSTRAINT sleep_runs_jobs_check CHECK (
  jobs <@ ARRAY['dedupe', 'prune', 'decay', 'contradictions', 'tag_hygiene', 'rings']::text[]
  AND cardinality(jobs) > 0);

-- Notes whose inward promotion the floor holds: in a paused cluster, except
-- the residual cluster below the minimum cluster size (small-tenant guard).
CREATE FUNCTION zg_ring_promotion_paused_notes() RETURNS TABLE (note_id uuid)
LANGUAGE sql STABLE
AS $$
  SELECT p.note_id
  FROM zg_ground_truth_paused_notes() p
  WHERE EXISTS (
          SELECT 1 FROM note_tags nt
          JOIN tags t ON t.id = nt.tag_id
          JOIN ground_truth_clusters g ON g.tenant_id = zg_current_tenant() AND g.kind = 'tag'
               AND g.cluster_key = coalesce(t.canonical_tag_id, t.id) AND g.paused
          WHERE nt.note_id = p.note_id)
     OR EXISTS (
          SELECT 1 FROM ground_truth_clusters g
          WHERE g.tenant_id = zg_current_tenant() AND g.kind = 'residual' AND g.paused
            AND g.active_notes >= greatest(zg_config_num('ground_truth_min_cluster_size', 10)::int, 1))
$$;

CREATE FUNCTION zg_sleep_rings(p_run uuid, p_dry_run boolean, p_limit int) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_touches int := zg_config_num('ring_connective_min_touches', 3)::int;
  v_edges int := zg_config_num('ring_connective_min_edges', 1)::int;
  v_wfloor numeric := zg_config_num('ring_edge_floor_weight', 0.40);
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
    'alerts', v_alerts);
  RETURN jsonb_build_object('rings', v);
END;
$$;

GRANT EXECUTE ON FUNCTION zg_ring_promotion_paused_notes(), zg_sleep_rings(uuid, boolean, int)
  TO zg_worker, zg_admin;

-- Runs the deterministic part of a run's jobs (0015 body plus rings, last,
-- so it sees the statuses noise and lifecycle just wrote).
CREATE OR REPLACE FUNCTION zg_sleep_run_deterministic(p_run uuid) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  r sleep_runs;
  v_batch int := zg_config_num('sleep_max_batch_size', 500)::int;
  v jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO r FROM sleep_runs WHERE id = p_run AND tenant_id = zg_current_tenant();
  IF NOT FOUND THEN PERFORM zg_deny('ERR-SLEEP', format('run %s not found for this tenant', p_run)); END IF;
  v_batch := least(v_batch, coalesce((r.params ->> 'batch_limit')::int, v_batch));
  -- The floor comes first: every job below reads the paused set it writes.
  v := v || jsonb_build_object('ground_truth', zg_ground_truth_evaluate(p_run, NOT r.dry_run));
  IF 'decay' = ANY (r.jobs) THEN
    v := v || zg_sleep_decay(r.dry_run);
  END IF;
  IF 'prune' = ANY (r.jobs) THEN
    v := v || zg_sleep_noise(r.dry_run, v_batch) || zg_sleep_lifecycle(r.dry_run, v_batch);
  END IF;
  IF 'contradictions' = ANY (r.jobs) THEN
    v := v || zg_sleep_friction_triage(r.dry_run, v_batch);
  END IF;
  IF 'rings' = ANY (r.jobs) THEN
    v := v || zg_sleep_rings(p_run, r.dry_run, v_batch);
  END IF;
  UPDATE sleep_runs SET stats = stats || v WHERE id = p_run;
  RETURN v;
END;
$$;

-- Cron runs every job, rings included (0012 body otherwise).
CREATE OR REPLACE FUNCTION zg_sleep_enqueue_due(p_interval_minutes int DEFAULT 240) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  n int;
BEGIN
  INSERT INTO sleep_runs (tenant_id, trigger, jobs, status, requested_by)
  SELECT t, 'cron', ARRAY['dedupe', 'prune', 'decay', 'contradictions', 'rings'], 'queued', 'zg-sleep-cron'
  FROM zg_sleep_tenants() AS t
  WHERE NOT EXISTS (SELECT 1 FROM tenant_sleep_policy p WHERE p.tenant_id = t AND NOT p.enabled)
    AND NOT EXISTS (SELECT 1 FROM sleep_runs r WHERE r.tenant_id = t
                    AND (r.status IN ('queued', 'running')
                         OR (r.trigger = 'cron'
                             AND r.created_at > clock_timestamp() - make_interval(mins => greatest(p_interval_minutes, 1)))));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

-- ---------------------------------------------------------------------------
-- Verifying a note re-evaluates the floor at once (0015 body plus the
-- re-evaluation), so the human's verdict counts before the next run.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION zg_admin_verify_note(p_note uuid, p_verified boolean, p_reason text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  n atomic_notes;
  v_new atomic_notes;
  v_floor jsonb;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'marking ground truth needs a human admin session');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-VERIFY', 'a reason is required');
  END IF;
  SELECT * INTO n FROM atomic_notes
  WHERE id = p_note AND tenant_id = zg_current_tenant() FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: note % not found in this tenant', p_note USING ERRCODE = 'ZG404';
  END IF;
  IF p_verified AND n.status <> 'active' THEN
    PERFORM zg_deny('ERR-VERIFY', format('note %s is %s; only an active note can be verified', p_note, n.status));
  END IF;
  IF n.human_verified = p_verified THEN
    RETURN jsonb_build_object('note_id', p_note, 'human_verified', p_verified, 'changed', false);
  END IF;

  UPDATE atomic_notes
  SET human_verified = p_verified,
      verified_by = CASE WHEN p_verified THEN zg_current_actor() END,
      verified_at = CASE WHEN p_verified THEN clock_timestamp() END
  WHERE id = p_note
  RETURNING * INTO v_new;

  INSERT INTO governance_audit_log (actor, action, target_table, target_id, previous_state, new_state, reason)
  VALUES (zg_current_actor(), CASE WHEN p_verified THEN 'verify_note' ELSE 'unverify_note' END,
          'atomic_notes', p_note,
          jsonb_build_object('human_verified', n.human_verified, 'verified_by', n.verified_by),
          jsonb_build_object('human_verified', v_new.human_verified, 'verified_by', v_new.verified_by,
                             'tier', v_new.effective_tier),
          left(p_reason, 2000));

  -- Never escalates: that stays with the sleep run.
  v_floor := zg_ground_truth_evaluate(NULL, false);
  RETURN jsonb_build_object('note_id', p_note, 'human_verified', p_verified, 'changed', true,
                            'verified_by', v_new.verified_by,
                            'floor_paused_clusters', v_floor -> 'paused');
END;
$$;
