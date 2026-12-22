# HANDOFF 2026-12-22: anchor-side similarity gate (D30 follow-up a)

**Branch:** `d30a-anchor-gate`, pushed, NOT merged (decision 17 in BACKLOG P3). Base `main` @ `9ade54e`.

**What changed**
- `db/migrations/0041_anchor_similarity_gate.sql`: `recall_anchor_min_sim_ratio` 0.9, D27 per-tenant allow-list [0, 1].
- `packages/core/src/recall.ts`: `RECALL_ANCHOR_MIN_SIM_RATIO`, `anchorGateKeeps` (pure cosine rule).
- `packages/store/src/recall.ts`: `gateAnchors` runs between `hybridSearch` and `traverse`. It applies the Tier 0/1 and linked-anchor exemptions and loads gate rules for dropped anchors. Also `trace.anchors_gated` and the `anchorMinSimRatio` override.
- `bench/multihop-eval.ts`: `--anchor-ratio`, plus `flat_trim_f1` / `flat_trim_recall` / `relative_f1_lift_vs_flat_trim_pct`, the flat baseline given the same trim.
- Tests: `packages/core/test/anchor-gate.test.ts` (4), `db/tests/anchor_gate.test.ts` (4).
- Docs: ADR-0001 D31, M8.md 1f, raw `docs/bench/M8-anchor-gate-d31-qwen3.json`.

**The rule.** Before the walk, drop an anchor whose query cosine is under 0.9 x the strongest anchor cosine. Kept regardless: the RRF top, lexical-only anchors, Tier 0/1 anchors, and anchors linked to a kept anchor by any edge (either direction, not `superseded_by`). Recalls with fewer than two anchor cosines are unchanged.

**Results (relative lift over flat RAG, off -> D31):**
- Entity 2x2: +6.0% -> +24.8%.
- Entity 3x3: +4.7% -> +15.6%.
- Held-out: +11.6% -> +22.7% (2x2) and +9.3% -> +18.7% (3x3).
- Oracle: +53% -> +74%, held-out +30% -> +50%.
- Built-in chains: F1 0.777 -> 0.945 at recall 1.0.

Against a flat baseline given the same trim, the dense graph leads by only +3% to +10%; curated graphs keep +33% to +57%.

**Gates:** typecheck, lint 0 errors, 202/202 unit, 169/169 DB. `bench:tokens` PASS (stub 94.3%, Qwen3 93.5%). `bench:recall-live` 8/10 with the gate off; with it on, 7/10 in three runs and 8/10 in one. The difference arises before the gate: replaying the question on the same database at 0 and 0.9 gives identical results (M8.md 1f).

**Dead ends (recorded so nobody retries them):**
- Output-only trim after the walk: built-in recall dropped 1.0 -> 0.70.
- Pre-walk trim without the link exemption: lost an LFC-4 contradiction and recall-live chain partners, because ingest edges point newer -> older and the walk follows edges one way only.

**Needs Justin:** decision 17 (merge at 0.9, or merge off), P0 migrations (now 0040, or 0041 after a merge), decisions 14 and 15.

**Next agent-doable:** P2 7 / 8 calibration, P2 6 follow-ups, D31 follow-ups (P4). The next D31 knob is a weight floor on the linking edge.
