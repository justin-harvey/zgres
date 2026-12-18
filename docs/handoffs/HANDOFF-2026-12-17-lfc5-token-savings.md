# Handoff: LFC-5 token-savings bench and context-efficiency telemetry (2026-12-17)

Branch `lfc-5-token-savings`, stacked on `lfc-4-external-hydration` (@ `e1c02a6`). LFC-4 is not merged yet either. Neither is merged; both await Justin's review. Merge LFC-4 first, then LFC-5.

## What landed

- **Bench, `bench/token-savings.ts` (`pnpm bench:tokens`).**
  - Builds its own database `zg_token_bench` and projects the LFC-3 refund fixture into it.
  - Ingests 15 local notes: 4 Tier 1 rules, a contradicting pair and an ambiguous hub.
  - Starts a mock upstream MCP server, then runs 24 mixed queries through four methods: `raw_graph` (gated), `raw_topk`, `zg_full` and `lfc`.
  - Scores input tokens as wire JSON, Tier 1 rule accuracy and F1, and evidence coverage.
  - Runs N reinforcement and sleep cycles for ring compression and reads the new telemetry endpoint.
  - Exits 1 if the gate fails. CI runs it in stub mode after `test:db` and uploads the JSON report.
- **Core, `packages/core/src/token-savings.ts`.** `percentile` (nearest rank), `distribution`, `reduction`, `wireTokens`, `scoreRules`, `TOKEN_SAVINGS_TARGETS`. Unit tests in `packages/core/test/token-savings.test.ts`.
- **Tier 1 rule rail** (found by the bench; ADR-0006 LFC-5 decision 2).
  - Index recall adds up to 3 of the caller's own Tier 0/1 notes that match the query and that the walk missed.
  - They sit right after the anchors and are flagged `rule_rail: true`; `traversal_trace.rule_rail` counts them.
  - Code is in `packages/store/src/recall.ts`: `ruleRailSearch`, `withRuleRail` and `RecallParams.ruleRail`. The API sets `ruleRail` for `fidelity: "index"` only.
- **Migration `0032_lfc5_context_efficiency.sql`.** Adds the `context_efficiency_events` table (token counts only, RLS) and the `idx_atomic_notes_rule_rail` partial index.
- **Store, `packages/store/src/context-efficiency.ts`.** `recordContextEfficiency` (best effort, async commit) and `contextEfficiencySummary`.
- **API.**
  - Recall records telemetry at every `complete`, including the paused clarification step.
  - Hydrate records always; external hydrate records only when an upstream call was made. Nothing is recorded in read-only mode.
  - New route `GET /v1/metrics/context-efficiency?days=1..90`.
- **Tests.**
  - Exit test `db/tests/lfc5_context_efficiency.test.ts` covers rows, the endpoint, the index-only rail, no stored text, 400/401 responses, RLS and read-only mode.
  - `db/tests/cc2_setup_escalation.test.ts` now queues its single-client transactions. The new post-`complete` telemetry write raced the background shadow job on one pg client; production uses a pool, so this only affected the test.

## Results (`docs/bench/LFC.md`)

| | stub (CI) | Qwen3-Embedding |
|---|---:|---:|
| lfc reduction vs raw_graph | 92.4% | 90.9% |
| lfc p50 / p95 input tokens | 1,078 / 3,016 | 1,318 / 3,084 |
| raw_graph p50 | 16,517 | 16,517 |
| Tier 1 accuracy, raw_graph vs lfc | 1.0 vs 1.0 | 1.0 vs 1.0 |
| evidence coverage, lfc | 22/23 | 23/23 |
| upstream calls (all procedural) | 8 | 8 |
| core after cycles | 9/46 notes, 4.76x | 9/46 notes, 4.76x |

Without the rail, Tier 1 accuracy was 0.75.

## Decisions

ADR-0006 "LFC-5 implementation decisions" 1-8. Read these first:

- **2. The rule rail.** It applies to index fidelity only, and costs about 13% more tokens and low rule precision.
- **3. Accuracy is measured per query.** The gate is per-query rule accuracy; F1 is reported alongside.
- **5. The endpoint measures against the local full context.** Only the bench knows the raw upstream size.
- **8. The `max_hops` hint rule is left unchanged.** Changing it needs Justin's decision.

## Verification

- `tsc -b` clean. `biome check` clean on every new or changed file. Repo-wide lint still shows only the 5 pre-existing errors (mockups and `demo-replay.json`).
- Unit tests: 169/169.
- DB tests: 143/144 on dev `zettel_gres`, now at `0032`. The one failure is the known `governance.test.ts` pollution. The LFC-5 exit test passed 10 of 10 repeated runs.
- Bench gate: PASS in stub mode (about 6 s) and with Qwen3 on CPU.

## Follow-ups

See BACKLOG LFC-5 follow-ups (a) to (g). The most important:

- **(a)** Decide on the `max_hops` hint rule. The hint rate is 0.92 to 0.96 on chained process graphs.
- **(b)** The index wire is about 2-3x the index's own `estimated_tokens`. Consider a lower default index budget.
- **(f)** The demo needs migration 0032, and its Netlify function needs to route the new endpoint.
