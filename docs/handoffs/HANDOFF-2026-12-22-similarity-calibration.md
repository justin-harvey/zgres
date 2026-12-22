# HANDOFF 2026-12-22: similarity gate calibration (BACKLOG P2 7 / 8)

**Branch:** `p2-7-8-calibration`, pushed, NOT merged (decision 19 in BACKLOG P3; decision 18 is the open default). Base `main` @ `affc7ac`. Independent of `p0-2-netlify-routes` (P0 2, also pushed and waiting); the second merge has a one-line BACKLOG.md conflict on the "Start here" bullet.

**What changed**
- `db/migrations/0042_similarity_calibration.sql`: `sme_cleanup_dedupe_distance` 0.14 and `recall_min_similarity` 0.45, both on the D27 per-tenant allow-list [0, 1].
- `packages/sme/src/compaction.ts`: `DEFAULT_DEDUPE_DISTANCE` 0.33 -> 0.14, read from the key in the load transaction (`dedupeDistance` option still wins). `detectClusterContradiction` = negation, or a number swap (each note states a number the other lacks), used in the three no-teacher cluster paths.
- `packages/store/src/recall.ts`: `hybridSearch` and `ruleRailSearch` read `recall_min_similarity` in the same statement (`coalesce(explicit, (SELECT zg_config_num(...)))`); the `minSimilarity` option still wins.
- `bench/likeness-calibration.ts` rewritten: A clean-up clustering, B ingest likeness gate, C recall floor; `--json`. Labelled set `bench/data/likeness-pairs.ts`.
- Tests: `packages/sme/test/compaction.test.ts` (swap check), `db/tests/similarity_calibration.test.ts` (3: install values, clean-up override, recall-floor override).
- Docs: ADR-0001 D32, M8.md 6, raw `docs/bench/M8-similarity-calibration-qwen3.json`.

**Results (Qwen3-Embedding-0.6B):**
- Clean-up, 44 demo notes: 0.33 merged 12 into another fact; 0.14 + swap check merges 0 wrongly, still merges both corpus near-duplicates.
- Clean-up, full pool (108 notes): right merges 27 of 36, wrong merges 4 (all contradictions changing a name, city, plan list or a both-negated rule; a teacher's job). Old 0.33 + negation only: 17 right, 46 wrong.
- Ingest gate today (floor 0.50, threshold 0.33): diverts 50% of same-topic new facts and 36% of nearest other notes from core. Threshold 0.65: 0% and 0%, still reinforces 32 of 34 restatements. Number-changed contradictions are always "duplicates" by cosine (median 0.988).
- Recall floor: relevant pairs 0.552 to 0.913, off-domain at most 0.360; 0.45 kept.

**Gates:** typecheck, lint 0 errors, 203/203 unit, 172/172 DB (fresh scratch database at 0042). `bench:tokens` PASS (stub 94.3%, unchanged).

**Dead ends (recorded so nobody retries them):**
- One-way numeric conflict in the cluster path: it broke the SME-4 fixture ("(chat note 3)" duplicates) and would turn any restatement with a ticket id or date into a conflict card. The swap check gives the same numbers on the labelled set without that.
- Raising the likeness floor: floor and threshold are one knob (any floor 0.50 to 0.80 reaches the same separation with its own threshold; 0.85 is worse), so the floor stays a constant.

**Needs Justin:** decision 19 (merge), decision 18 (`core_likeness_threshold` default, tied to the constitution's 33% text and the promotion novelty bar), then dev DB + demo Supabase to 0042 (OK + token).
