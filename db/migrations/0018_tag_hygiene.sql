-- M7: tag hygiene and drift correction (doc 03 Job 3, ADR-0001 D23).
--
-- Doc 03 Job 3, as built here:
--   * Synonym detection: cosine similarity of tag-name embeddings
--     >= tag_synonym_similarity (0.88). Tag embeddings are written by the
--     Node worker before the run (the database cannot embed), one per tag
--     name and model; only tags embedded by the same model are compared.
--   * Canonical mapping: within a group the most-used tag (active notes)
--     is canonical and the others get canonical_tag_id. Groups are stars
--     around the canonical tag, not chains: a tag joins a group only if it
--     is itself similar enough to that group's canonical tag, so a~b~c
--     cannot alias a to c. note_tags rows are left as they are; everything
--     that groups by tag reads coalesce(canonical_tag_id, id) (the floor
--     clusters already do). Undo: zg_admin_unalias_tag, which also blocks
--     the tag from being aliased again.
--   * Hub tags: a Tier 2 tag on more than tag_hub_pct (15%) of the tenant's
--     active notes, once the tenant has tag_hub_min_active (50), is flagged
--     (hub_flagged_at) for a hierarchical split. The split itself is a
--     teacher job not built yet (BACKLOG); the flag clears when the tag
--     drops back under the threshold.
-- Only Tier 2 tags without a rule_expression take part: Tier 0/1 tags and
-- rule tags are governance, never aliased or flagged by automation.
-- Hygiene is pruning-side work, so it runs under the ground-truth floor
-- (D22).

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('tag_synonym_similarity', 0.88,
   'Cosine similarity of tag-name embeddings at or above which two Tier 2 tags are synonyms (doc 03 Job 3).'),
  ('tag_hub_pct', 0.15,
   'Share of active notes above which a Tier 2 tag is flagged as a hub for hierarchical splitting (doc 03 Job 3).'),
  ('tag_hub_min_active', 50,
   'Active notes a tenant needs before hub tags are flagged (ADR-0001 D23).');

ALTER TABLE tags
  ADD COLUMN embedding VECTOR(1024),
  ADD COLUMN embedding_model TEXT,
  ADD COLUMN aliased_at TIMESTAMPTZ,
  ADD COLUMN alias_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN hub_flagged_at TIMESTAMPTZ,
  ADD CONSTRAINT chk_tags_no_self_alias CHECK (canonical_tag_id IS DISTINCT FROM id);

ALTER TABLE sleep_runs DROP CONSTRAINT sleep_runs_jobs_check;
ALTER TABLE sleep_runs ADD CONSTRAINT sleep_runs_jobs_check CHECK (
  jobs <@ ARRAY['dedupe', 'prune', 'decay', 'contradictions', 'tag_hygiene', 'rings']::text[]
  AND cardinality(jobs) > 0);

-- Tier 2 rule-free tags of the session tenant whose name still needs an
-- embedding from p_model. The worker embeds them and calls zg_tag_set_embedding.
CREATE FUNCTION zg_tags_to_embed(p_model text, p_limit int DEFAULT 500)
RETURNS TABLE (id uuid, name text)
LANGUAGE sql STABLE
AS $$
  SELECT t.id, t.name FROM tags t
  WHERE t.tenant_id = zg_current_tenant() AND t.criticality_tier = 2 AND t.rule_expression IS NULL
    AND (t.embedding IS NULL OR t.embedding_model IS DISTINCT FROM p_model)
  ORDER BY t.created_at, t.id
  LIMIT greatest(coalesce(p_limit, 500), 0)
$$;

CREATE FUNCTION zg_tag_set_embedding(p_tag uuid, p_model text, p_embedding vector) RETURNS void
LANGUAGE sql
AS $$
  UPDATE tags SET embedding = p_embedding, embedding_model = p_model
  WHERE id = p_tag AND tenant_id = zg_current_tenant() AND criticality_tier = 2 AND rule_expression IS NULL
$$;

CREATE FUNCTION zg_sleep_tag_hygiene(p_run uuid, p_dry_run boolean, p_limit int) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant uuid := zg_current_tenant();
  v_sim numeric := zg_config_num('tag_synonym_similarity', 0.88);
  v_hub numeric := zg_config_num('tag_hub_pct', 0.15);
  v_hub_min int := zg_config_num('tag_hub_min_active', 50)::int;
  v_active int;
  v_uses jsonb;
  canon record;
  v_pairs jsonb := '[]'::jsonb;
  v_taken uuid[] := '{}';
  v_members uuid[];
  v_flag uuid[];
  v_clear uuid[];
  v_unembedded int;
BEGIN
  IF v_tenant IS NULL THEN
    PERFORM zg_deny('ERR-TENANT', 'tag hygiene runs per tenant');
  END IF;
  p_limit := greatest(coalesce(p_limit, 500), 0);

  -- Use of every eligible tag on active notes.
  SELECT coalesce(jsonb_object_agg(t.id, (SELECT count(*) FROM note_tags nt JOIN atomic_notes n ON n.id = nt.note_id
                                          WHERE nt.tag_id = t.id AND n.status = 'active')), '{}'::jsonb),
         count(*) FILTER (WHERE t.embedding IS NULL)
  INTO v_uses, v_unembedded
  FROM tags t
  WHERE t.tenant_id = v_tenant AND t.criticality_tier = 2 AND t.rule_expression IS NULL;

  -- 1. Synonyms: star groups around the most-used unaliased tag.
  FOR canon IN
    SELECT t.id, t.name, t.embedding, t.embedding_model AS model, (v_uses ->> t.id::text)::int AS uses
    FROM tags t
    WHERE t.tenant_id = v_tenant AND t.criticality_tier = 2 AND t.rule_expression IS NULL
      AND t.canonical_tag_id IS NULL AND t.embedding IS NOT NULL
    ORDER BY 5 DESC, t.name, t.id
  LOOP
    CONTINUE WHEN canon.id = ANY (v_taken);
    SELECT coalesce(array_agg(u.id ORDER BY u.id), '{}'),
           v_pairs || coalesce(jsonb_agg(jsonb_build_object(
             'alias', u.name, 'canonical', canon.name,
             'similarity', round((1 - (u.embedding <=> canon.embedding))::numeric, 4))), '[]'::jsonb)
    INTO v_members, v_pairs
    FROM tags u
    WHERE u.tenant_id = v_tenant AND u.criticality_tier = 2 AND u.rule_expression IS NULL
      AND u.id <> canon.id AND u.canonical_tag_id IS NULL AND NOT u.alias_blocked
      AND u.embedding IS NOT NULL AND u.embedding_model = canon.model AND NOT (u.id = ANY (v_taken))
      AND (v_uses ->> u.id::text)::int <= canon.uses
      -- A tag already canonical for others keeps its group.
      AND NOT EXISTS (SELECT 1 FROM tags x WHERE x.canonical_tag_id = u.id)
      AND 1 - (u.embedding <=> canon.embedding) >= v_sim;
    v_taken := v_taken || canon.id || v_members;
    IF cardinality(v_members) > 0 AND NOT p_dry_run THEN
      UPDATE tags SET canonical_tag_id = canon.id, aliased_at = clock_timestamp()
      WHERE id = ANY (v_members);
    END IF;
    EXIT WHEN jsonb_array_length(v_pairs) >= p_limit;
  END LOOP;

  -- 2. Hub tags, counted through their canonical tag.
  SELECT count(*)::int INTO v_active FROM atomic_notes WHERE tenant_id = v_tenant AND status = 'active';
  WITH canon_use AS (
    SELECT coalesce(t.canonical_tag_id, t.id) AS id, count(DISTINCT nt.note_id) AS uses
    FROM tags t
    JOIN note_tags nt ON nt.tag_id = t.id
    JOIN atomic_notes n ON n.id = nt.note_id AND n.status = 'active'
    WHERE t.tenant_id = v_tenant AND t.criticality_tier = 2 AND t.rule_expression IS NULL
    GROUP BY 1),
  hub AS (
    SELECT t.id, t.hub_flagged_at,
           v_active >= v_hub_min AND coalesce(c.uses, 0)::numeric > v_hub * v_active AS is_hub
    FROM tags t LEFT JOIN canon_use c ON c.id = t.id
    WHERE t.tenant_id = v_tenant AND t.criticality_tier = 2 AND t.rule_expression IS NULL
      AND t.canonical_tag_id IS NULL)
  SELECT coalesce(array_agg(id) FILTER (WHERE is_hub AND hub_flagged_at IS NULL), '{}'),
         coalesce(array_agg(id) FILTER (WHERE NOT is_hub AND hub_flagged_at IS NOT NULL), '{}')
  INTO v_flag, v_clear FROM hub;

  IF NOT p_dry_run THEN
    UPDATE tags SET hub_flagged_at = clock_timestamp() WHERE id = ANY (v_flag);
    UPDATE tags SET hub_flagged_at = NULL WHERE id = ANY (v_clear);
    IF jsonb_array_length(v_pairs) > 0 THEN
      INSERT INTO system_event_log (event_type, payload)
      VALUES ('tag_synonym_alias', jsonb_build_object('run_id', p_run, 'pairs', v_pairs));
    END IF;
    IF cardinality(v_flag) > 0 THEN
      INSERT INTO system_event_log (event_type, severity, payload)
      VALUES ('tag_hub_flagged', 'warn', jsonb_build_object('run_id', p_run,
              'tags', (SELECT jsonb_agg(name ORDER BY name) FROM tags WHERE id = ANY (v_flag)),
              'active_notes', v_active, 'threshold', v_hub));
    END IF;
  END IF;

  RETURN jsonb_build_object('tag_hygiene', jsonb_build_object(
    'tags_aliased', jsonb_array_length(v_pairs),
    'aliases', v_pairs,
    'hubs_flagged', cardinality(v_flag),
    'hubs_cleared', cardinality(v_clear),
    'hubs', (SELECT count(*) FROM tags WHERE tenant_id = v_tenant AND hub_flagged_at IS NOT NULL)
            + CASE WHEN p_dry_run THEN cardinality(v_flag) - cardinality(v_clear) ELSE 0 END,
    'tags_unembedded', v_unembedded));
END;
$$;

-- Human undo of an automated alias; blocks it from being aliased again.
CREATE FUNCTION zg_admin_unalias_tag(p_tag uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  t tags;
BEGIN
  IF NOT zg_is_admin() THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'unaliasing a tag needs a human admin session');
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    PERFORM zg_deny('ERR-TAG', 'a reason is required');
  END IF;
  SELECT * INTO t FROM tags WHERE id = p_tag AND tenant_id = zg_current_tenant() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR-NOT-FOUND: tag % not found in this tenant', p_tag USING ERRCODE = 'ZG404';
  END IF;
  UPDATE tags SET canonical_tag_id = NULL, aliased_at = NULL, alias_blocked = true WHERE id = p_tag;
  INSERT INTO governance_audit_log (actor, action, target_table, target_id, previous_state, new_state, reason)
  VALUES (zg_current_actor(), 'unalias_tag', 'tags', p_tag,
          jsonb_build_object('name', t.name, 'canonical_tag_id', t.canonical_tag_id),
          jsonb_build_object('name', t.name, 'canonical_tag_id', NULL, 'alias_blocked', true),
          left(p_reason, 2000));
  RETURN jsonb_build_object('tag_id', p_tag, 'name', t.name, 'was_alias_of', t.canonical_tag_id,
                            'alias_blocked', true);
END;
$$;

GRANT EXECUTE ON FUNCTION zg_tags_to_embed(text, int), zg_tag_set_embedding(uuid, text, vector),
  zg_sleep_tag_hygiene(uuid, boolean, int) TO zg_worker, zg_admin;
GRANT EXECUTE ON FUNCTION zg_admin_unalias_tag(uuid, text) TO zg_admin;

-- Runs the deterministic part of a run's jobs (0016 body plus tag
-- hygiene, before rings).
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
  -- Tag hygiene first: the floor's tag clusters read canonical tags.
  IF 'tag_hygiene' = ANY (r.jobs) THEN
    v := v || zg_sleep_tag_hygiene(p_run, r.dry_run, v_batch);
  END IF;
  -- The floor comes next: every job below reads the paused set it writes.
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

-- Cron runs every job (0016 body plus tag hygiene).
CREATE OR REPLACE FUNCTION zg_sleep_enqueue_due(p_interval_minutes int DEFAULT 240) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  n int;
BEGIN
  INSERT INTO sleep_runs (tenant_id, trigger, jobs, status, requested_by)
  SELECT t, 'cron', ARRAY['dedupe', 'prune', 'decay', 'contradictions', 'tag_hygiene', 'rings'],
         'queued', 'zg-sleep-cron'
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
