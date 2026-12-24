# HANDOFF 2026-12-22: SME graph seeds on cosine (BACKLOG P2 6 follow-up a)

**Branch:** `p2-6a-seed-cosine`, merged to `main` as `2ab841d` on 2026-12-23 (decision 20: Justin chose 0.70). Base `main` @ `215ddef` (P0 2 and P2 7 / 8 merged earlier the same day, demo deployed).

**What changed**
- `db/migrations/0043_sme_graph_seed_cosine.sql`: `sme_graph_seed_min_cosine` 0.70, on the D27 per-tenant allow-list [0, 1].
- `packages/sme/src/router.ts`: `selectGraphSeeds(matches, minCosine)` = top match plus matches with cosine >= the floor, rank order, at most `MAX_GRAPH_SEEDS` (5). `readGraphSeedMinCosine` reads the key in the match transaction; `RouterDeps.graphSeedThreshold` still wins, now on the cosine scale. `DEFAULT_GRAPH_SEED_THRESHOLD` 0.75 (rank score) -> 0.70 (cosine). No threshold reads `final_score` now.
- `bench/sme-gate.ts --seed-sweep`: records the corpus conflict (30 day trial wiki page `contradicts` the 14 day trial note, what clean-up flags), replays the 20 answerable questions with a right top match under the old rule, cosine 0.50 to 0.80, and top-only. Reports seeds, walked notes, answered, conflict escalations, labelled notes reached. `legacySeeds` keeps the old rule for comparison.
- Tests: `db/tests/sme_graph_seed.test.ts` (2: a 0.55 core note with a conflict no longer escalates the answer at 0.70, a tenant at 0.50 brings it back, explicit threshold wins; bounds), 2 unit tests in `packages/sme/test/sme.test.ts`.
- Docs: ADR-0003 D10 (D9 "Open" points to it), M8.md 5b, raw `docs/bench/M8-sme-graph-seed-qwen3.json`.

**Results (Qwen3-Embedding-0.6B, three fresh databases, identical):**
- Old rule: 2.46 seeds per question, 2 of 20 cleanly answerable questions wrongly escalated on the trial conflict ("How much does the Team plan cost?", "Can support open a customer's workspace?"), 33 / 35 labelled notes reached.
- Cosine 0.70: 1.42 seeds, 0 wrong escalations, trial question still escalates, 33 / 35 reached. 0.65 leaves 1 wrong; 0.75 and above lose labelled notes (31, 29).

**Finding:** the demo corpus links are all `depends_on` / `extends` / `topical_association`, and the gate only adds walked notes over `supports` / `refines`, so on the demo the walk never adds answer content; only conflict escalation moves. New P4 item (a2): a bench corpus with extractor-style `supports` / `refines` links.

**Gates:** typecheck, lint 0 errors, 207/207 unit, 174/174 DB (fresh scratch database at 0043), `bench:tokens` PASS (stub 94.3%, unchanged).

**Needs Justin:** decision 20 resolved (merged at 0.70). The database migrations (dev DB `zettel_gres` and demo Supabase, both at 0041) go to 0043 instead of 0042, in one pass (OK + a fresh management token, P0 1 pattern). Decision 18 still open.
