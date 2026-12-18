-- M8: RFC 9162 Merkle checkpoints over governance_audit_log (ADR-0001 D12).
--
-- A plain hash chain detects in-place edits, but cannot detect a table owner
-- truncating and re-chaining governance_audit_log. Periodic Merkle checkpoints
-- record the RFC 9162 root hash over all audit row_hashes up to last_audit_id
-- in an append-only table so external verifiers and `zg audit verify` can check
-- both chain integrity and append-only consistency across checkpoints.

CREATE TABLE governance_audit_checkpoints (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tree_size BIGINT NOT NULL CHECK (tree_size > 0),
  first_audit_id BIGINT NOT NULL REFERENCES governance_audit_log (id),
  last_audit_id BIGINT NOT NULL REFERENCES governance_audit_log (id),
  root_hash BYTEA NOT NULL CHECK (octet_length(root_hash) = 32),
  prev_checkpoint_hash BYTEA,
  checkpoint_hash BYTEA NOT NULL CHECK (octet_length(checkpoint_hash) = 32),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT chk_audit_checkpoint_range CHECK (last_audit_id >= first_audit_id)
);

CREATE INDEX idx_audit_checkpoints_last_id ON governance_audit_checkpoints (last_audit_id DESC);

-- Global append-only table; no UPDATE, DELETE, or TRUNCATE even for admins.
CREATE FUNCTION zg_audit_checkpoint_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM zg_deny('ERR-AUDIT-APPEND-ONLY', 'governance_audit_checkpoints rows cannot be updated, deleted or truncated');
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_audit_checkpoints_no_update_delete
  BEFORE UPDATE OR DELETE ON governance_audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION zg_audit_checkpoint_append_only();

CREATE TRIGGER trg_audit_checkpoints_no_truncate
  BEFORE TRUNCATE ON governance_audit_checkpoints
  FOR EACH STATEMENT EXECUTE FUNCTION zg_audit_checkpoint_append_only();

-- RFC 9162 Merkle Tree Hash over an ordered array of raw leaf byteas.
-- Uses the iterative binary-carry stack (O(n) time, O(log n) space), matching
-- packages/core/src/merkle.ts byte-for-byte.
CREATE FUNCTION zg_merkle_root(p_leaves bytea[]) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
  v_n int := coalesce(array_length(p_leaves, 1), 0);
  v_hashes bytea[] := ARRAY[]::bytea[];
  v_levels int[] := ARRAY[]::int[];
  v_top int := 0;
  v_cur bytea;
  v_lvl int;
  v_i int;
BEGIN
  IF v_n = 0 THEN
    RETURN sha256(''::bytea);
  END IF;

  FOR v_i IN 1..v_n LOOP
    v_cur := sha256('\x00'::bytea || p_leaves[v_i]);
    v_lvl := 0;
    WHILE v_top > 0 AND v_levels[v_top] = v_lvl LOOP
      v_cur := sha256('\x01'::bytea || v_hashes[v_top] || v_cur);
      v_top := v_top - 1;
      v_lvl := v_lvl + 1;
    END LOOP;
    v_top := v_top + 1;
    v_hashes[v_top] := v_cur;
    v_levels[v_top] := v_lvl;
  END LOOP;

  WHILE v_top > 1 LOOP
    v_cur := sha256('\x01'::bytea || v_hashes[v_top - 1] || v_hashes[v_top]);
    v_top := v_top - 1;
    v_hashes[v_top] := v_cur;
  END LOOP;

  RETURN v_hashes[1];
END;
$$;

-- Creates a new Merkle checkpoint covering every row currently in
-- governance_audit_log. Takes the same advisory lock as audit inserts so the
-- snapshot is serialised with chain appends. If no new audit rows exist since
-- the latest checkpoint, returns the latest checkpoint id without duplicating.
CREATE FUNCTION zg_create_audit_checkpoint(p_actor text DEFAULT 'zg-worker')
RETURNS governance_audit_checkpoints
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_leaves bytea[];
  v_first_id bigint;
  v_last_id bigint;
  v_size bigint;
  v_prev governance_audit_checkpoints;
  v_root bytea;
  v_cp_hash bytea;
  v_row governance_audit_checkpoints;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('zg_governance_audit_chain'));

  SELECT array_agg(row_hash ORDER BY id), min(id), max(id), count(*)
    INTO v_leaves, v_first_id, v_last_id, v_size
  FROM governance_audit_log;

  IF v_size IS NULL OR v_size = 0 THEN
    RAISE EXCEPTION 'cannot create Merkle checkpoint on empty governance_audit_log'
      USING ERRCODE = 'ZG000';
  END IF;

  SELECT * INTO v_prev
  FROM governance_audit_checkpoints
  ORDER BY id DESC
  LIMIT 1;

  IF FOUND AND v_prev.last_audit_id = v_last_id AND v_prev.tree_size = v_size THEN
    RETURN v_prev;
  END IF;

  v_root := zg_merkle_root(v_leaves);
  v_cp_hash := sha256(
    coalesce(v_prev.checkpoint_hash, ''::bytea)
    || v_root
    || convert_to(v_size::text || ':' || v_first_id::text || ':' || v_last_id::text, 'UTF8')
  );

  INSERT INTO governance_audit_checkpoints (
    tree_size, first_audit_id, last_audit_id, root_hash,
    prev_checkpoint_hash, checkpoint_hash, created_by
  )
  VALUES (
    v_size, v_first_id, v_last_id, v_root,
    v_prev.checkpoint_hash, v_cp_hash, coalesce(nullif(trim(p_actor), ''), 'zg-worker')
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

-- Returns ordered audit row_hashes (hashes only, never tenant content) up to
-- p_max_id so verifiers can independently recompute RFC 9162 roots and
-- consistency proofs.
CREATE FUNCTION zg_audit_leaf_hashes(p_max_id bigint DEFAULT NULL)
RETURNS TABLE (audit_id bigint, row_hash bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT id AS audit_id, row_hash
  FROM governance_audit_log
  WHERE p_max_id IS NULL OR id <= p_max_id
  ORDER BY id ASC;
$$;

-- Least-privilege grants: checkpoints are readable by app roles, creatable by
-- zg_worker and zg_admin, and never mutable by anyone.
REVOKE ALL ON governance_audit_checkpoints FROM PUBLIC;
GRANT SELECT ON governance_audit_checkpoints TO zg_api, zg_worker, zg_admin;
REVOKE UPDATE, DELETE, TRUNCATE ON governance_audit_checkpoints FROM zg_api, zg_worker, zg_admin;

REVOKE ALL ON FUNCTION zg_create_audit_checkpoint(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_create_audit_checkpoint(text) TO zg_worker, zg_admin;

REVOKE ALL ON FUNCTION zg_audit_leaf_hashes(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_audit_leaf_hashes(bigint) TO zg_api, zg_worker, zg_admin;
