# Handoff 2026-12-19: citation routes into core (BACKLOG P1 3)

**State:** `main`, pushed. Gates: typecheck, lint 0 errors, 190/190 unit, 162/162 DB on a fresh scratch database.

**What landed:** migration `0038_walk_path_citations.sql`, ADR-0001 D29, evidence `docs/bench/M8.md` 2e (raw `docs/bench/M8-rings-d29-qwen3-smollm3.json`).
- **Walk-path citations.** Recall adds `path_node_ids` to the final touch payload (`walkPathIds` in `packages/store/src/governance.ts`); the touch worker writes `atomic_notes.path_cited_count` / `last_path_cited_at`; `ring_core_path_citation_weight` (0 = off) weighs them in the core gate and the stale clock.
- **Cited bypass.** `ring_connective_cited_bypass` (0 = off): an exterior note with that many direct citations reaches connective without the linking edge.
- Both keys are per-tenant (D27) and recorded in `stats.rings.config`. At the shipped values the rings job is the 0036 job.
- `bench:rings` gains `--path-weight`, `--bypass`, `--core-sweep`, records path citations per note, and resets the floor history before each replay (replays under the adaptive floor are now valid; `--no-sweep` is no longer required with it).

**Finding:** the P1 3 hypothesis did not hold. SmolLM3 cites only depth-0 anchors (6 walks in 44 recalls, 0 walked notes cited, two runs), so path citations stay 0. The real block was the exterior edge gate: b1 (7 citations) and g1 (5) never left exterior. The bypass at 3 or 5 puts them in core at precision 1.0; the distractor x12 never reaches core.

**Needs Justin:** BACKLOG decision 14, the bypass default (recommend 5). P0 (migrate dev DB and demo Supabase, now to 0038) still waits on your OK and a token.

**Next agent-doable:** BACKLOG P1 4 (MuSiQue re-check of the adaptive floor) then P1 5 (dense-graph precision).
