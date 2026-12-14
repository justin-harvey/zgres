-- M2: capture-first ingest support (doc 04 §1.1, doc 02 Query D, ADR-0001 D14).
--
-- The API inserts the raw note and an ingest_jobs row in one transaction and
-- commits before it calls the embedder, so a model outage never loses input
-- (axiom:capture_first_no_premute). The same job row is the retry queue: the
-- worker picks up rows whose embedding step failed, with backoff.
--
-- 0008 revoked default PUBLIC EXECUTE, so every function here is granted
-- explicitly.

CREATE TABLE ingest_jobs (
  id BIGSERIAL PRIMARY KEY,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  note_id UUID NOT NULL,
  -- Ring the caller asked for; the ring itself is assigned after the gate.
  ring_hint memory_ring,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_ingest_jobs_note UNIQUE (note_id),
  FOREIGN KEY (note_id, tenant_id) REFERENCES atomic_notes (id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX idx_ingest_jobs_due ON ingest_jobs (next_attempt_at) WHERE completed_at IS NULL;

ALTER TABLE ingest_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_ingest_jobs_tenant ON ingest_jobs
  USING (tenant_id = zg_current_tenant()) WITH CHECK (zg_tenant_can_write(tenant_id));

GRANT SELECT, INSERT, UPDATE ON ingest_jobs TO zg_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON ingest_jobs TO zg_worker, zg_admin;
GRANT USAGE ON SEQUENCE ingest_jobs_id_seq TO zg_api, zg_worker, zg_admin;

-- The worker serves every tenant but RLS hides other tenants' rows until it
-- sets one, so it asks which tenants have due jobs. Returns tenant ids only.
CREATE FUNCTION zg_tenants_with_due_ingest_jobs(p_limit int DEFAULT 100) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT tenant_id FROM ingest_jobs
  WHERE completed_at IS NULL AND next_attempt_at <= clock_timestamp()
  GROUP BY tenant_id
  ORDER BY min(next_attempt_at)
  LIMIT greatest(1, least(p_limit, 1000))
$$;
REVOKE EXECUTE ON FUNCTION zg_tenants_with_due_ingest_jobs(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_tenants_with_due_ingest_jobs(int) TO zg_worker, zg_admin;

-- ---------------------------------------------------------------------------
-- 33% likeness gate (doc 02 Query D). Mirrored by calibratedLikeness in
-- packages/core; db/tests/ingest.test.ts checks the two agree.
-- ---------------------------------------------------------------------------

-- Share of the candidate's lexemes that also occur in the existing note.
-- Replaces Query D's ts_rank_cd(plainto_tsquery(...)), which ANDs every
-- candidate term and so scores ~0 for any candidate longer than a few words.
CREATE FUNCTION zg_lexical_coverage(p_candidate tsvector, p_existing tsvector) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE WHEN p_candidate IS NULL OR p_existing IS NULL OR length(p_candidate) = 0 THEN 0.0
    ELSE (SELECT count(*) FROM unnest(tsvector_to_array(p_candidate)) AS l
          WHERE l = ANY (tsvector_to_array(p_existing)))::double precision / length(p_candidate)
  END
$$;

-- 70% normalised semantic similarity (0.50 cosine floor) + 30% lexical coverage.
CREATE FUNCTION zg_calibrated_likeness(p_raw_cosine double precision, p_lexical double precision)
RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT round((0.70 * greatest(0.0, least(1.0, (p_raw_cosine - 0.50) / 0.50))
              + 0.30 * greatest(0.0, least(1.0, p_lexical)))::numeric, 3)
$$;

GRANT EXECUTE ON FUNCTION zg_lexical_coverage(tsvector, tsvector) TO zg_api, zg_worker, zg_admin;
GRANT EXECUTE ON FUNCTION zg_calibrated_likeness(double precision, double precision)
  TO zg_api, zg_worker, zg_admin;

-- ---------------------------------------------------------------------------
-- Ingest parameters
-- ---------------------------------------------------------------------------

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('ingest_knn_k',               5,    'Nearest neighbours considered for provisional topical_association edges.'),
  ('ingest_edge_min_similarity', 0.60, 'Raw cosine a neighbour needs before a provisional edge is created.'),
  ('ingest_max_embed_attempts',  8,    'Embedding retries before an ingest job is left for an operator.')
ON CONFLICT (key) DO NOTHING;
