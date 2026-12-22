-- P2 6: the SME router's confidence gate reads a bounded score
-- (ADR-0003 D9, BACKLOG P2 6).
--
-- zg_sme_match_memory (0021) ranks by
--   final_score = cosine x ring multiplier (core 1.5, connective 1.2, else 1)
--                 x importance multiplier (1 to 1.30, ADR-0003 D7)
-- so final_score runs from 0 to 1.95 and the doc 06 Flow B gate
-- ("top score exceeds 0.85") had no fixed meaning: a core note passed at
-- cosine 0.57, an exterior one would need 0.85. On the demo corpus with
-- Qwen3-Embedding-0.6B (bench/sme-gate.ts, docs/bench/M8.md 5) the router
-- answered 15 of 28 questions that memory does not cover (AUC 0.76).
--
-- The gate now reads the top match's cosine similarity, in [0, 1]. The ring
-- still decides the order of the matches and the perimeter_only rule;
-- final_score stays the rank score and is no longer compared with the
-- threshold. Cosine on the same set: AUC 0.93; at 0.70 the router answers
-- 20 of 26 answerable questions (25 of 26 before) and 2 of 28 it should
-- escalate (15 of 28 before).
--
-- The value depends on the embedder (cosines of a given model sit in their
-- own band), so it is a per-tenant key (ADR-0001 D27): pnpm zg config set <tenant>
-- sme_gate_min_cosine <v> --reason "..." --actor <you> --yes. An explicit
-- confidenceThreshold passed to the router (server option) still wins.

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('sme_gate_min_cosine', 0.70,
   'SME router confidence gate: the top match needs at least this cosine similarity to the question, else the question escalates (ADR-0003 D9).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('sme_gate_min_cosine', 0, 1, FALSE);

COMMENT ON FUNCTION zg_sme_match_memory(vector(1024), int, double precision) IS
  'SME ring-weighted search. final_score (0 to 1.95) is the rank score only; the confidence gate reads cosine_similarity against sme_gate_min_cosine (0040, ADR-0003 D9).';
