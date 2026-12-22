-- M8: query-similarity gate on walked notes (ADR-0001 D30, BACKLOG P1 5).
--
-- On a dense automatic graph the weighted walk returns far more notes than a
-- multi-hop question needs (MuSiQue entity edges, out-degree 2.4: 8 to 17
-- notes where 2 to 4 are needed; Graph F1 -9% to -17% at 2x2 and -36% to
-- -37% at the 3x3 default against flat RAG, M8.md 1e). The fork cap bounds
-- how many notes the walk reaches, not whether they are on topic.
--
-- Recall now drops a walked note (depth >= 1) whose cosine to the query is
-- under recall_walk_min_sim_ratio times the weakest anchor's cosine, but only
-- where a seed's walk forked (more than one walked note at the same depth
-- under the same seed). A seed's single note at a depth is one step of a
-- chain, and on a clean graph those bridge notes are often far from the
-- question, so they are left alone. Recalls with fewer than two anchor
-- cosines (one-note lookups) are never gated.
--
--   * Anchors are never gated. Exempt walked notes: reached over a
--     contradicts edge, Tier 0/1, no embedding; and every recall without a
--     query vector (lexical-only recall is unchanged).
--   * Output gate rules are still loaded for every note the walk reached,
--     gated ones included, so the post-check is never weaker.
--   * On by default at 0.9: MuSiQue entity graphs -5%..-34% -> +3.5%..+12.0%,
--     oracle +47% -> +52%, built-in chains and recall-live unchanged
--     (M8.md 1e). 0 restores the 0038 recall
--     exactly, for the install or per tenant (pnpm zg config set <tenant>
--     recall_walk_min_sim_ratio 0 ..., D27).
--
-- Recall reads the key through zg_config_num (tenant override first).

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('recall_walk_min_sim_ratio', 0.9,
   'Where a seed''s recall walk forks, walked notes need a query cosine of at least this times the weakest anchor''s; 0 = off (ADR-0001 D30).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('recall_walk_min_sim_ratio', 0, 1, FALSE);
