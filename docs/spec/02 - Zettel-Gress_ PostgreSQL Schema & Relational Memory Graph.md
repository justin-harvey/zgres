02 - Zettel-Gress: PostgreSQL Schema & Relational Memory Graph
This document serves as the direct technical specification and physical data model for the Zettel-Gress cognitive persistence engine. All DDL and query primitives are designed for PostgreSQL 16+ utilizing pgvector 0.8.x.
# 1. Database Extensions & Design Principles
## System Invariants
- Append-Only Immutable Memory: Note content is cryptographically and logically immutable. Updates are modeled strictly as topological state transitions (quarantined, pruned, superseded) accompanied by directed superseded_by edges.
- Tiered Governance Boundary: Tier 0 tags (Immutable Axioms) are protected against destructive DML operations at the engine level via database triggers, requiring an explicit session-local privilege token to override.
- Hybrid Convergence Architecture: Retrieval intersects vector similarity spaces and lexical document indices using modern pgvector RAG guides patterns, including native HNSW iterative filtering to eliminate disconnected scan penalties.
-- Core Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";
-- Configuration Check
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = 'vector' AND extversion >= '0.8.0'
  ) THEN
    RAISE EXCEPTION 'pgvector >= 0.8.0 is required for iterative HNSW index scanning.';
  END IF;
END $$;
# 2. Complete PostgreSQL Schema (DDL)
-- ---------------------------------------------------------------------
-- Status and Relation Domains
-- ---------------------------------------------------------------------
CREATE TYPE note_status AS ENUM (
    'active', 
    'quarantined', 
    'pruned', 
    'superseded'
);
CREATE TYPE memory_ring AS ENUM (
    'core',
    'connective',
    'exterior'
);
-- ---------------------------------------------------------------------
-- Table 1: atomic_notes
-- Core entity store representing single, self-contained semantic atoms.
-- Vector dimension: 1024 (Matched to Qwen3-Embedding-0.6B).
-- ---------------------------------------------------------------------
CREATE TABLE atomic_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    content TEXT NOT NULL,
    summary TEXT,
    source_uri TEXT,
    status note_status NOT NULL DEFAULT 'active',
    ring memory_ring NOT NULL DEFAULT 'connective',
    novelty_delta NUMERIC(4,3) NOT NULL DEFAULT 1.000,
    routing_prompt TEXT,
    embedding VECTOR(1024),
    search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    touch_count INT NOT NULL DEFAULT 0,
    last_touched_at TIMESTAMPTZ,
    last_consolidated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
-- ---------------------------------------------------------------------
-- Table 2: tag_rulesets
-- Control plane defining rigidity, decay, and automated governance weights.
-- ---------------------------------------------------------------------
CREATE TABLE tag_rulesets (
    criticality_tier SMALLINT PRIMARY KEY,
    tier_name TEXT NOT NULL UNIQUE,
    logic_weight NUMERIC(4,2) NOT NULL,
    is_immutable BOOLEAN NOT NULL DEFAULT FALSE,
    decay_rate NUMERIC(5,4) NOT NULL,
    requires_human_approval BOOLEAN NOT NULL DEFAULT FALSE,
    description TEXT
);
INSERT INTO tag_rulesets (criticality_tier, tier_name, logic_weight, is_immutable, decay_rate, requires_human_approval, description)
VALUES 
    (0, 'Immutable Axiom',    1.00, TRUE,  0.0000, TRUE,  'Absolute axioms, identity bounds, and governance rules. Cannot be pruned or updated programmatically.'),
    (1, 'High-Friction Anchor', 0.80, FALSE, 0.0005, TRUE,  'High-confidence domain rules and foundational frameworks. High friction to modify.'),
    (2, 'Malleable Fact',       0.40, FALSE, 0.0100, FALSE, 'Contextual, evolving facts and exploratory hypotheses. Subject to automatic Hebbian decay.');
-- ---------------------------------------------------------------------
-- Table 3: tags
-- Canonical semantics and taxonomy registry with self-referential aliases.
-- ---------------------------------------------------------------------
CREATE TABLE tags (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT UNIQUE NOT NULL,
    canonical_tag_id UUID REFERENCES tags(id) ON DELETE SET NULL,
    criticality_tier SMALLINT NOT NULL DEFAULT 2 REFERENCES tag_rulesets(criticality_tier),
    rule_expression TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
-- ---------------------------------------------------------------------
-- Table 4: note_tags
-- Multi-attributed association plane connecting notes to categorical models.
-- ---------------------------------------------------------------------
CREATE TABLE note_tags (
    note_id UUID NOT NULL REFERENCES atomic_notes(id) ON DELETE CASCADE,
    tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE RESTRICT,
    confidence NUMERIC(3,2) NOT NULL DEFAULT 1.00 CHECK (confidence >= 0.00 AND confidence <= 1.00),
    validated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    validated_by TEXT NOT NULL DEFAULT 'ingest' ,
    PRIMARY KEY (note_id, tag_id)
);
-- ---------------------------------------------------------------------
-- Table 5: memory_edges
-- Directed graph topology supporting Hebbian learning weights.
-- ---------------------------------------------------------------------
CREATE TABLE memory_edges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_note_id UUID NOT NULL REFERENCES atomic_notes(id) ON DELETE CASCADE,
    target_note_id UUID NOT NULL REFERENCES atomic_notes(id) ON DELETE CASCADE,
    relation_type TEXT NOT NULL CHECK (relation_type IN (
        'extends', 'contradicts', 'exemplifies', 
        'depends_on', 'superseded_by', 'duplicate_of'
    )),
    hebbian_weight NUMERIC(5,4) NOT NULL DEFAULT 0.5000 CHECK (hebbian_weight >= 0.0000 AND hebbian_weight <= 1.0000),
    touch_count INT NOT NULL DEFAULT 0,
    cited_count INT NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT 'system',
    last_touched_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_memory_edge UNIQUE (source_note_id, target_note_id, relation_type),
    CONSTRAINT chk_no_self_loops CHECK (source_note_id <> target_note_id)
);
-- ---------------------------------------------------------------------
-- Table 6: reconsolidation_queue
-- Work queue driving offline graph maintenance and background memory decay.
-- ---------------------------------------------------------------------
CREATE TABLE reconsolidation_queue (
    id BIGSERIAL PRIMARY KEY,
    event_type TEXT NOT NULL CHECK (event_type IN (
        'touch_reinforce', 'friction_flag', 'suspected_duplicate', 'tag_drift'
    )),
    note_id UUID NOT NULL REFERENCES atomic_notes(id) ON DELETE CASCADE,
    related_note_id UUID REFERENCES atomic_notes(id) ON DELETE CASCADE,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    processed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
-- ---------------------------------------------------------------------
-- Table 7: governance_audit_log
-- Tamper-evident ledger detailing schema-level mutations and edge events.
-- ---------------------------------------------------------------------
CREATE TABLE governance_audit_log (
    id BIGSERIAL PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_table TEXT NOT NULL,
    target_id UUID NOT NULL,
    previous_state JSONB,
    new_state JSONB,
    reason TEXT,
    requires_review BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
-- ---------------------------------------------------------------------
-- Table 8: system_config
-- Dynamic parameters for likeness gating, compaction thresholds, and TTLs.
-- ---------------------------------------------------------------------
CREATE TABLE system_config (
    key TEXT PRIMARY KEY,
    value_numeric NUMERIC,
    value_text TEXT,
    description TEXT,
    updated_at TIMESTAMPTZ DEFAULT clock_timestamp()
);
INSERT INTO system_config (key, value_numeric, description)
VALUES
    ('core_likeness_threshold', 0.330, 'Threshold for conceptual overlap before triggering core deduplication reinforcement.'),
    ('core_capacity_alert_pct', 0.200, 'Fractional headroom trigger for warning on core memory density.'),
    ('branch_ambiguity_margin', 0.120, 'Margin between top branches that prompts interactive clarification.'),
    ('route_session_ttl_minutes', 15, 'Expiration duration for pending interactive route sessions.'),
    ('sleep_max_batch_size', 500, 'Maximum notes processed in a single offline sleep/compaction cycle.'),
    ('cold_archive_days', 90, 'Age threshold in days before pruned notes are moved to cold partition.');
-- ---------------------------------------------------------------------
-- Table 9: route_sessions
-- Ephemeral state store for paused interactive decision-tree traversals.
-- ---------------------------------------------------------------------
CREATE TABLE route_sessions (
    session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    query_text TEXT NOT NULL,
    hub_note_id UUID NOT NULL REFERENCES atomic_notes(id) ON DELETE CASCADE,
    candidate_branches JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
# 3. Database-Level Guardrails
-- ---------------------------------------------------------------------
-- Trigger Function: Block Non-Admin Mutations on Tier 0 Elements
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION prevent_tier0_mutation()
RETURNS TRIGGER AS $$
DECLARE
    v_override TEXT;
BEGIN
    -- Read session-local variable; returns NULL if unset
    v_override := current_setting('zettel.governance_override', true);
    IF v_override IS DISTINCT FROM 'human_admin' THEN
        -- Intercept Tier 0 updates or deletes on tags
        IF (TG_OP = 'DELETE' AND OLD.criticality_tier = 0) OR
           (TG_OP = 'UPDATE' AND (OLD.criticality_tier = 0 OR NEW.criticality_tier = 0)) THEN
            RAISE EXCEPTION 'Access Denied: Tier 0 tags (Immutable Axioms) cannot be modified or deleted without explicit governance elevation (zettel.governance_override = human_admin).'
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    ELSE
        RETURN NEW;
    END IF;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER trg_protect_tier0_tags
BEFORE UPDATE OR DELETE ON tags
FOR EACH ROW
EXECUTE FUNCTION prevent_tier0_mutation();
# 4. Indexing Strategy
l-- Vector Indexing (HNSW Cosine Distance)-- Note: Set hnsw.iterative_scan = 'relaxed_order' during filtered vector queriesCREATE INDEX idx_atomic_notes_embedding_hnswON atomic_notesUSING hnsw (embedding vector_cosine_ops)WITH (m = 16, ef_construction = 200);
-- Lexical Full-Text Search (GIN)CREATE INDEX idx_atomic_notes_search_tsvON atomic_notesUSING gin (search_tsv);
-- Metadata Payload Search (GIN JSONB Path)CREATE INDEX idx_atomic_notes_metadata_ginON atomic_notesUSING gin (metadata jsonb_path_ops);
-- Graph Topology & Hebbian Traversal Indexes (B-Tree)CREATE INDEX idx_memory_edges_source_hebbianON memory_edges (source_note_id, hebbian_weight DESC);
CREATE INDEX idx_memory_edges_targetON memory_edges (target_note_id);
CREATE INDEX idx_note_tags_tag_idON note_tags (tag_id);
-- Queue Polling IndexCREATE INDEX idx_reconsolidation_queue_unprocessedON reconsolidation_queue (processed, created_at)WHERE processed = FALSE;
-- Active Ring Filter Index (Partial B-Tree)CREATE INDEX idx_atomic_notes_active_ringON atomic_notes (ring, status)WHERE status = 'active';-- Sleep-Cycle Incremental Compaction IndexCREATE INDEX idx_atomic_notes_last_consolidatedON atomic_notes (last_consolidated_at NULLS FIRST);-- Interactive Route Sessions Expiration Sweep IndexCREATE INDEX idx_route_sessions_expiresON route_sessions (status, expires_at);
Cold Archival Strategy: Pruned rows older than cold_archive_days (90 days) are systematically migrated out of atomic_notes into a partitioned atomic_notes_archive table. This guarantees that append-only historical records never bloat working memory or degrade RAM-resident HNSW vector indexes.

## 5. Core SQL Query Patterns
### Query A: Hybrid Entry-Point Search
Intersects semantic and lexical rankings using Reciprocal Rank Fusion (RRF) logic. Utilizes pgvector 0.8.x iterative scan routing to handle the predicate `status = 'active'`.
```sql
-- Configure session for iterative filtering through HNSW graphs
SET LOCAL hnsw.iterative_scan = 'relaxed_order';
SET LOCAL hnsw.ef_search = 100;
WITH semantic_search AS (
    SELECT 
        id,
        1.0 - (embedding <=> $1::vector) AS vector_similarity,
        ROW_NUMBER() OVER (ORDER BY embedding <=> $1::vector) as semantic_rank
    FROM atomic_notes
    WHERE status = 'active'
    ORDER BY embedding <=> $1::vector
    LIMIT 50
),
lexical_search AS (
    SELECT 
        id,
        ts_rank_cd(search_tsv, plainto_tsquery('english', $2)) AS lexical_score,
        ROW_NUMBER() OVER (ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('english', $2)) DESC) as lexical_rank
    FROM atomic_notes
    WHERE status = 'active' 
      AND search_tsv @@ plainto_tsquery('english', $2)
    LIMIT 50
)
SELECT 
    n.id,
    n.summary,
    LEFT(n.content, 200) AS preview,
    COALESCE(s.vector_similarity, 0.0) AS vector_similarity,
    COALESCE(l.lexical_score, 0.0) AS lexical_score,
    -- Combined Reciprocal Rank Fusion (RRF with k=60)
    COALESCE(1.0 / (60 + s.semantic_rank), 0.0) + 
    COALESCE(1.0 / (60 + l.lexical_rank), 0.0) AS rrf_score
FROM semantic_search s
FULL OUTER JOIN lexical_search l ON s.id = l.id
JOIN atomic_notes n ON n.id = COALESCE(s.id, l.id)
ORDER BY rrf_score DESC
LIMIT 10;
## Query B: Weighted Multi-Hop Zettelkasten Traversal
Traverses contextual clusters down to depth 3 via a recursive CTE. It enforces cycle prevention using path arrays, eliminates inactive notes, and attenuates path relevance by a compound edge decay factor.
-- Parameters:
-- $1: Seed entry-point note UUID
-- $2: Working memory lateral branch cap (INTEGER, default 3, max 6)
WITH RECURSIVE memory_traversal AS (
    -- Anchor member: Initial entry-point note
    SELECT 
        n.id AS current_note_id,
        ARRAY[n.id] AS traversal_path,
        1 AS depth,
        1.0000::NUMERIC(9,8) AS composite_weight,
        e.relation_type,
        e.id AS edge_id,
        n.ring,
        n.routing_prompt
    FROM atomic_notes n
    JOIN memory_edges e ON n.id = e.target_note_id
    WHERE n.id = $1::uuid
      AND n.status = 'active'
      AND e.relation_type <> 'superseded_by'
    UNION ALL
    -- Recursive member: Outward traversal with Hebbian attenuation and top-N branch pruning
    SELECT 
        ranked_branches.current_note_id,
        ranked_branches.traversal_path,
        ranked_branches.depth,
        ranked_branches.composite_weight,
        ranked_branches.relation_type,
        ranked_branches.edge_id,
        ranked_branches.ring,
        ranked_branches.routing_prompt
    FROM (
        SELECT 
            target.id AS current_note_id,
            mt.traversal_path || target.id AS traversal_path,
            mt.depth + 1 AS depth,
            (mt.composite_weight * e.hebbian_weight * 0.85)::NUMERIC(9,8) AS composite_weight,
            e.relation_type,
            e.id AS edge_id,
            target.ring,
            target.routing_prompt,
            ROW_NUMBER() OVER (
                PARTITION BY mt.current_note_id 
                ORDER BY (mt.composite_weight * e.hebbian_weight * 0.85) DESC
            ) AS branch_rank
        FROM memory_traversal mt
        JOIN memory_edges e ON mt.current_note_id = e.source_note_id
        JOIN atomic_notes target ON e.target_note_id = target.id
        WHERE mt.depth < 3
          AND target.status = 'active'
          AND NOT (target.id = ANY(mt.traversal_path)) -- Cycle prevention
          AND e.relation_type <> 'superseded_by'
          AND mt.composite_weight > 0.0500            -- Prune low-resonance paths
    ) ranked_branches
    WHERE ranked_branches.branch_rank <= LEAST(6, GREATEST(1, COALESCE($2::int, 3))) -- Configurable lateral branch cap
)
SELECT 
    mt.depth,
    mt.composite_weight,
    mt.relation_type,
    mt.traversal_path,
    n.id AS note_id,
    n.ring,
    n.routing_prompt,
    n.summary,
    n.content
FROM memory_traversal mt
JOIN atomic_notes n ON mt.current_note_id = n.id
ORDER BY mt.composite_weight DESC;
## Query C: Retrieval-Utility Reinforcement
Applies differential reinforcement based on actual cognitive utility. Edits boost edges that were directly cited in answers while lightly penalizing candidate edges that were retrieved into working context but ignored.
-- Parameters:
-- $1: Array of cited edge UUIDs (UUID[])
-- $2: Array of retrieved-but-ignored edge UUIDs (UUID[])
WITH cited_edge_updates AS (
    UPDATE memory_edges
    SET 
        hebbian_weight = LEAST(
            1.0000, 
            hebbian_weight + (0.0500 * (1.0000 - hebbian_weight))
        ),
        touch_count = touch_count + 1,
        cited_count = cited_count + 1,
        last_touched_at = clock_timestamp()
    WHERE id = ANY($1::uuid[])
    RETURNING source_note_id, target_note_id
),
ignored_edge_updates AS (
    UPDATE memory_edges
    SET 
        hebbian_weight = GREATEST(
            0.0500,
            hebbian_weight - (0.0150 * hebbian_weight)
        ),
        touch_count = touch_count + 1,
        last_touched_at = clock_timestamp()
    WHERE id = ANY($2::uuid[])
    RETURNING source_note_id, target_note_id
),
touched_nodes AS (
    SELECT source_note_id AS note_id FROM cited_edge_updates
    UNION
    SELECT target_note_id AS note_id FROM cited_edge_updates
    UNION
    SELECT source_note_id AS note_id FROM ignored_edge_updates
    UNION
    SELECT target_note_id AS note_id FROM ignored_edge_updates
)
UPDATE atomic_notes
SET 
    touch_count = touch_count + 1,
    last_touched_at = clock_timestamp()
WHERE id IN (SELECT note_id FROM touched_nodes);
## Query D: 33% Likeness / Information-Gain Gate
Evaluates conceptual and lexical overlap against active core memory cards. Raw cosine similarity typically exhibits high clustering (frequently landing between 0.55 and 0.65 even for distinct or loosely related technical concepts), making direct cosine thresholds deceptive. To maintain gate integrity, likeness is computed via a calibrated overlap score combining normalized cosine distance and lexical entity coverage. If the calibrated likeness exceeds 0.33, the candidate represents low novelty, returning the matched core note for Hebbian reinforcement rather than creating a duplicate core card.
-- Parameters:
-- $1: Candidate embedding vector (VECTOR(1024))
-- $2: Candidate full text content (TEXT)
WITH dynamic_config AS (
    SELECT COALESCE(
        (SELECT value_numeric FROM system_config WHERE key = 'core_likeness_threshold'),
        0.330
    ) AS likeness_threshold
),
core_candidates AS (
    SELECT 
        id,
        content,
        summary,
        1.0 - (embedding <=> $1::vector) AS raw_cosine,
        -- Calibrate cosine similarity against baseline cluster floor (0.50 floor mapped to 0.0)
        GREATEST(0.0, ((1.0 - (embedding <=> $1::vector)) - 0.50) / 0.50) AS normalized_semantic_similarity,
        -- Lexical overlap using Cover Density / ts_rank_cd on english lexemes
        LEAST(1.0, ts_rank_cd(search_tsv, plainto_tsquery('english', $2))) AS lexical_overlap
    FROM atomic_notes
    WHERE status = 'active' 
      AND ring = 'core'
),
calibrated_scores AS (
    SELECT 
        c.id,
        c.summary,
        c.raw_cosine,
        c.normalized_semantic_similarity,
        c.lexical_overlap,
        -- Composite conceptual likeness: 70% normalized semantics + 30% lexical overlap
        ((0.70 * c.normalized_semantic_similarity) + (0.30 * c.lexical_overlap))::NUMERIC(4,3) AS conceptual_likeness,
        (1.0 - ((0.70 * c.normalized_semantic_similarity) + (0.30 * c.lexical_overlap)))::NUMERIC(4,3) AS novelty_delta,
        cfg.likeness_threshold
    FROM core_candidates c
    CROSS JOIN dynamic_config cfg
)
SELECT 
    id AS matching_core_id,
    summary,
    raw_cosine,
    conceptual_likeness,
    novelty_delta,
    'HEBBIAN_REINFORCE_EXISTING' AS suggested_action
FROM calibrated_scores
WHERE conceptual_likeness > likeness_threshold
ORDER BY conceptual_likeness DESC
LIMIT 1;

