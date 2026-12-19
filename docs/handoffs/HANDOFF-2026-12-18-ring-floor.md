# Handoff 2026-12-18: ring calibration, per-tenant config, adaptive ring floor

Branch `m8-smollm3-ring-calibration` (worktree `/home/nah/zgres-rings`) merged to `main` as `8843bb0` and pushed. Only `BACKLOG.md` conflicted (with the MuSiQue merge); both sides were kept.

## What shipped

1. **Ring calibration bench** (`bench/ring-calibration.ts`, `pnpm bench:rings`): real ingest, a skewed recall mix, touch worker, contradictions + rings jobs, snapshot replay sweep. Evidence `docs/bench/M8.md` 2b to 2d. Flags: `--cycles`, `--json`, `--floor`, `--no-sweep`, `--fixed` (forces the fixed edge floor; the adaptive floor is the default).
2. **0034, ADR-0001 D26:** `ingest_edge_min_similarity` 0.60 -> 0.48 (Qwen3 chain links sit at 0.48 to 0.69). 20 ingest edges instead of 1 on the bench corpus.
3. **0035, D27, per-tenant config overrides:** `tenant_config_keys` (allow-list with bounds) + `tenant_config_overrides` (human-admin only, never the system tenant; a trigger enforces bounds and writes a `governance_audit_log` row for every insert, update and delete, direct DML included). `zg_config_num` reads the session tenant's override first. CLI: `pnpm zg config show|set|reset <tenant> ...`. Sleep runs record ring values in `stats.rings.config`.
4. **0036 + 0037, D28, adaptive ring edge floor, ON by default:** `zg_ring_floor(p_run)` targets the p75 of the tenant's active linking-edge weights, clamped to [`ring_floor_min`, `ring_floor_max`] (0.20, 0.50), moving at most `ring_floor_max_step` (0.05) per run from the last non-dry run's floor; fixed `ring_edge_floor_weight` under `ring_floor_min_sample` (20) edges or inverted install bounds. All six keys are per-tenant overridable. `zg_sleep_rings` records `stats.rings.floor`. CLI: `pnpm zg rings floor <tenant>` previews. 0037 flips the default only where it still holds the shipped 0.
5. **Docs:** ADR-0001 D26 to D28, runbook `docs/runbooks/sleep-cycle-tenant-onboarding.md` Step 11, M8.md 2b to 2d with raw JSON (`docs/bench/M8-rings-*.json`).

## Evidence (Qwen3-Embedding + SmolLM3, 26-note corpus, 8 cycles)

| | Fixed floor 0.40 | Adaptive (D28) |
|---|---|---|
| Exterior -> connective | 0 | 7 (4 needed, 3 distractors) |
| Core | 0 | 0 |
| Floor by cycle | 0.40 | 0.35, 0.30, 0.2671, then 0.2654 |

## Gates (merged tree `8843bb0`)

`pnpm typecheck`, `pnpm lint` (0 errors), `pnpm test` 184/184, `pnpm test:db` 156/156 on a fresh database.

## Gotchas found

- `INSERT ... ON CONFLICT DO UPDATE` fires the BEFORE INSERT trigger even when the row exists, so an audit trigger writes a spurious insert row. Use explicit UPDATE / INSERT.
- DB tests run against a fresh scratch database: create it, `pnpm db:migrate`, then `pnpm test:db` with `DATABASE_URL` pointing at it (credentials in `~/zgres/deploy/.env`, port 55432).

## Next (in `BACKLOG.md`, NEXT SESSION PICKUP, "TODO after the ring merge")

1. Migrate the local dev DB `zettel_gres` (not at 0034 yet) and the demo Supabase (at 0024) to 0037, with Justin's OK; the demo needs a management-API token.
2. Core under SmolLM3 is empty because promotion is citation-gated; try counting notes on the cited answer's walk path as a weaker citation signal, then re-run `bench:rings` watching core precision.
3. Re-check the adaptive floor and `ring_floor_min_sample` 20 on the MuSiQue set before `v1.0.0`.
