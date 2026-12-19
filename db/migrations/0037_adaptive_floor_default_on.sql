-- M8: the adaptive ring edge floor is on by default (ADR-0001 D28 amended,
-- Justin's decision, 2026-12-18).
--
-- 0036 shipped ring_floor_adaptive = 0. On real models the fixed 0.40 floor
-- froze the rings (M8.md 2b, 2c); the adaptive floor moved 7 notes in 8
-- cycles (2d). A tenant with fewer than ring_floor_min_sample (20) linking
-- edges still gets the fixed floor, and an owner can turn it off per tenant
-- (pnpm zg config set <tenant> ring_floor_adaptive 0 ...).
--
-- Only the shipped default moves: a deployment that set the value keeps it.

UPDATE system_config
SET value_numeric = 1,
    description = 'Adaptive ring edge floor: 1 (default) follows the tenant''s edge-weight percentile, 0 uses ring_edge_floor_weight (ADR-0001 D28).',
    updated_at = clock_timestamp()
WHERE key = 'ring_floor_adaptive' AND value_numeric = 0;
