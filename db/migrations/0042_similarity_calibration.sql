-- M8: similarity gate calibration (BACKLOG P2 7 / 8, ADR-0001 D32, M8.md 6).
--
-- Calibrated on a labelled set over the demo corpus with Qwen3-Embedding-0.6B
-- (bench/likeness-calibration.ts, bench/data/likeness-pairs.ts): 44 demo
-- notes plus 32 restatements, 16 contradictions and 16 same-topic new facts;
-- 30 answerable, 24 near-miss and 12 off-domain questions.
--
--   * sme_cleanup_dedupe_distance 0.14 (was the doc 06 constant 0.33): the
--     Flow D perimeter-vs-perimeter clustering gate, in cosine distance.
--     Same-fact pairs sit at 0.009 to 0.199, the nearest same-topic new fact
--     at 0.147 to 0.149 (run to run), the nearest different demo note at
--     0.172. 0.33 merged 12 of the 44 demo notes into another fact; 0.14
--     merges 27 of 36 same-fact pairs and loses no new fact.
--     With no teacher, the cluster path now also treats a number swap (each
--     note states a number the other does not) as a contradiction; it checked
--     negation only. A restatement that only adds a number, such as a ticket
--     id, still merges. At 0.14 merged contradictions fall from 16 to 4. The
--     4 left change a name, a city or a plan list, or flip a rule both sides
--     negate: no cosine gate can catch those (a contradiction sits a median
--     0.012 from its note), a teacher can. runSmeCompaction's dedupeDistance
--     option still wins over the key.
--   * recall_min_similarity 0.45 (unchanged, was the RECALL_MIN_SIMILARITY
--     constant, ADR-0001 D15). Relevant question/note pairs 0.552 to 0.913,
--     off-domain questions at most 0.360, so 0.45 sits mid-gap. A key now,
--     per tenant (D27), because the gap moves with the embedder. Recall's
--     semantic side and the LFC-5 rule rail read it.
--
-- Not changed: the doc 02 likeness cosine floor 0.50. Any floor from 0.50 to
-- 0.80 reaches the same separation with its own threshold, so it stays a
-- constant and the threshold is the knob. core_likeness_threshold
-- 0.33 diverts 50% of same-topic new facts from core (0.65 would divert none
-- and keep 32 of 34 restatements); it is also the constitution's "33%
-- calibrated likeness ceiling" and sets the ring-promotion novelty bar, so the
-- default is BACKLOG decision 18, not this migration.

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('sme_cleanup_dedupe_distance', 0.14,
   'Clean-up (Flow D) clusters perimeter notes within this cosine distance and merges them (ADR-0001 D32).'),
  ('recall_min_similarity', 0.45,
   'Recall counts a vector hit only at this raw cosine or more (ADR-0001 D15, D32).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('sme_cleanup_dedupe_distance', 0, 1, FALSE),
  ('recall_min_similarity', 0, 1, FALSE);
