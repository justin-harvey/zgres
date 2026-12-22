# Handoff 2026-12-21: SME router confidence gate on cosine (BACKLOG P2 6)

**State:** branch `p2-6-sme-gate-range` off `main` @ `cee565b`, pushed to origin, **not merged** (decision 16: it changes which channel questions the router answers). Migration **0040** (behaviour change, on by default). Gates: typecheck, lint 0 errors, 198/198 unit, 165/165 DB on a fresh scratch database.

**The problem:** `zg_sme_match_memory` ranks by `final_score` = cosine x ring multiplier (1.5 core, 1.2 connective) x importance multiplier (up to 1.30), range 0 to 1.95, and the Flow B gate compared that with 0.85. A core note passed at cosine 0.57.

**What landed:**
- `db/migrations/0040_sme_gate_cosine.sql`: `sme_gate_min_cosine` 0.70 in `system_config`, on the ADR-0001 D27 allow-list [0, 1]; comment on `zg_sme_match_memory` saying `final_score` is the rank score only.
- `packages/sme/src/router.ts`: `evaluateConfidenceGate` compares `top.cosine_similarity` (and the 0.8 x threshold secondary cut); `topScore` is that cosine; `DEFAULT_CONFIDENCE_THRESHOLD` 0.7; `MAX_FINAL_SCORE` 1.95; `readGateMinCosine(db)`; `routeDirectQuery` reads the key in its match transaction unless `confidenceThreshold` is passed.
- `bench/sme-gate.ts` (`pnpm bench:sme-gate`): demo corpus + 3 locked rules, 30 answerable + 24 near-miss questions, AUC and threshold sweep for cosine, `final_score` and `final_score / 1.95`.
- Tests: `packages/sme/test/sme.test.ts` (a 0.945 blend at cosine 0.60 now escalates), `db/tests/sme_gate.test.ts` (tenant override above/below the measured cosine escalates/answers, tenant B untouched, explicit threshold wins, bounds).
- Docs: ADR-0003 D9, `docs/bench/M8.md` 5, raw `docs/bench/M8-sme-gate-qwen3.json` and `-stub.json`, BACKLOG P2 6 + decision 16 + P4 follow-ups; `scripts/seed-demo.ts` comments.

**Findings (Qwen3-Embedding-0.6B):** cosine AUC 0.927 vs 0.755 (normalising does not change the order). Old gate: 25/26 answerable answered, 15/28 out-of-memory answered. New gate at 0.70: 20/26 and 2/28. Sweep: 0.68 -> 21/3, 0.72 -> 19/0. Stub embedder: both gates escalate nearly all (stub cosines are low); DB tests unaffected.

**Gotchas:** the bench creates its own tenant on whatever `DATABASE_URL` points at; use a scratch DB (`docker exec zgres-zettel-db-1 psql -U postgres -c "CREATE DATABASE zg_smegate"`, then `pnpm db:migrate`). `human_verified` cannot be set by SQL outside a human admin session (trigger), and the bench does not need it. Telemetry `sme_query_events.top_similarity` now holds the cosine (it held the rank score, up to ~1.27).

**Needs Justin:** decision 16 (merge, at 0.70?). After merge, P0 migrations go to 0040.

**Next agent-doable:** D30 follow-up (a) anchor-side precision with its own flat A/B; P2 6 follow-ups (graph-seed rule on rank score, ring order picking a broad core note over the right connective one); P2 7 / 8 calibration with a labelled set in the style of `bench/sme-gate.ts`.
