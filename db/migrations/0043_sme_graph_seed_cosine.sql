-- P2 6 follow-up (a): the SME router's graph-seed rule reads cosine
-- (BACKLOG P4, ADR-0003 D10, M8.md 5b).
--
-- routeDirectQuery walks 1-2 hops over memory_edges from the top match plus
-- up to four more seeds. The walk decides which supports / refines neighbours
-- join the answer and whether a `contradicts` edge escalates the question.
-- Until now a match seeded at final_score >= 0.75: the rank score (cosine x
-- ring 1.0 / 1.2 / 1.5 x importance up to 1.30, ADR-0003 D9), so a core note
-- seeded at cosine 0.50 and an exterior note needed 0.75. The seed rule now
-- compares each match's cosine with sme_graph_seed_min_cosine, the same
-- scale as the answer gate (sme_gate_min_cosine 0.70, migration 0040).
--
-- Calibrated with `bench:sme-gate --seed-sweep` (Qwen3-Embedding-0.6B, demo
-- corpus, the 30 day trial wiki page recorded as contradicting the 14 day
-- trial note, 20 answerable questions with the right top match; two fresh
-- databases, identical results):
--
--   rule                 seeds  answered  conflict-escalated  labelled reached
--   final_score >= 0.75   2.46        18   3 (2 wrong)         33/35
--   cosine >= 0.60        2.15        18   3 (2 wrong)         33/35
--   cosine >= 0.65        1.69        19   2 (1 wrong)         33/35
--   cosine >= 0.70        1.42        19   1 (the trial)       33/35
--   cosine >= 0.75        1.12        19   1                   31/35
--   top match only        1.00        19   1                   29/35
--
-- 0.70 stops the two wrong escalations ("How much does the Team plan cost?"
-- and "Can support open a customer's workspace?" seeded a loosely related core
-- note whose walk reached the trial conflict), still escalates the trial
-- question, and reaches the same labelled notes as the old rule. A seed now
-- has to be as close to the question as the gate asks of the answer.

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('sme_graph_seed_min_cosine', 0.70,
   'SME router: matches below rank 1 seed the 1-2 hop edge walk only at this cosine or more (ADR-0003 D10).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('sme_graph_seed_min_cosine', 0, 1, FALSE);
