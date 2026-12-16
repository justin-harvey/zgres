-- M7: pruning keeps running under the ground-truth floor (ADR-0001 D22,
-- amends D20 at Justin's decision, 2026-12-16).
--
-- Below the 15% floor a cluster must still shed noise, or it becomes a junk
-- drawer while it waits for human review. So noise quarantine (Job 2),
-- pruning of expired quarantine, cold archival, Job 4 edge pruning and
-- applying dedupe verdicts no longer pause. What still waits in a paused
-- cluster:
--   * inward ring promotion (0016, D21);
--   * pending contradiction verdicts (a teacher picking which fact wins).
-- Evaluation, the escalation row and the waiver are unchanged.
--
-- Also: the archive move now copies cited_count, last_cited_at and
-- ring_changed_at (0016 columns).

ALTER TABLE atomic_notes_archive
  ADD COLUMN cited_count INT NOT NULL DEFAULT 0,
  ADD COLUMN last_cited_at TIMESTAMPTZ,
  ADD COLUMN ring_changed_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION zg_ground_truth_evaluate(p_run uuid, p_escalate boolean) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_floor numeric := zg_config_num('human_ground_truth_floor', 0.15);
  v_min int := greatest(zg_config_num('ground_truth_min_cluster_size', 10)::int, 1);
  v_waiver int := zg_config_num('ground_truth_waiver_days', 7)::int;
  v_reesc int := zg_config_num('ground_truth_reescalate_days', 7)::int;
  g ground_truth_clusters;
  v_audit bigint;
  v_escalated int := 0;
  v jsonb;
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'the ground-truth floor is evaluated per tenant');
  END IF;

  DELETE FROM ground_truth_clusters WHERE tenant_id = v_tenant;

  WITH tagged AS (
    SELECT DISTINCT nt.note_id, coalesce(t.canonical_tag_id, t.id) AS key, n.human_verified
    FROM atomic_notes n
    JOIN note_tags nt ON nt.note_id = n.id
    JOIN tags t ON t.id = nt.tag_id
    WHERE n.tenant_id = v_tenant AND n.status = 'active' AND t.criticality_tier = 2),
  sized AS (
    SELECT key, count(*)::int AS active, (count(*) FILTER (WHERE human_verified))::int AS verified
    FROM tagged GROUP BY key HAVING count(*) >= v_min),
  residual AS (
    SELECT count(*)::int AS active, (count(*) FILTER (WHERE n.human_verified))::int AS verified
    FROM atomic_notes n
    WHERE n.tenant_id = v_tenant AND n.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM tagged x JOIN sized s ON s.key = x.key WHERE x.note_id = n.id)),
  allc AS (
    SELECT s.key, 'tag'::text AS kind, coalesce((SELECT name FROM tags WHERE id = s.key), s.key::text) AS label,
           s.active, s.verified
    FROM sized s
    UNION ALL
    SELECT v_tenant, 'residual', 'notes outside every tag cluster', r.active, r.verified
    FROM residual r WHERE r.active > 0),
  scored AS (
    SELECT c.*, c.verified::numeric < v_floor * c.active AS breached,
           (SELECT max(r.created_at) + make_interval(days => v_waiver)
            FROM governance_audit_log a
            JOIN governance_audit_log r ON r.resolves_audit_id = a.id
            WHERE a.tenant_id = v_tenant AND a.target_id = c.key
              AND a.action = 'sleep:ground_truth_floor_breach'
              AND r.action = 'resolve:approve_mutation') AS waived_until
    FROM allc c)
  INSERT INTO ground_truth_clusters (cluster_key, kind, label, active_notes, verified_notes, floor,
                                     breached, waived_until, paused, run_id)
  SELECT key, kind, label, active, verified, v_floor, breached,
         CASE WHEN waived_until > clock_timestamp() THEN waived_until END,
         breached AND NOT coalesce(waived_until > clock_timestamp(), false),
         p_run
  FROM scored;

  FOR g IN SELECT * FROM ground_truth_clusters WHERE tenant_id = v_tenant AND paused ORDER BY kind, label LOOP
    -- The cluster's latest escalation that is still open or still recent.
    SELECT a.id INTO v_audit FROM governance_audit_log a
    WHERE a.tenant_id = v_tenant AND a.target_id = g.cluster_key
      AND a.action = 'sleep:ground_truth_floor_breach'
      AND (a.created_at > clock_timestamp() - make_interval(days => v_reesc)
           OR NOT EXISTS (SELECT 1 FROM governance_audit_log r WHERE r.resolves_audit_id = a.id))
    ORDER BY a.id DESC LIMIT 1;
    IF NOT FOUND THEN
      v_audit := NULL;
      IF p_escalate THEN
        INSERT INTO governance_audit_log (action, target_table, target_id, new_state, reason, requires_review)
        VALUES ('sleep:ground_truth_floor_breach', 'ground_truth_clusters', g.cluster_key,
                jsonb_build_object('kind', g.kind, 'label', g.label, 'active_notes', g.active_notes,
                                   'verified_notes', g.verified_notes, 'ratio', g.ratio,
                                   'floor', g.floor, 'run_id', p_run),
                format('Ground-truth floor breached in %s cluster %s: %s of %s active notes human-verified (%s < %s). '
                       'Ring promotion and contradiction verdicts are paused there; pruning continues. Verify notes '
                       '(zg note verify), or approve to waive the pause for %s days (axiom:human_ground_truth_floor).',
                       g.kind, g.label, g.verified_notes, g.active_notes, g.ratio, g.floor, v_waiver),
                true)
        RETURNING id INTO v_audit;
        INSERT INTO system_event_log (event_type, severity, payload)
        VALUES ('ground_truth_floor_breach', 'warn',
                jsonb_build_object('cluster_key', g.cluster_key, 'kind', g.kind, 'label', g.label,
                                   'ratio', g.ratio, 'audit_id', v_audit, 'run_id', p_run));
        v_escalated := v_escalated + 1;
      END IF;
    END IF;
    IF v_audit IS NOT NULL THEN
      UPDATE ground_truth_clusters SET escalation_audit_id = v_audit
      WHERE tenant_id = v_tenant AND cluster_key = g.cluster_key;
    END IF;
  END LOOP;

  SELECT jsonb_build_object(
           'floor', v_floor,
           'clusters', count(*),
           'breached', count(*) FILTER (WHERE breached),
           'waived', count(*) FILTER (WHERE breached AND NOT paused),
           'paused', count(*) FILTER (WHERE paused),
           'escalated', v_escalated,
           'paused_clusters', coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'label', label, 'ratio', ratio))
                                       FILTER (WHERE paused), '[]'::jsonb))
  INTO v FROM ground_truth_clusters WHERE tenant_id = v_tenant;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION zg_sleep_decay(p_dry_run boolean) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_lambda numeric := (SELECT decay_rate FROM tag_rulesets WHERE criticality_tier = 2);
  v_floor numeric := zg_config_num('sleep_edge_prune_weight', 0.05);
  v_decayed int;
  v_pruned int;
BEGIN
  -- One statement: every CTE sees the same snapshot, so the history copy
  -- reads each pruned edge before the delete removes it.
  WITH d AS (
    SELECT e.id,
           e.hebbian_weight * exp(-v_lambda * extract(epoch FROM clock_timestamp()
             - greatest(coalesce(e.last_decayed_at, e.created_at), coalesce(e.last_touched_at, e.created_at))) / 86400.0) AS w
    FROM memory_edges e
    JOIN atomic_notes s ON s.id = e.source_note_id
    JOIN atomic_notes t ON t.id = e.target_note_id
    WHERE e.tenant_id = zg_current_tenant()
      AND s.effective_tier = 2 AND t.effective_tier = 2
      AND e.relation_type NOT IN ('duplicate_of', 'superseded_by')
      AND greatest(coalesce(e.last_decayed_at, e.created_at), coalesce(e.last_touched_at, e.created_at))
          < clock_timestamp() - interval '1 hour'),
  upd AS (
    UPDATE memory_edges e
    SET hebbian_weight = round(greatest(d.w, 0), 4), last_decayed_at = clock_timestamp()
    FROM d WHERE e.id = d.id AND d.w >= v_floor AND NOT p_dry_run
    RETURNING e.id),
  hist AS (
    INSERT INTO memory_edges_history (edge_id, tenant_id, source_note_id, target_note_id, relation_type,
      hebbian_weight, touch_count, cited_count, created_by, created_at, removed_reason)
    SELECT e.id, e.tenant_id, e.source_note_id, e.target_note_id, e.relation_type,
           round(greatest(d.w, 0), 4), e.touch_count, e.cited_count, e.created_by, e.created_at, 'decay_prune'
    FROM memory_edges e JOIN d ON d.id = e.id
    WHERE d.w < v_floor AND NOT p_dry_run
    RETURNING edge_id),
  del AS (
    DELETE FROM memory_edges e USING d
    WHERE e.id = d.id AND d.w < v_floor AND NOT p_dry_run
    RETURNING e.id)
  SELECT count(*) FILTER (WHERE w >= v_floor), count(*) FILTER (WHERE w < v_floor)
  INTO v_decayed, v_pruned
  FROM d;
  RETURN jsonb_build_object('edges_decayed', v_decayed, 'edges_pruned', v_pruned);
END;
$$;

CREATE OR REPLACE FUNCTION zg_sleep_noise(p_dry_run boolean, p_limit int) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_age int := zg_config_num('noise_min_age_days', 30)::int;
  v_pct numeric := zg_config_num('noise_density_percentile', 0.05);
  v_cut numeric;
  v_ids uuid[];
BEGIN
  -- percentile_disc returns a value from the set itself; percentile_cont
  -- interpolates in double precision, which rounds 1/12 below the exact
  -- numeric density of the very notes it should catch.
  SELECT percentile_disc(v_pct) WITHIN GROUP (ORDER BY d) INTO v_cut
  FROM (SELECT length(n.search_tsv)::numeric
               / greatest(coalesce(array_length(regexp_split_to_array(btrim(n.content), '\s+'), 1), 1), 1) AS d
        FROM atomic_notes n
        WHERE n.tenant_id = zg_current_tenant() AND n.status = 'active' AND n.effective_tier = 2) x;

  SELECT array_agg(id) INTO v_ids FROM (
    SELECT n.id FROM atomic_notes n
    WHERE n.tenant_id = zg_current_tenant() AND n.status = 'active' AND n.effective_tier = 2
      AND NOT n.human_verified
      AND n.created_at < clock_timestamp() - make_interval(days => v_age)
      AND n.touch_count = 0
      AND NOT EXISTS (SELECT 1 FROM memory_edges e WHERE e.source_note_id = n.id OR e.target_note_id = n.id)
      AND length(n.search_tsv)::numeric
          / greatest(coalesce(array_length(regexp_split_to_array(btrim(n.content), '\s+'), 1), 1), 1) <= v_cut
      AND NOT zg_note_has_open_escalation(n.id)
    ORDER BY n.created_at
    LIMIT greatest(p_limit, 0)) q;

  IF NOT p_dry_run AND v_ids IS NOT NULL THEN
    UPDATE atomic_notes SET status = 'quarantined' WHERE id = ANY (v_ids);
    INSERT INTO system_event_log (event_type, payload)
    VALUES ('sleep_noise_quarantine', jsonb_build_object('note_ids', to_jsonb(v_ids), 'density_cut', v_cut));
  END IF;
  RETURN jsonb_build_object('noise_quarantined', coalesce(cardinality(v_ids), 0), 'density_cut', v_cut);
END;
$$;

CREATE OR REPLACE FUNCTION zg_sleep_lifecycle(p_dry_run boolean, p_limit int) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_archive_days int := zg_config_num('cold_archive_days', 90)::int;
  v_released uuid[];
  v_pruned uuid[];
  v_archived uuid[];
BEGIN
  WITH due AS (
    SELECT n.id,
           (coalesce(n.last_touched_at, '-infinity') > n.status_changed_at
            OR EXISTS (SELECT 1 FROM memory_edges e
                       WHERE (e.source_note_id = n.id OR e.target_note_id = n.id)
                         AND greatest(e.created_at, coalesce(e.last_touched_at, e.created_at)) > n.status_changed_at)) AS referenced
    FROM atomic_notes n
    WHERE n.tenant_id = zg_current_tenant() AND n.status = 'quarantined' AND n.effective_tier = 2
      AND n.quarantine_expires_at <= clock_timestamp()
      AND NOT zg_note_has_open_escalation(n.id)
    ORDER BY n.quarantine_expires_at
    LIMIT greatest(p_limit, 0))
  SELECT array_agg(id) FILTER (WHERE referenced), array_agg(id) FILTER (WHERE NOT referenced)
  INTO v_released, v_pruned FROM due;

  SELECT array_agg(id) INTO v_archived FROM (
    SELECT n.id FROM atomic_notes n
    WHERE n.tenant_id = zg_current_tenant() AND n.status = 'pruned' AND n.effective_tier = 2
      AND n.status_changed_at < clock_timestamp() - make_interval(days => v_archive_days)
    ORDER BY n.status_changed_at
    LIMIT greatest(p_limit, 0)) q;

  IF NOT p_dry_run THEN
    IF v_released IS NOT NULL THEN
      UPDATE atomic_notes SET status = 'active' WHERE id = ANY (v_released);
    END IF;
    IF v_pruned IS NOT NULL THEN
      UPDATE atomic_notes SET status = 'pruned' WHERE id = ANY (v_pruned);
    END IF;
    IF v_archived IS NOT NULL THEN
      INSERT INTO memory_edges_history (edge_id, tenant_id, source_note_id, target_note_id, relation_type,
        hebbian_weight, touch_count, cited_count, created_by, created_at, removed_reason)
      SELECT e.id, e.tenant_id, e.source_note_id, e.target_note_id, e.relation_type,
             e.hebbian_weight, e.touch_count, e.cited_count, e.created_by, e.created_at, 'note_archived'
      FROM memory_edges e
      WHERE e.tenant_id = zg_current_tenant()
        AND (e.source_note_id = ANY (v_archived) OR e.target_note_id = ANY (v_archived));

      INSERT INTO atomic_notes_archive (id, tenant_id, content, summary, source_uri, status, ring,
        effective_tier, novelty_delta, confidence, routing_prompt, embedding, metadata, human_verified,
        verified_by, verified_at, quarantine_expires_at, touch_count, last_touched_at,
        last_consolidated_at, created_at, cited_count, last_cited_at, ring_changed_at)
      SELECT id, tenant_id, content, summary, source_uri, status, ring, effective_tier, novelty_delta,
             confidence, routing_prompt, embedding,
             metadata || jsonb_build_object('pruned_at', status_changed_at), human_verified,
             verified_by, verified_at, quarantine_expires_at, touch_count, last_touched_at,
             last_consolidated_at, created_at, cited_count, last_cited_at, ring_changed_at
      FROM atomic_notes WHERE id = ANY (v_archived);

      DELETE FROM atomic_notes WHERE id = ANY (v_archived);
    END IF;
    IF v_released IS NOT NULL OR v_pruned IS NOT NULL OR v_archived IS NOT NULL THEN
      INSERT INTO system_event_log (event_type, payload)
      VALUES ('sleep_lifecycle', jsonb_build_object('released', to_jsonb(v_released),
              'pruned', to_jsonb(v_pruned), 'archived', to_jsonb(v_archived)));
    END IF;
  END IF;
  RETURN jsonb_build_object('quarantine_released', coalesce(cardinality(v_released), 0),
                            'pruned', coalesce(cardinality(v_pruned), 0),
                            'archived', coalesce(cardinality(v_archived), 0));
END;
$$;

CREATE OR REPLACE FUNCTION zg_sleep_apply_verdicts(p_run uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  pol record;
  vd sleep_verdicts;
  rn sleep_runs;
  c sleep_candidates;
  na atomic_notes;
  nb atomic_notes;
  keep atomic_notes;
  lose atomic_notes;
  v_min numeric;
  v_changes int := 0;
  v_conf numeric;
  v_action text;
  v_audit bigint;
  v_lose_new atomic_notes;
  s jsonb := '{"applied":0,"no_change":0,"shadow":0,"dry_run":0,"skipped":0,"review":0,"deferred":0,"floor_paused":0,"failed":0}'::jsonb;
BEGIN
  SELECT * INTO pol FROM zg_sleep_effective_policy();
  -- Fresh floor status (no escalations here: runs raise them).
  PERFORM zg_ground_truth_evaluate(p_run, false);
  FOR vd IN
    SELECT * FROM sleep_verdicts
    WHERE tenant_id = zg_current_tenant() AND status IN ('pending', 'approved')
      AND (p_run IS NULL OR run_id = p_run)
    ORDER BY id
    FOR UPDATE SKIP LOCKED
  LOOP
    SELECT * INTO rn FROM sleep_runs WHERE id = vd.run_id;
    SELECT * INTO c FROM sleep_candidates WHERE id = vd.candidate_id;
    v_min := coalesce((rn.params ->> 'confidence_threshold')::numeric,
                      zg_config_num('sleep_min_verdict_confidence', 0.85));
    v_conf := (vd.verdict ->> 'confidence')::numeric;

    IF rn.dry_run THEN
      UPDATE sleep_verdicts SET status = 'dry_run', decided_at = clock_timestamp() WHERE id = vd.id;
      s := jsonb_set(s, '{dry_run}', to_jsonb((s ->> 'dry_run')::int + 1));
      CONTINUE;
    END IF;
    IF vd.status = 'pending' AND pol.stage = 'shadow' THEN
      UPDATE sleep_verdicts SET status = 'shadow', decided_at = clock_timestamp() WHERE id = vd.id;
      s := jsonb_set(s, '{shadow}', to_jsonb((s ->> 'shadow')::int + 1));
      CONTINUE;
    END IF;
    IF vd.status = 'pending' AND v_conf < v_min THEN
      UPDATE sleep_verdicts SET status = 'skipped', decided_at = clock_timestamp(),
        outcome = jsonb_build_object('reason', 'below_confidence', 'min', v_min) WHERE id = vd.id;
      s := jsonb_set(s, '{skipped}', to_jsonb((s ->> 'skipped')::int + 1));
      CONTINUE;
    END IF;

    BEGIN
      SELECT * INTO na FROM atomic_notes WHERE id = c.note_a FOR NO KEY UPDATE;
      SELECT * INTO nb FROM atomic_notes WHERE id = c.note_b FOR NO KEY UPDATE;

      IF na.id IS NULL OR nb.id IS NULL OR na.status <> 'active' OR nb.status <> 'active' THEN
        UPDATE sleep_verdicts SET status = 'skipped', decided_at = clock_timestamp(),
          outcome = jsonb_build_object('reason', 'stale', 'status_a', na.status, 'status_b', nb.status)
        WHERE id = vd.id;
        s := jsonb_set(s, '{skipped}', to_jsonb((s ->> 'skipped')::int + 1));
        CONTINUE;
      END IF;

      -- What would change.
      v_action := NULL;
      IF vd.job = 'dedupe' THEN
        IF (vd.verdict ->> 'is_duplicate')::boolean THEN
          v_action := 'duplicate';
          IF (vd.verdict ->> 'canonical_id')::uuid = na.id THEN keep := na; lose := nb; ELSE keep := nb; lose := na; END IF;
        END IF;
      ELSIF vd.verdict ->> 'relation' = 'contradiction' AND vd.verdict ->> 'resolution' <> 'none' THEN
        v_action := vd.verdict ->> 'resolution';
        IF (vd.verdict ->> 'prevailing_id')::uuid = na.id THEN keep := na; lose := nb; ELSE keep := nb; lose := na; END IF;
      END IF;

      IF v_action IS NULL THEN
        UPDATE sleep_verdicts SET status = 'no_change', decided_at = clock_timestamp() WHERE id = vd.id;
        IF c.queue_id IS NOT NULL THEN UPDATE reconsolidation_queue SET processed = true WHERE id = c.queue_id; END IF;
        s := jsonb_set(s, '{no_change}', to_jsonb((s ->> 'no_change')::int + 1));
        CONTINUE;
      END IF;

      IF least(na.effective_tier, nb.effective_tier) <= 1 THEN
        IF vd.status = 'pending' THEN
          PERFORM zg_sleep_escalate(vd, lose.id,
            format('Tier %s note involved: sleep cycle never changes it automatically', least(na.effective_tier, nb.effective_tier)));
          s := jsonb_set(s, '{review}', to_jsonb((s ->> 'review')::int + 1));
        END IF;
        -- An approved Tier 0/1 change waits for an admin (zg CLI, M6).
        CONTINUE;
      END IF;
      IF vd.status = 'pending' AND lose.human_verified AND NOT keep.human_verified THEN
        PERFORM zg_sleep_escalate(vd, lose.id,
          'teacher would demote a human-verified note in favour of an unverified one');
        s := jsonb_set(s, '{review}', to_jsonb((s ->> 'review')::int + 1));
        CONTINUE;
      END IF;

      -- Ground-truth floor (axiom:human_ground_truth_floor, ADR-0001 D22):
      -- dedupe is hygiene and runs; a teacher's contradiction verdict
      -- decides which fact wins, so in a breached cluster it waits for a
      -- human. A verdict a human approved is that review, so it proceeds.
      IF vd.job = 'contradictions' AND vd.status = 'pending'
         AND (zg_ground_truth_note_paused(na.id) OR zg_ground_truth_note_paused(nb.id)) THEN
        s := jsonb_set(s, '{floor_paused}', to_jsonb((s ->> 'floor_paused')::int + 1));
        CONTINUE;
      END IF;

      IF v_action <> 'lower_confidence' AND v_changes >= pol.max_supersedes_per_run THEN
        s := jsonb_set(s, '{deferred}', to_jsonb((s ->> 'deferred')::int + 1));
        CONTINUE;
      END IF;

      -- Apply. Edges first, then the status change, then the audit row.
      IF v_action = 'duplicate' THEN
        INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
        SELECT lose.id, keep.id, 'duplicate_of', 1.0, 'sleep:' || vd.teacher_model
        WHERE NOT EXISTS (SELECT 1 FROM memory_edges WHERE source_note_id = lose.id
                          AND target_note_id = keep.id AND relation_type = 'duplicate_of');
        -- Unique Tier 2 tags move onto the canonical note (both notes are Tier 2).
        INSERT INTO note_tags (note_id, tag_id, confidence, validated_by)
        SELECT keep.id, nt.tag_id, nt.confidence, 'sleep:dedupe'
        FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
        WHERE nt.note_id = lose.id AND t.criticality_tier = 2
          AND NOT EXISTS (SELECT 1 FROM note_tags x WHERE x.note_id = keep.id AND x.tag_id = nt.tag_id);
        UPDATE atomic_notes SET status = 'superseded' WHERE id = lose.id RETURNING * INTO v_lose_new;
      ELSIF v_action = 'supersede' THEN
        INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
        SELECT lose.id, keep.id, 'superseded_by', 1.0, 'sleep:' || vd.teacher_model
        WHERE NOT EXISTS (SELECT 1 FROM memory_edges WHERE source_note_id = lose.id
                          AND target_note_id = keep.id AND relation_type = 'superseded_by');
        UPDATE atomic_notes SET status = 'superseded' WHERE id = lose.id RETURNING * INTO v_lose_new;
      ELSE
        INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, created_by)
        SELECT lose.id, keep.id, 'contradicts', 'sleep:' || vd.teacher_model
        WHERE NOT EXISTS (SELECT 1 FROM memory_edges WHERE source_note_id = lose.id
                          AND target_note_id = keep.id AND relation_type = 'contradicts');
        IF v_action = 'quarantine' THEN
          UPDATE atomic_notes SET status = 'quarantined' WHERE id = lose.id RETURNING * INTO v_lose_new;
        ELSE
          UPDATE atomic_notes SET confidence = round(lose.confidence * 0.5, 2)
          WHERE id = lose.id RETURNING * INTO v_lose_new;
        END IF;
      END IF;

      INSERT INTO governance_audit_log (action, target_table, target_id, previous_state, new_state, reason)
      VALUES ('sleep:' || vd.job || ':' || v_action, 'atomic_notes', lose.id,
              zg_note_audit_state(lose), zg_note_audit_state(v_lose_new),
              left(format('%s verdict %s by %s (%s, confidence %s, run %s): prevailing note %s. %s',
                          vd.job, vd.id, vd.teacher_model, vd.teacher_mode, v_conf, vd.run_id, keep.id,
                          coalesce(vd.verdict ->> 'reasoning', '')), 4000))
      RETURNING id INTO v_audit;

      UPDATE sleep_verdicts
      SET status = 'applied', audit_id = v_audit, decided_at = clock_timestamp(),
          outcome = jsonb_build_object('action', v_action, 'kept', keep.id, 'changed', lose.id)
      WHERE id = vd.id;
      IF c.queue_id IS NOT NULL THEN UPDATE reconsolidation_queue SET processed = true WHERE id = c.queue_id; END IF;
      IF v_action <> 'lower_confidence' THEN v_changes := v_changes + 1; END IF;
      s := jsonb_set(s, '{applied}', to_jsonb((s ->> 'applied')::int + 1));
    EXCEPTION WHEN OTHERS THEN
      s := jsonb_set(s, '{failed}', to_jsonb((s ->> 'failed')::int + 1));
      INSERT INTO system_event_log (event_type, severity, payload)
      VALUES ('sleep_apply_error', 'error',
              jsonb_build_object('verdict_id', vd.id, 'error', SQLERRM, 'sqlstate', SQLSTATE));
    END;
  END LOOP;
  IF p_run IS NOT NULL THEN
    UPDATE sleep_runs SET stats = stats || jsonb_build_object('verdicts', s) WHERE id = p_run;
  END IF;
  RETURN s;
END;
$$;
