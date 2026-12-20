# Handoff 2026-12-19: adaptive ring floor on MuSiQue (BACKLOG P1 4)

**State:** `main`, pushed. Bench and docs only: no migration, no behaviour change. Gates: typecheck, lint 0 errors, 190/190 unit, 162/162 DB on a fresh scratch database.

**What landed:** `bench/ring-calibration.ts`, evidence `docs/bench/M8.md` 2f (raw `docs/bench/M8-rings-musique-qwen3-smollm3.json`).
- `--dataset <musique.jsonl> [--limit 30] [--hops 2,3,4]`: every paragraph of the sampled questions goes through `POST /v1/memories/ingest` (real ingest edges, not the loader's entity edges); questions in thirds asked every 1st / 2nd / 4th cycle; supporting paragraphs = needed notes, the rest = distractors.
- `--floor-sweep`: fixed floor vs adaptive at `ring_floor_min_sample` 20 / 50 / 100, plus adaptive with `ring_connective_min_edges` 0, each x bypass 0 / 5. Combinable with `--core-sweep` on the same live pass.
- Every outcome reports promoted notes (left exterior) and their precision.
- Formatted `docs/bench/M8-rings-d29-qwen3-smollm3.json` (it broke `pnpm lint` on `main`).

**Findings (390 notes, 454 edges, 140 recalls, Qwen3 + SmolLM3):**
- `min_sample` 20 / 50 / 100 give identical results: it does not bind at a realistic size. Keep 20.
- Adaptive beats fixed: 22 promoted, 6 needed, precision 0.273, vs 6 / 1 / 0.167 (chance 0.141). Keep it on.
- The edge gate costs precision on MuSiQue: `min_edges` 0 gives 62 / 20 / 0.323. Needed notes are touched often but rarely have an edge at the floor; distractor hubs do. This disagrees with recall-live (2d), so it is new decision 15, not a default change.
- Decision 14: bypass 5 is a no-op here (no note reaches 5 citations at an 11.4% citation rate); bypass 3 with `min_citations` 4 lets a distractor into core. This supports 5.
- Core stays empty under SmolLM3 on MuSiQue on every route.

**Gotcha:** real-model MuSiQue runs need `ZG_CHAT_CONNECT_TIMEOUT_MS=180000 ZG_CHAT_IDLE_TIMEOUT_MS=180000`; with the 30 s default, 29 of 140 recalls time out in CPU prefill (`synthesis_error`).

**Needs Justin:** decision 14 (bypass default, recommend 5), decision 15 (edge gate, recommend leaving it at 1 for now), P0 (migrate dev DB and demo Supabase to 0038, needs your OK and a token).

**Next agent-doable:** BACKLOG P1 5 (multi-hop precision on dense graphs).
