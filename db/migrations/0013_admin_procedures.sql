-- M6: doc 05 §6 governance procedures as admin functions, called by the zg
-- CLI (packages/cli). Every function:
--   * refuses unless zg_is_admin() (a zg_admin member that is not zg_api or
--     zg_worker, or a superuser, with zettel.governance_override set);
--   * runs as the caller (SECURITY INVOKER), so RLS and the guard triggers
--     apply exactly as they do to hand-written SQL;
--   * writes its own procedure audit row on the hash chain, on top of the
--     governance_override rows the guard triggers add.
--
--   zg_admin_upsert_axiom      Procedure B: add or amend a Tier 0 axiom
--   zg_admin_promote_anchor    Procedure A: Tier 2 fact -> Tier 1 anchor
--   zg_admin_apply_verdict     applies an approved sleep verdict that
--                              touches a Tier 0/1 note (the M5 applier never
--                              does; ADR-0002, ADR-0001 D18)
--   zg_admin_requeue_ingest    re-queues parked ingest jobs

-- ---------------------------------------------------------------------------
-- Procedure B: Tier 0 axioms live in the system tenant (the shared
-- constitution). Only deterministic check types are allowed; a pure
-- semantic check is prohibited in Tier 0 (doc 05 §6 pre-flight).
-- ---------------------------------------------------------------------------
CREATE FUNCTION zg_admin_upsert_axiom(p_name text, p_rule jsonb, p_reason text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  old tags;
  t tags;
  v_action text;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'Tier 0 axioms change only in a human admin session');
  END IF;
  IF zg_current_tenant() IS DISTINCT FROM zg_system_tenant() THEN
    PERFORM zg_deny('ERR-TENANT', 'Tier 0 axioms live in the system tenant; set app.current_tenant_id to it');
  END IF;
  IF p_name IS NULL OR p_name !~ '^axiom:[a-z0-9_]{3,60}$' THEN
    PERFORM zg_deny('ERR-AXIOM', 'axiom names look like axiom:snake_case (3 to 60 characters)');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-AXIOM', 'a reason is required');
  END IF;
  IF p_rule ->> 'check_type' NOT IN ('regex_deny', 'sql_invariant', 'structural_check') THEN
    PERFORM zg_deny('ERR-AXIOM', 'Tier 0 rules must be deterministic: regex_deny, sql_invariant or structural_check');
  END IF;
  IF p_rule ->> 'severity' IS DISTINCT FROM 'veto' THEN
    PERFORM zg_deny('ERR-AXIOM', 'Tier 0 rules are vetoes (severity veto)');
  END IF;
  IF coalesce(btrim(p_rule ->> 'fallback_instruction'), '') = '' THEN
    PERFORM zg_deny('ERR-AXIOM', 'a Tier 0 rule needs a fallback_instruction');
  END IF;

  SELECT * INTO old FROM tags WHERE tenant_id = zg_system_tenant() AND name = p_name FOR UPDATE;
  IF FOUND AND old.criticality_tier <> 0 THEN
    PERFORM zg_deny('ERR-AXIOM', format('%s exists at Tier %s; Procedure B only manages Tier 0', p_name, old.criticality_tier));
  END IF;
  IF FOUND AND old.rule_expression = p_rule THEN
    RETURN jsonb_build_object('tag_id', old.id, 'name', p_name, 'changed', false);
  END IF;

  v_action := CASE WHEN old.id IS NULL THEN 'insert_tier_0_axiom' ELSE 'amend_tier_0_axiom' END;
  -- Audit first (doc 05 Procedure B step 4), as the M4 amendment did.
  INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                    previous_state, new_state, reason)
  VALUES (zg_system_tenant(), zg_current_actor(), v_action, 'tags', coalesce(old.id, zg_system_tenant()),
          CASE WHEN old.id IS NOT NULL THEN jsonb_build_object('rule_expression', old.rule_expression) END,
          jsonb_build_object('name', p_name, 'criticality_tier', 0, 'rule_expression', p_rule),
          left(p_reason, 2000));

  IF old.id IS NULL THEN
    INSERT INTO tags (tenant_id, name, criticality_tier, rule_expression)
    VALUES (zg_system_tenant(), p_name, 0, p_rule) RETURNING * INTO t;
  ELSE
    UPDATE tags SET rule_expression = p_rule WHERE id = old.id RETURNING * INTO t;
  END IF;
  RETURN jsonb_build_object('tag_id', t.id, 'name', p_name, 'changed', true, 'action', v_action);
END;
$$;

-- ---------------------------------------------------------------------------
-- Procedure A: promote a corroborated, stable Tier 2 note of the session
-- tenant to a Tier 1 anchor. Criteria (doc 05 §6): at least 3 inbound
-- extends/exemplifies edges, 30 days old, no contradiction edge touching
-- it. p_force records an override of the criteria in the audit row; it
-- never skips the admin check.
-- ---------------------------------------------------------------------------
CREATE FUNCTION zg_admin_promote_anchor(p_note uuid, p_tag_name text, p_rule jsonb, p_reason text,
                                        p_force boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  n atomic_notes;
  t tags;
  v_corr int;
  v_contra int;
  v_age interval;
  v_unmet text[] := ARRAY[]::text[];
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'promotion to Tier 1 needs a human admin session');
  END IF;
  IF p_tag_name IS NULL OR p_tag_name !~ '^anchor:[a-z0-9_]{3,60}$' THEN
    PERFORM zg_deny('ERR-PROMOTE', 'anchor names look like anchor:snake_case (3 to 60 characters)');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-PROMOTE', 'a reason is required');
  END IF;
  IF p_rule IS NOT NULL AND p_rule ->> 'check_type' = 'sql_invariant' THEN
    PERFORM zg_deny('ERR-PROMOTE', 'sql_invariant rules belong in a migration, not a promotion');
  END IF;

  SELECT * INTO n FROM atomic_notes
  WHERE id = p_note AND tenant_id = zg_current_tenant() FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: note % not found in this tenant', p_note USING ERRCODE = 'ZG404';
  END IF;
  IF n.status <> 'active' THEN
    PERFORM zg_deny('ERR-PROMOTE', format('note %s is %s, not active', p_note, n.status));
  END IF;
  IF n.effective_tier <= 1 THEN
    PERFORM zg_deny('ERR-PROMOTE', format('note %s is already Tier %s', p_note, n.effective_tier));
  END IF;

  SELECT count(*) INTO v_corr FROM memory_edges
  WHERE target_note_id = p_note AND relation_type IN ('extends', 'exemplifies');
  SELECT count(*) INTO v_contra FROM memory_edges
  WHERE relation_type = 'contradicts' AND (source_note_id = p_note OR target_note_id = p_note);
  v_age := clock_timestamp() - n.created_at;
  IF v_corr < 3 THEN v_unmet := v_unmet || format('corroborations %s < 3', v_corr); END IF;
  IF v_age < interval '30 days' THEN v_unmet := v_unmet || format('age %s < 30 days', date_trunc('second', v_age)); END IF;
  IF v_contra > 0 THEN v_unmet := v_unmet || format('%s contradiction edge(s)', v_contra); END IF;
  IF cardinality(v_unmet) > 0 AND NOT p_force THEN
    PERFORM zg_deny('ERR-PROMOTE', 'promotion criteria not met: ' || array_to_string(v_unmet, ', '));
  END IF;

  SELECT * INTO t FROM tags WHERE tenant_id = zg_current_tenant() AND name = p_tag_name FOR UPDATE;
  IF FOUND AND t.criticality_tier <> 1 THEN
    PERFORM zg_deny('ERR-PROMOTE', format('%s exists at Tier %s', p_tag_name, t.criticality_tier));
  END IF;
  IF NOT FOUND THEN
    INSERT INTO tags (name, criticality_tier, rule_expression)
    VALUES (p_tag_name, 1, p_rule) RETURNING * INTO t;
  END IF;

  INSERT INTO note_tags (note_id, tag_id, confidence, validated_by)
  VALUES (p_note, t.id, 1.0, 'human')
  ON CONFLICT (note_id, tag_id) DO NOTHING;
  UPDATE atomic_notes
  SET human_verified = true, verified_by = zg_current_actor(), verified_at = clock_timestamp()
  WHERE id = p_note AND NOT human_verified;

  INSERT INTO governance_audit_log (actor, action, target_table, target_id, previous_state, new_state, reason)
  VALUES (zg_current_actor(), 'promote_tier_1_anchor', 'atomic_notes', p_note,
          jsonb_build_object('tier', n.effective_tier, 'human_verified', n.human_verified),
          jsonb_build_object('tier', 1, 'tag_name', p_tag_name, 'tag_id', t.id,
                             'corroborations', v_corr, 'age_days', extract(day FROM v_age),
                             'contradictions', v_contra,
                             'criteria_overridden', CASE WHEN cardinality(v_unmet) > 0 THEN to_jsonb(v_unmet) END),
          left(p_reason, 2000));
  RETURN jsonb_build_object('note_id', p_note, 'tag_id', t.id, 'tag_name', p_tag_name,
                            'criteria_overridden', to_jsonb(v_unmet));
END;
$$;

-- ---------------------------------------------------------------------------
-- Applies one approved sleep verdict whose change touches a Tier 0/1 note.
-- The automatic applier leaves these alone even after approval ("never
-- automatic"); a human applies each one here. Same effects as the applier
-- (edges, status change, audit with before/after state).
-- ---------------------------------------------------------------------------
CREATE FUNCTION zg_admin_apply_verdict(p_verdict bigint, p_reason text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  vd sleep_verdicts;
  c sleep_candidates;
  na atomic_notes;
  nb atomic_notes;
  keep atomic_notes;
  lose atomic_notes;
  v_new atomic_notes;
  v_action text;
  v_audit bigint;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'approved Tier 0/1 verdicts are applied only in a human admin session');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-VERDICT', 'a reason is required');
  END IF;
  SELECT * INTO vd FROM sleep_verdicts
  WHERE id = p_verdict AND tenant_id = zg_current_tenant() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: verdict % not found in this tenant', p_verdict USING ERRCODE = 'ZG404';
  END IF;
  IF vd.status <> 'approved' THEN
    PERFORM zg_deny('ERR-VERDICT', format('verdict %s is %s; only approved verdicts are applied here (resolve its escalation first)', p_verdict, vd.status));
  END IF;

  SELECT * INTO c FROM sleep_candidates WHERE id = vd.candidate_id;
  SELECT * INTO na FROM atomic_notes WHERE id = c.note_a FOR NO KEY UPDATE;
  SELECT * INTO nb FROM atomic_notes WHERE id = c.note_b FOR NO KEY UPDATE;
  IF na.id IS NULL OR nb.id IS NULL OR na.status <> 'active' OR nb.status <> 'active' THEN
    UPDATE sleep_verdicts SET status = 'skipped', decided_at = clock_timestamp(),
      outcome = coalesce(outcome, '{}'::jsonb) || jsonb_build_object('reason', 'stale', 'status_a', na.status, 'status_b', nb.status)
    WHERE id = vd.id;
    RETURN jsonb_build_object('verdict_id', vd.id, 'status', 'skipped', 'reason', 'stale');
  END IF;

  IF vd.job = 'dedupe' AND (vd.verdict ->> 'is_duplicate')::boolean THEN
    v_action := 'duplicate';
    IF (vd.verdict ->> 'canonical_id')::uuid = na.id THEN keep := na; lose := nb; ELSE keep := nb; lose := na; END IF;
  ELSIF vd.job = 'contradictions' AND vd.verdict ->> 'relation' = 'contradiction'
        AND vd.verdict ->> 'resolution' <> 'none' THEN
    v_action := vd.verdict ->> 'resolution';
    IF (vd.verdict ->> 'prevailing_id')::uuid = na.id THEN keep := na; lose := nb; ELSE keep := nb; lose := na; END IF;
  ELSE
    UPDATE sleep_verdicts SET status = 'no_change', decided_at = clock_timestamp() WHERE id = vd.id;
    RETURN jsonb_build_object('verdict_id', vd.id, 'status', 'no_change');
  END IF;
  IF lose.effective_tier = 0 AND v_action IN ('duplicate', 'supersede', 'quarantine') THEN
    -- Tier 0 notes keep their status (ERR-T0-IMMUTABLE); retiring one is a
    -- Procedure B amendment, not a sleep verdict.
    PERFORM zg_deny('ERR-VERDICT', 'the losing note is Tier 0: amend the axiom under Procedure B instead');
  END IF;

  IF v_action IN ('duplicate', 'supersede') THEN
    INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
    SELECT lose.id, keep.id, CASE v_action WHEN 'duplicate' THEN 'duplicate_of' ELSE 'superseded_by' END,
           1.0, 'admin:' || zg_current_actor()
    WHERE NOT EXISTS (SELECT 1 FROM memory_edges WHERE source_note_id = lose.id AND target_note_id = keep.id
                      AND relation_type = CASE v_action WHEN 'duplicate' THEN 'duplicate_of' ELSE 'superseded_by' END);
    UPDATE atomic_notes SET status = 'superseded' WHERE id = lose.id RETURNING * INTO v_new;
  ELSE
    INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, created_by)
    SELECT lose.id, keep.id, 'contradicts', 'admin:' || zg_current_actor()
    WHERE NOT EXISTS (SELECT 1 FROM memory_edges WHERE source_note_id = lose.id
                      AND target_note_id = keep.id AND relation_type = 'contradicts');
    IF v_action = 'quarantine' THEN
      UPDATE atomic_notes SET status = 'quarantined' WHERE id = lose.id RETURNING * INTO v_new;
    ELSE
      UPDATE atomic_notes SET confidence = round(lose.confidence * 0.5, 2) WHERE id = lose.id RETURNING * INTO v_new;
    END IF;
  END IF;

  INSERT INTO governance_audit_log (actor, action, target_table, target_id, previous_state, new_state, reason)
  VALUES (zg_current_actor(), 'admin:sleep:' || vd.job || ':' || v_action, 'atomic_notes', lose.id,
          zg_note_audit_state(lose), zg_note_audit_state(v_new),
          left(format('approved %s verdict %s by %s applied by a human admin: prevailing note %s. %s',
                      vd.job, vd.id, vd.teacher_model, keep.id, p_reason), 4000))
  RETURNING id INTO v_audit;
  UPDATE sleep_verdicts
  SET status = 'applied', audit_id = v_audit, decided_at = clock_timestamp(),
      outcome = coalesce(outcome, '{}'::jsonb)
                || jsonb_build_object('action', v_action, 'kept', keep.id, 'changed', lose.id, 'applied_by', zg_current_actor())
  WHERE id = vd.id;
  IF c.queue_id IS NOT NULL THEN UPDATE reconsolidation_queue SET processed = true WHERE id = c.queue_id; END IF;
  RETURN jsonb_build_object('verdict_id', vd.id, 'status', 'applied', 'action', v_action,
                            'kept', keep.id, 'changed', lose.id, 'audit_id', v_audit);
END;
$$;

-- ---------------------------------------------------------------------------
-- Parked ingest jobs (attempts exhausted, next_attempt_at = infinity) go
-- back to the queue for the session tenant, with attempts reset.
-- ---------------------------------------------------------------------------
CREATE FUNCTION zg_admin_requeue_ingest(p_note uuid DEFAULT NULL) RETURNS int
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  n int;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'requeueing parked ingest jobs needs a human admin session');
  END IF;
  UPDATE ingest_jobs
  SET attempts = 0, next_attempt_at = clock_timestamp()
  WHERE tenant_id = zg_current_tenant() AND completed_at IS NULL
    AND next_attempt_at = 'infinity'::timestamptz
    AND (p_note IS NULL OR note_id = p_note);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    INSERT INTO system_event_log (event_type, severity, payload)
    VALUES ('ingest_requeued', 'info', jsonb_build_object('jobs', n, 'note_id', p_note, 'actor', zg_current_actor()));
  END IF;
  RETURN n;
END;
$$;

REVOKE EXECUTE ON FUNCTION zg_admin_upsert_axiom(text, jsonb, text),
  zg_admin_promote_anchor(uuid, text, jsonb, text, boolean),
  zg_admin_apply_verdict(bigint, text),
  zg_admin_requeue_ingest(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_admin_upsert_axiom(text, jsonb, text),
  zg_admin_promote_anchor(uuid, text, jsonb, text, boolean),
  zg_admin_apply_verdict(bigint, text),
  zg_admin_requeue_ingest(uuid) TO zg_admin;
