-- M8: anchor-side similarity gate (ADR-0001 D31, BACKLOG D30 follow-up a).
--
-- After D30 the weak anchors were the main precision loss on a dense graph:
-- hybrid search always returns RECALL_ANCHORS notes, and on MuSiQue the third
-- is most often a distractor well under the other two, which both enters the
-- context and seeds a walk.
--
-- Recall now drops an anchor whose cosine to the query is under
-- recall_anchor_min_sim_ratio times the strongest anchor's, BEFORE the walk,
-- so a dropped anchor neither seeds the walk nor lowers the D30 floor.
--
--   * Never dropped: the RRF top anchor; anchors with no cosine (lexical-only
--     matches such as identifiers); Tier 0/1 anchors; and an anchor joined to
--     a kept one by an edge in either direction (any type but superseded_by).
--     The walk follows edges one way and ingest points them from the newer
--     note to the older, so the second note of a chain is often a weak
--     anchor the strong one cannot walk to; a contradicts edge must keep both
--     sides in the subgraph. Only an unlinked weak anchor (a distractor) goes.
--   * Every recall with fewer than two anchor cosines is unchanged
--     (lexical-only recall, one-note lookups).
--   * Output gate rules still load for every anchor found, dropped ones
--     included, so the post-check is never weaker.
--   * Trimming the output only, after the walk, cut built-in chain recall
--     from 1.0 to 0.70 and was rejected (M8.md 1f).
--   * On by default at 0.9 (M8.md 1f): MuSiQue entity graphs +4.7%..+11.6%
--     -> +15.6%..+24.8% against flat RAG (held-out included), oracle
--     +30%..+53% -> +50%..+74%, built-in chains F1 0.777 -> 0.945 at recall
--     1.0, bench:tokens PASS, bench:recall-live 8/10. 0 restores the 0040
--     recall exactly, for the install or per tenant (pnpm zg config set
--     <tenant> recall_anchor_min_sim_ratio 0 ..., D27).
--
-- Recall reads the key through zg_config_num (tenant override first).

INSERT INTO system_config (key, value_numeric, description) VALUES
  ('recall_anchor_min_sim_ratio', 0.9,
   'Recall drops anchors whose query cosine is under this times the strongest anchor''s, before the walk; 0 = off (ADR-0001 D31).');

INSERT INTO tenant_config_keys (key, min_value, max_value, integer_only) VALUES
  ('recall_anchor_min_sim_ratio', 0, 1, FALSE);
