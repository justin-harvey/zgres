# BACKLOG

Living list of open items. Milestone scope lives in BUILD-PLAN.md; this file holds what is still open across milestones.

## Next up
- **Done:** M0 to M3 are merged to `main` (M2 = PR #3, M3 = PR #4, merged 2026-12-14). CI is green on `main` at `a31e73b`.
- **M4 (start here):** post-check governance gate and async reinforcement (BUILD-PLAN.md M4). Start from the recall stream in `packages/api/src/server.ts`:
  - Validate the `[n]` citation refs against `context_note_ids` (ADR D15).
  - Publish `queue_touch_id`.
  - Add the `governance_status` SSE event.
  - Run the `regex_deny` sentence buffer inline during streaming.
  - Measure SmolLM3's citation rate in the red-team set.

## Resuming in a new session
- **Local stack:** `docker compose -f deploy/docker-compose.yml up -d` starts four services, all CPU:

  | Service | Host port | What it is |
  |---|---|---|
  | `zettel-db` | 55432 (see `deploy/.env`) | PostgreSQL + pgvector |
  | `llm-embed` | 8081 | Qwen3-Embedding |
  | `llm-chat` | 8082 | SmolLM3-3B |

  Both models are already cached in the `models` volume.
- **Databases:**
  - The dev database is `zettel_gress`, migrated through 0010.
  - `zg_bench` (1.6 GB) holds the 100k-note bench corpus. Drop it when you don't need it; `pnpm bench:corpus` rebuilds it in about 2.5 minutes.
- **Environment for tests:** `DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD from deploy/.env>@127.0.0.1:<ZG_DB_PORT>/zettel_gress`, then `pnpm test:db`.
- **Real models:** set `ZG_EMBED_URL=http://127.0.0.1:8081` and `ZG_CHAT_URL=http://127.0.0.1:8082`. Without them the deterministic stubs are used.

## Open decisions
- LICENSE for the public repo (MIT, Apache-2.0, or source-available). Not added yet.
- Default external teacher provider for the sleep cycle (ADR-0001 D10). Needs a key at M5. Candidate interim answer: Claude as a scheduled agent submitting verdicts (ADR-0002, Proposed).
- Whether to adopt ADR-0002 (Supabase hosting + agent-run sleep cycle as the interim before a local teacher). Decide before M5.
- Whether GHCR images publish on every `main` push or only on tags (M6).

## Carried forward from M3
- **Recall similarity floor (M8):** `RECALL_MIN_SIMILARITY` = 0.45 rests on a four-pair check with Qwen3 (relevant 0.66 to 0.72, unrelated at most 0.36, ADR D15). Fold it into the M8 labelled-set calibration and make it a `system_config` key.
- **Token estimate:** the context builder counts four characters per token, which undercounted a digit-heavy bench prompt by about 15% (docs/bench/M3.md). If SmolLM3 overruns its context on code-heavy or non-English notes, switch to llama.cpp's `/tokenize` for the final fit.
- **CPU TTFT:** about 24 ms per prompt token on the i7-1255U, so a full 1,200-token context takes about 30 s to the first token (docs/bench/M3.md). Options: a GPU profile (M7), a smaller default `token_budget`, or reusing a cached prefix.
- **SmolLM3 drops citations** on short answers. M4's structural check and redraft should cover it; measure the citation rate in the M4 red-team set.
- **Recall touches:** recall does not yet write `reconsolidation_queue` touch events; that is M4 (`queue_touch_id` is null).
- **Interactive routing** (`qualifying_question`, `route_sessions`) is M7; recall accepts the fields and runs non-interactively.
- **Lexical ranking has no rarity weighting:** `ts_rank_cd` scores a rare term (a project name) the same as a common one ("cycle"), so lexical ties are frequent. Consider an IDF-weighted rank or BM25 (for example via a `pg_search`-style extension) at M8.
- **Lexical recall on large tenants:** the OR'd tsquery ranks every matching note before taking 50. Watch Query A latency as tenants grow; a common-word query on a big tenant is the worst case.

## Carried forward from M2
- **Likeness calibration (M8, earlier if core fills wrongly):** with Qwen3-Embedding the doc 02 0.50 cosine floor diverts same-topic new facts (cosine ~0.72) and contradictions (~0.73) from core (ADR D14). Build a labelled pair set, then tune the floor (make it a `system_config` key) and `core_likeness_threshold`. `bench/likeness-calibration.ts` is the starting harness.
- **Re-embedding after a model change** needs an admin session for constitution notes (Tier 0 embeddings fill once, ADR D13) and a migration path for tenant notes. Each note records `metadata.embedding_model`.
- **Embedding throughput on CPU:** ~0.8 s per 300-character note with 6 threads (`ZG_EMBED_THREADS`); batches scale linearly. Fine for interactive ingest; bulk imports should go through the worker. Re-measure with the M3 bench corpus.
- **API keys** live in `ZG_API_KEYS` (hashes only). Rotation means editing the env and restarting. A keys table with revocation can come with the MCP server (M6).
- **Parked ingest jobs** (`next_attempt_at = 'infinity'`) need an operator command to re-queue them (`zg` CLI, M6).
- **Login roles:** deployments still need real login users that are members of `zg_api` / `zg_worker` (or connect as an admin and set `ZG_DB_ROLE`). Document in the M6 compose quick start.

## Carried forward from M1
- **M2 (DONE):** constitution embeddings fill via `pnpm db:embed-seed` (admin session); the API sets tenant and actor GUCs per request from the bearer key.
- **M4:** doc 05 regex patterns use the PCRE inline flag `(?i)`, which JavaScript `RegExp` rejects. The evaluator must strip leading `(?i)` into the `i` flag. Check each seeded pattern compiles.
- **M4:** doc 02 Query C silently skips constitution notes for tenant sessions (RLS makes them read-only), so their `touch_count` does not move. That is acceptable; confirm when the reinforcement job is written.
- **M5:** `axiom:human_ground_truth_floor` (15% per cluster) is not enforced in SQL yet. It needs cluster membership, which arrives with the sleep cycle.
- **M5:** the archive move must copy to `atomic_notes_archive` before deleting, and copy edges to `memory_edges_history`. Add yearly partitions beside the default one.
- **M5:** the governance audit API resolves an entry by inserting a row with `resolves_audit_id` (ADR D13), not by updating it.
- **M8:** the audit chain is global and serialised by an advisory lock taken on every audit insert. Measure contention under load, then add the Merkle checkpoint (ADR D12).

## If ADR-0002 is adopted
- Before any Supabase deploy: move the schema out of `public` (exposed by PostgREST), revoke `anon` and `authenticated` (Supabase grants them access to new objects by default), never give an agent the `service_role` key (BYPASSRLS) or a Supabase account token.
- M5: `sleep_verdicts` table, `zg_teacher` role, `zg_sleep_candidates` / `zg_submit_verdicts`, deterministic applier as `zg_worker`, per-run caps, `dry_run`.
- M6: sleep MCP tools, Supabase deploy profile (pooler, pg_cron, Auth JWT claim to `app.current_tenant_id`).

## Nice to have (not critical): KEYflower integrations
Optional, never a required dependency. KEYflower (justin-harvey/KEYflower) is unaudited and not FIPS validated (its Gate 1 is open), so use it only behind a small signing/transport interface that can be swapped out. Not for note encryption at rest (breaks embeddings and search) or for auth/RLS, which stay in Postgres.
- M8, signed audit checkpoints: a periodic job signs each Merkle checkpoint root with a KEYflower ML-DSA-87 identity (detached `*.kfsig`, optionally TPM-bound via `kf bind`) and publishes it outside the database. Verification checks the chain, then the signature against the pinned fingerprint. Closes the gap where a database superuser re-chains the whole log.
- ADR-0002 Option B, home-hosted DB: instead of Supabase, the cloud sleep agent reaches only `tool_sleep_candidates` and `tool_sleep_submit_verdicts` through `kf mcp` over the blind relay, with `tunnel/mcp-policy.mjs` deny-by-default scoped to the agent's fingerprint. Removes the PostgREST exposure risk and keeps memory off third-party databases. The per-tenant opt-in still applies (candidates still reach the model), and the agent's flower keyfile becomes a credential to manage (revocable via `revoked.json`).
- M5, signed verdict batches: the teacher signs each `zg_submit_verdicts` batch, the applier verifies against a pinned fingerprint before applying, so `teacher_model` provenance is attested rather than self-reported. Most useful for the Claude vs local Qwen comparison.

## Nice to have, low priority: Clinical Commons integration path
Feasibility checked 2026-12-14: viable only in a scoped form. Preferred route is a non-medical clone of Clinical Commons (justin-harvey/dr-discourse) with zgres built in, which avoids the PHI blockers entirely. Revisit after M6.
- Shape: approved, visible, public posts flow into a separate zgres project through an authenticated webhook (same pattern as Clinical Commons `embed-topic`); post hidden maps to zgres quarantine, post deleted maps to removal; trust level and verified identity map to note confidence and `human_verified`; community safety rules seed as Tier 0.
- zgres changes it would need: an audited admin "source deleted" removal path (atomic notes are append-only today); per-note access scope mirroring the forum's private spaces (zgres isolates by tenant only); per-member consent and opt-out, authorship kept on each note.
- If it ever targets Clinical Commons itself: PHI categories stay out unless the whole stack is local (local teacher and embeddings) under a BAA, and terms of service must cover the shared memory. Write an ADR first; Clinical Commons already requires a design doc before code for PHI-sensitive features.

## Known gaps / notes
- pgvector in the pinned image is 1.0.0, newer than the 0.8.x the specs target. `hnsw.iterative_scan = 'relaxed_order'` is accepted and used by recall (M3).
- Compose gives the database `shm_size: 1g`; Docker's default 64 MB `/dev/shm` makes parallel HNSW builds fail with SQLSTATE 53100. Production hosts need the same.
- Branch protection on `main` is not configured (repo admin setting).
- The migrator must be a superuser, or have CREATEROLE and be able to receive `zg_admin` (migration 0002 grants it).
