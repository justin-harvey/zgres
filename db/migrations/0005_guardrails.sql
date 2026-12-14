-- M1: database guardrails (ADR-0001 D3, D4, D6, D13).
--
-- Every refusal can be lifted by zg_is_admin() (override GUC + zg_admin role)
-- EXCEPT content append-only, which binds everyone (axiom:raw_note_immutability).
-- Each mutation that only succeeded because of the override writes an audit row.

-- True tier of a note from its tags (ADR D3). Owner-run so RLS cannot hide tags.
CREATE FUNCTION zg_note_true_tier(p_note uuid) RETURNS smallint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT coalesce(min(t.criticality_tier), 2)::smallint
  FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
  WHERE nt.note_id = p_note
$$;

-- Re-derives effective_tier. The atomic_notes guard accepts an effective_tier
-- change only when it equals zg_note_true_tier, so this cannot be abused.
CREATE FUNCTION zg_sync_effective_tier(p_note uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  UPDATE atomic_notes SET effective_tier = zg_note_true_tier(p_note)
  WHERE id = p_note AND effective_tier IS DISTINCT FROM zg_note_true_tier(p_note)
$$;

CREATE FUNCTION zg_note_audit_state(n atomic_notes) RETURNS jsonb
LANGUAGE sql IMMUTABLE
AS $$ SELECT to_jsonb(n) - 'embedding' - 'search_tsv' $$;

-- ---------------------------------------------------------------------------
-- atomic_notes
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_guard_atomic_notes() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_admin boolean := zg_is_admin();
  v_used_override boolean := false;
  v_grace_days numeric;
BEGIN
  SELECT value_numeric INTO v_grace_days FROM system_config WHERE key = 'quarantine_grace_days';
  v_grace_days := coalesce(v_grace_days, 14);

  IF TG_OP = 'INSERT' THEN
    -- Tier is derived from tags, and a new note has none yet.
    NEW.effective_tier := 2;
    IF NEW.human_verified THEN
      IF NOT v_admin THEN
        PERFORM zg_deny('ERR-NO-ESCALATION', 'only a human admin may mark a note human_verified');
      END IF;
      v_used_override := true;
    END IF;
    IF NEW.status = 'quarantined' THEN
      NEW.quarantine_expires_at := greatest(coalesce(NEW.quarantine_expires_at, '-infinity'),
                                            now() + make_interval(days => v_grace_days::int));
    ELSIF NEW.status = 'pruned' OR NEW.quarantine_expires_at IS NOT NULL THEN
      IF NOT v_admin THEN
        PERFORM zg_deny('ERR-GRACE', 'a note cannot be created pruned or with a quarantine expiry outside quarantine');
      END IF;
      v_used_override := true;
    END IF;
    IF v_used_override THEN
      PERFORM zg_audit_override(zg_current_actor(), NEW.tenant_id, 'atomic_notes', NEW.id, TG_OP,
                                NULL, zg_note_audit_state(NEW), 'human_admin override on insert');
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.effective_tier = 0 THEN
      IF NOT v_admin THEN
        PERFORM zg_deny('ERR-T0-IMMUTABLE', format('note %s is Tier 0 and cannot be deleted', OLD.id));
      END IF;
      v_used_override := true;
    ELSIF OLD.effective_tier = 1 THEN
      IF NOT v_admin THEN
        PERFORM zg_deny('ERR-LIFECYCLE-EXEMPT', format('note %s is Tier 1 and exempt from automated removal', OLD.id));
      END IF;
      v_used_override := true;
    ELSIF OLD.status <> 'pruned' THEN
      -- Only the archive move (M5) deletes, and only pruned notes.
      IF NOT v_admin THEN
        PERFORM zg_deny('ERR-APPEND-ONLY', format('note %s is %s; only pruned notes may leave atomic_notes', OLD.id, OLD.status));
      END IF;
      v_used_override := true;
    END IF;
    IF v_used_override THEN
      PERFORM zg_audit_override(zg_current_actor(), OLD.tenant_id, 'atomic_notes', OLD.id, TG_OP,
                                zg_note_audit_state(OLD), NULL, 'human_admin override on delete');
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE ------------------------------------------------------------------

  -- axiom:raw_note_immutability binds everyone, admin included.
  IF (NEW.id, NEW.tenant_id, NEW.content, NEW.source_uri, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.content, OLD.source_uri, OLD.created_at) THEN
    IF OLD.effective_tier = 0 THEN
      PERFORM zg_deny('ERR-T0-IMMUTABLE', format('note %s is Tier 0; content is append-only', OLD.id));
    END IF;
    PERFORM zg_deny('ERR-APPEND-ONLY', format('note %s: content, source_uri, created_at and tenant_id never change; write a new note and a superseded_by edge', OLD.id));
  END IF;

  -- ADR D3: effective_tier is derived, never set.
  IF NEW.effective_tier IS DISTINCT FROM OLD.effective_tier
     AND NEW.effective_tier IS DISTINCT FROM zg_note_true_tier(OLD.id) THEN
    PERFORM zg_deny('ERR-NO-ESCALATION', 'effective_tier is derived from note_tags and cannot be set directly');
  END IF;

  -- Tier 0 freeze. Telemetry (touch counts, consolidation stamp) may move, and
  -- a missing embedding may be filled once; nothing else changes (ADR D13).
  IF OLD.effective_tier = 0 AND (
       (NEW.summary, NEW.status, NEW.ring, NEW.novelty_delta, NEW.confidence, NEW.routing_prompt,
        NEW.metadata, NEW.human_verified, NEW.verified_by, NEW.verified_at, NEW.quarantine_expires_at)
       IS DISTINCT FROM
       (OLD.summary, OLD.status, OLD.ring, OLD.novelty_delta, OLD.confidence, OLD.routing_prompt,
        OLD.metadata, OLD.human_verified, OLD.verified_by, OLD.verified_at, OLD.quarantine_expires_at)
       OR (OLD.embedding IS NOT NULL AND NEW.embedding IS DISTINCT FROM OLD.embedding)
     ) THEN
    IF NOT v_admin THEN
      PERFORM zg_deny('ERR-T0-IMMUTABLE', format('note %s is Tier 0', OLD.id));
    END IF;
    v_used_override := true;
  END IF;

  -- Ground-truth flags are human-only.
  IF (NEW.human_verified, NEW.verified_by, NEW.verified_at)
     IS DISTINCT FROM (OLD.human_verified, OLD.verified_by, OLD.verified_at) THEN
    IF NOT v_admin THEN
      PERFORM zg_deny('ERR-NO-ESCALATION', 'only a human admin may change human_verified');
    END IF;
    v_used_override := true;
  END IF;

  -- Lifecycle.
  IF NEW.status IS DISTINCT FROM OLD.status AND OLD.effective_tier = 1 THEN
    IF NOT v_admin THEN
      PERFORM zg_deny('ERR-LIFECYCLE-EXEMPT', format('note %s is Tier 1; status changes need a human admin', OLD.id));
    END IF;
    v_used_override := true;
  END IF;

  IF NEW.status = 'quarantined' AND OLD.status IS DISTINCT FROM 'quarantined' THEN
    -- Entering quarantine always starts a full grace period.
    NEW.quarantine_expires_at := greatest(coalesce(NEW.quarantine_expires_at, '-infinity'),
                                          now() + make_interval(days => v_grace_days::int));
  ELSIF NEW.status = 'active' AND OLD.status = 'quarantined' THEN
    -- Released from quarantine.
    NEW.quarantine_expires_at := NULL;
  ELSIF NEW.quarantine_expires_at IS DISTINCT FROM OLD.quarantine_expires_at THEN
    IF NOT v_admin THEN
      PERFORM zg_deny('ERR-GRACE', 'quarantine_expires_at is set by the database and cannot be edited');
    END IF;
    v_used_override := true;
  END IF;

  IF NEW.status = 'pruned' AND OLD.status IS DISTINCT FROM 'pruned'
     AND (OLD.status <> 'quarantined' OR OLD.quarantine_expires_at IS NULL OR now() < OLD.quarantine_expires_at) THEN
    IF NOT v_admin THEN
      PERFORM zg_deny('ERR-GRACE', format('note %s must finish its %s-day quarantine before it can be pruned', OLD.id, v_grace_days));
    END IF;
    v_used_override := true;
  END IF;

  IF v_used_override THEN
    PERFORM zg_audit_override(zg_current_actor(), OLD.tenant_id, 'atomic_notes', OLD.id, TG_OP,
                              zg_note_audit_state(OLD), zg_note_audit_state(NEW), 'human_admin override on update');
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_atomic_notes
  BEFORE INSERT OR UPDATE OR DELETE ON atomic_notes
  FOR EACH ROW EXECUTE FUNCTION zg_guard_atomic_notes();

-- ---------------------------------------------------------------------------
-- tags (doc 02 §3, widened to Tier 1 for axiom:no_self_escalation)
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_guard_tags() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_admin boolean := zg_is_admin();
  v_old_tier smallint := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN OLD.criticality_tier END;
  v_new_tier smallint := CASE WHEN TG_OP IN ('UPDATE', 'INSERT') THEN NEW.criticality_tier END;
  v_tenant uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
  v_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    PERFORM zg_deny('ERR-TENANT', 'a tag cannot move between tenants');
  END IF;

  IF least(v_old_tier, v_new_tier) <= 1 THEN
    IF NOT v_admin THEN
      IF v_old_tier = 0 OR (TG_OP = 'UPDATE' AND v_new_tier = 0) THEN
        PERFORM zg_deny('ERR-T0-IMMUTABLE', format('tag %s is Tier 0', coalesce(OLD.name, NEW.name)));
      END IF;
      PERFORM zg_deny('ERR-NO-ESCALATION', format('creating, promoting or changing Tier %s tags needs a human admin', least(v_old_tier, v_new_tier)));
    END IF;
    PERFORM zg_audit_override(zg_current_actor(), v_tenant, 'tags', v_id, TG_OP,
      CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
      CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END,
      'human_admin override on Tier 0/1 tag');
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_protect_tier0_tags
  BEFORE INSERT OR UPDATE OR DELETE ON tags
  FOR EACH ROW EXECUTE FUNCTION zg_guard_tags();

CREATE FUNCTION zg_tags_tier_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM zg_sync_effective_tier(nt.note_id) FROM note_tags nt WHERE nt.tag_id = NEW.id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_tags_tier_changed
  AFTER UPDATE OF criticality_tier ON tags
  FOR EACH ROW WHEN (NEW.criticality_tier IS DISTINCT FROM OLD.criticality_tier)
  EXECUTE FUNCTION zg_tags_tier_changed();

-- ---------------------------------------------------------------------------
-- note_tags: linking a Tier 0/1 tag raises the note's tier, unlinking one
-- lowers it, so both are escalation-guarded.
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_tag_info(p_tag uuid, OUT tier smallint, OUT tenant uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ SELECT criticality_tier, tenant_id FROM tags WHERE id = p_tag $$;

CREATE FUNCTION zg_guard_note_tags() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_admin boolean := zg_is_admin();
  v_old_tier smallint;
  v_new_tier smallint;
  v_tag_tenant uuid;
  v_changed boolean;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT tier, tenant INTO v_new_tier, v_tag_tenant FROM zg_tag_info(NEW.tag_id);
    IF v_tag_tenant IS DISTINCT FROM NEW.tenant_id AND v_tag_tenant IS DISTINCT FROM zg_system_tenant() THEN
      PERFORM zg_deny('ERR-TENANT', 'a note can only use its own tenant''s tags or constitution tags');
    END IF;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT tier INTO v_old_tier FROM zg_tag_info(OLD.tag_id);
  END IF;

  v_changed := TG_OP <> 'UPDATE' OR (to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD));

  IF v_changed AND least(v_old_tier, v_new_tier) <= 1 THEN
    IF NOT v_admin THEN
      IF v_old_tier = 0 THEN
        PERFORM zg_deny('ERR-T0-IMMUTABLE', 'links to Tier 0 tags cannot be changed or removed');
      END IF;
      PERFORM zg_deny('ERR-NO-ESCALATION', format('linking or unlinking a Tier %s tag needs a human admin', least(v_old_tier, v_new_tier)));
    END IF;
    PERFORM zg_audit_override(zg_current_actor(),
      CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END,
      'note_tags',
      CASE WHEN TG_OP = 'DELETE' THEN OLD.note_id ELSE NEW.note_id END,
      TG_OP,
      CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
      CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END,
      'human_admin override on Tier 0/1 tag link');
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_note_tags
  BEFORE INSERT OR UPDATE OR DELETE ON note_tags
  FOR EACH ROW EXECUTE FUNCTION zg_guard_note_tags();

CREATE FUNCTION zg_note_tags_sync() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM zg_sync_effective_tier(OLD.note_id);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM zg_sync_effective_tier(NEW.note_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_note_tags_sync
  AFTER INSERT OR UPDATE OR DELETE ON note_tags
  FOR EACH ROW EXECUTE FUNCTION zg_note_tags_sync();
