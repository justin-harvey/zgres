# Handoff 2026-12-19: backlog in priority order

**State:** `main` @ `9e47a07` (pushed, clean, gates green: typecheck, lint, 185/185 unit, 156/156 DB, `bench:tokens` 92.9% stub / 91.0% Qwen3).

**Last session:** verified and fixed LFC-5 follow-up (a). The first `max_hops` cut (`c6e7ba5`) changed nothing on the bench because every procedural projected card is lossy by construction; `9e47a07` switches the frontier test to `projectedNeedsSource` (the `external_pointer` test). Evidence in `docs/bench/LFC.md` finding 1. Then `BACKLOG.md` was reordered into P0 to P5 and five stale "carried forward" entries were checked against the code and marked done (0015 floor, 0019 routing, 0033 Merkle, `/v1/governance/health`; JWT is API-only, MCP still keys).

**Pick up:** `BACKLOG.md` "NEXT SESSION PICKUP (priority order)".
- **P0 (needs Justin):** migrate dev DB `zettel_gres` (< 0034) and demo Supabase (0024) to 0037; then route the newer endpoints in the Netlify function.
- **P1 (start here if P0 is not approved):** walk-path citation signal for the SmolLM3 core ring (touch worker Query C, config key, `pnpm bench:rings`); then the MuSiQue floor re-check; then dense-graph multi-hop precision.
- P2 calibration, P3 decisions for Justin, P4 ready follow-ups, P5 hardening are listed there.

**Environment notes:** local stack `zgres-zettel-db-1` (55432), `llm-embed` 8081, `llm-chat` 8082 are running. `psql` is not on the host: use `docker exec zgres-zettel-db-1 psql -U postgres`. Credentials in `~/zgres/deploy/.env`; push token in `~/zgres/.session-tokens.env` (extraheader pattern). Work in `~/zgres-rings` (has `main`); `~/zgres` is still on the merged `lfc5-a-max-hops-frontier` branch.
