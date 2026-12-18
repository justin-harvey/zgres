-- M8: provisional ingest edges at cosine >= 0.48 (ADR-0001 D26, Justin's
-- decision, 2026-12-18).
--
-- On Qwen3-Embedding-0.6B the true links between notes sit at cosine 0.48 to
-- 0.69 (docs/bench/M8.md 2b), so the 0.60 default from 0009 created 1 edge
-- for 26 notes: the walk rarely ran and the ring floor (0016, D21) could not
-- be met. 0.48 keeps all five chain links of the recall-live corpus.
--
-- Only the shipped default moves: a deployment that tuned the value keeps it.

UPDATE system_config
SET value_numeric = 0.48,
    description = 'Raw cosine a neighbour needs before a provisional edge is created (0.48 calibrated on Qwen3-Embedding-0.6B, ADR-0001 D26).',
    updated_at = clock_timestamp()
WHERE key = 'ingest_edge_min_similarity' AND value_numeric = 0.60;
