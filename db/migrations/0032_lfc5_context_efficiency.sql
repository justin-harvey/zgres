-- LFC-5: context-efficiency telemetry (ADR-0006 LFC-5).
--
-- One row per recall, hydrate and external hydrate a caller makes, holding
-- token counts only (never query or note text). GET /v1/metrics/context-efficiency
-- aggregates them per tenant: p50/p95 input tokens, tokens saved against a
-- full-content context, hydration and follow-up rates, upstream calls, and
-- route-session pauses. The core-ring compression ratio is read live from
-- atomic_notes plus the history already in sleep_runs.stats.rings (0016), so
-- it needs no column here.
--
-- delivered_tokens  what the caller received (estimated_tokens on the response).
-- full_tokens       what the full-content context would have cost for the same
--                   notes (delivered + tokens_saved_vs_full). For a hydrate it
--                   equals delivered; for an external hydrate it is the
--                   packed upstream text.
--
-- The public read-only demo records nothing (the API skips the insert), like
-- every other write there.

CREATE TABLE context_efficiency_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id UUID NOT NULL DEFAULT zg_current_tenant(),
  kind TEXT NOT NULL CHECK (kind IN ('recall', 'hydrate', 'hydrate_external')),
  fidelity TEXT CHECK (fidelity IS NULL OR fidelity IN ('index', 'summary', 'full')),
  finish_reason TEXT CHECK (finish_reason IS NULL OR length(finish_reason) <= 64),
  hydration_hint TEXT CHECK (hydration_hint IS NULL OR hydration_hint IN
    ('sufficient_at_index', 'hydrate_local_notes', 'hydrate_external_source')),
  delivered_tokens INT NOT NULL CHECK (delivered_tokens >= 0),
  full_tokens INT NOT NULL CHECK (full_tokens >= 0),
  notes INT NOT NULL DEFAULT 0 CHECK (notes >= 0),
  upstream_calls INT NOT NULL DEFAULT 0 CHECK (upstream_calls >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_context_efficiency_tenant_time
  ON context_efficiency_events (tenant_id, created_at DESC);

ALTER TABLE context_efficiency_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY p_context_efficiency_events_tenant ON context_efficiency_events
  USING (tenant_id = zg_current_tenant() OR zg_is_admin())
  WITH CHECK (zg_tenant_can_write(tenant_id) OR zg_is_admin());

REVOKE ALL ON context_efficiency_events FROM PUBLIC;
GRANT SELECT, INSERT ON context_efficiency_events TO zg_api, zg_worker, zg_admin;
GRANT DELETE ON context_efficiency_events TO zg_admin;

-- Tier 1 rule rail (ADR-0006 LFC-5 decision 2): index recall adds up to 3 of
-- the tenant's own Tier 0/1 notes that match the query. This partial index
-- lets that lookup read only rule notes instead of the whole tenant.
CREATE INDEX idx_atomic_notes_rule_rail
  ON atomic_notes (tenant_id)
  WHERE status = 'active' AND effective_tier <= 1;
