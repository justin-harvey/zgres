# Handoff 2026-12-21: query-similarity gate on forked walks (BACKLOG P1 5)

**State:** branch `p1-5-walk-similarity-gate`, not merged, not pushed. Migration **0039** (behaviour change, on by default). Gates: typecheck, lint 0 errors, 197/197 unit, 163/163 DB on a fresh scratch database.

**What landed:**
- `packages/core/src/recall.ts`: `TRAVERSAL_WALK_MIN_SIM_RATIO` (0.9), `WALK_GATE_MIN_ANCHORS` (2), `walkGateKeeps` (pure rule).
- `packages/store/src/recall.ts`: `gateWalked` after `traverse()` in `recall()`; reads `recall_walk_min_sim_ratio` through `zg_config_num` (tenant override first); output gate rules still load for every reached note; `trace.walk_gated`; `RecallParams.walkMinSimRatio` (bench/tuning override).
- `db/migrations/0039_walk_similarity_gate.sql`: install value 0.9, D27 allow-list [0, 1].
- `bench/multihop-eval.ts`: `--walk-ratio`, `--offset` (held-out MuSiQue sets, via `bench/musique-loader.ts`), `--max-out-degree`, `--max-entity-df`, `ANALYZE` after seeding, `walk_gated` per query.
- Tests: `packages/core/test/walk-gate.test.ts` (7), `db/tests/walk_gate.test.ts` (fork gated, contradicts/Tier 1/one-anchor/chain exempt, tenant override 0).
- Docs: ADR-0001 D30, `docs/bench/M8.md` 1e, raw `docs/bench/M8-multihop-d30-musique-qwen3.json`, BACKLOG P1 5 done + D30 follow-ups.

**The rule:** where a seed's walk forks (more than one walked note at one depth under one seed), a walked note needs a query cosine >= 0.9 x the weakest anchor's. Chain steps, `contradicts` neighbours, Tier 0/1, one-anchor lookups and lexical-only recall are never gated.

**Findings (fresh DB per run, Qwen3, 60 MuSiQue questions, held-out = questions 21 to 80):**
- Entity graph, relative F1 lift vs flat: 2x2 -10.8% -> +6.5%, 3x3 -34.4% -> +4.6%; held-out -5.2% -> +12.0%, -24.9% -> +7.8%. Graph returns 5.4 to 7.0 notes instead of 8 to 17. Recall 0.74 -> 0.63 at 3x3 (flat 0.42).
- Oracle graph +47.1% -> +52.4% (held-out +28.8% -> +30.2%).
- Built-in chains (recall 1.0 both ways), recall-live (8/10 both ways), `bench:tokens` stub (93.8%, Tier 1 1.0, 23/23, PASS) and Qwen3 (92.1%, Tier 1 1.0, PASS): unchanged or better. Qwen3 LFC evidence is 22/23, as on 2026-12-18: a lexical-rank miss that predates D30 (BACKLOG P5).
- Per-depth fork counting (instead of per seed) gave +4 to +9 more points on the dense graph but cut the true bridge of two built-in 3-hop chains; rejected as default, recorded as an option.
- Narrower entity linking (P1 5 b) does not help: out-degree or df cap 4 leaves the ungated run at -33%.
- `ANALYZE` after seeding (P1 5 c) changes flat F1 by up to 0.02: the planner switches to the HNSW index.

**Gotchas:** flat F1 moves 0.01 to 0.02 between fresh databases with identical data, so lift differences under ~2 points are noise; a scratch DB reused across runs accumulates other tenants' notes in the shared HNSW index and drifts more, so recreate it per run. `bench:tokens` builds its own `zg_token_bench` database at the latest migration, so it cannot be A/B'd by toggling `system_config` elsewhere; compare against the recorded run.

**Needs Justin:** OK to merge a default-on recall change (0 per tenant or install-wide restores the old recall). Migrating dev/demo databases is still P0 and now goes to 0039.

**Next agent-doable:** D30 follow-ups (a) anchor-side precision with its own flat A/B, or BACKLOG P2 6 (SME router `final_score` range).
