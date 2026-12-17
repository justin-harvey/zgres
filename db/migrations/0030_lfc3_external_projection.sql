-- LFC-3: external context-graph projection and sync adapter (ADR-0006 D3, D5;
-- ADR-0003 D1; ADR-0005 D5).
--
-- High-fidelity upstream process graphs (JSON export, `zgres.process_graph.v1`)
-- are projected into compact low-fidelity `atomic_notes` cards plus typed
-- `memory_edges`. The upstream graph is never copied whole: each node becomes
-- one bounded card that points back at it through `external_ref_id` and
-- `source_uri`, with a `content_hash` for diffing.
--
-- Adds:
--   1. `external_graph_sources`: one row per (tenant, system, graph_id) with the
--      last whole-graph hash (an unchanged export is skipped before any per-card
--      work), optional `fetch_url` for the worker's scheduled re-sync, and the
--      last result.
--   2. `atomic_notes.artifact_type` gains 'process_card' so projected cards are
--      distinguishable from ClickUp tickets/docs (Flow D drift ignores them).
--   3. `zg_projection_due_sources(limit)`: SECURITY DEFINER discovery for the
--      worker (tenant ids + source ids only), like zg_tenants_with_due_ingest_jobs.
--
-- Rules enforced in code (packages/store/src/projection.ts), not here:
--   * Re-sync is append-only (ADR-0003 D1): a changed card supersedes the prior
--     active row, links it with `superseded_by` and carries forward active edges.
--   * Only Tier 2, not human_verified cards are ever superseded or retired; a
--     card a human verified or locked is "held" and reported, never overwritten.
--   * Upstream tags are namespaced `ext:*` and only ever attached at Tier 2, so
--     upstream text can never self-promote to Tier 0/1 or skip the floor.

-- ---------------------------------------------------------------------------
-- 1. Projection sources
-- ---------------------------------------------------------------------------

CREATE TABLE external_graph_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  system TEXT NOT NULL CHECK (system ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  graph_id TEXT NOT NULL CHECK (length(graph_id) BETWEEN 1 AND 128),
  title TEXT CHECK (title IS NULL OR length(title) <= 200),
  fetch_url TEXT CHECK (fetch_url IS NULL OR (fetch_url ~ '^https://' AND length(fetch_url) <= 2048)),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sync_interval_min INT NOT NULL DEFAULT 60 CHECK (sync_interval_min BETWEEN 5 AND 10080),
  node_count INT NOT NULL DEFAULT 0 CHECK (node_count >= 0),
  last_graph_hash VARCHAR(64),
  last_synced_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'never' CHECK (last_status IN ('never', 'ok', 'error')),
  last_error TEXT,
  last_result JSONB,
  created_by TEXT NOT NULL DEFAULT zg_current_actor(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_external_graph_sources UNIQUE (tenant_id, system, graph_id)
);

CREATE INDEX idx_external_graph_sources_due
  ON external_graph_sources (last_synced_at NULLS FIRST)
  WHERE enabled AND fetch_url IS NOT NULL;

ALTER TABLE external_graph_sources ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_external_graph_sources_tenant ON external_graph_sources
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON external_graph_sources FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON external_graph_sources TO zg_api, zg_worker, zg_admin;
GRANT DELETE ON external_graph_sources TO zg_admin;

-- ---------------------------------------------------------------------------
-- 2. artifact_type 'process_card'
-- ---------------------------------------------------------------------------

ALTER TABLE atomic_notes DROP CONSTRAINT IF EXISTS atomic_notes_artifact_type_check;
ALTER TABLE atomic_notes ADD CONSTRAINT atomic_notes_artifact_type_check
  CHECK (artifact_type IS NULL OR artifact_type IN ('ticket', 'doc', 'process_card'));

-- ---------------------------------------------------------------------------
-- 3. Worker discovery
-- ---------------------------------------------------------------------------

CREATE FUNCTION zg_projection_due_sources(p_limit int DEFAULT 20)
RETURNS TABLE (tenant_id uuid, source_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT s.tenant_id, s.id
    FROM external_graph_sources s
   WHERE s.enabled
     AND s.fetch_url IS NOT NULL
     AND (s.last_synced_at IS NULL
          OR s.last_synced_at + make_interval(mins => s.sync_interval_min) <= clock_timestamp())
   ORDER BY s.last_synced_at NULLS FIRST
   LIMIT greatest(1, least(p_limit, 500))
$$;
REVOKE EXECUTE ON FUNCTION zg_projection_due_sources(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_projection_due_sources(int) TO zg_worker, zg_admin;
