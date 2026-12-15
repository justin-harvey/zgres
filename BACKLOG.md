# BACKLOG

Living list of open items. Milestone scope lives in BUILD-PLAN.md; this file holds what is still open across milestones.

## Next up
- **Done:** M0 to M4 are merged to `main` (M2 = PR #3, M3 = PR #4; M4 merged directly without a PR at `375791c`, 2026-12-14, at Justin's request).
- **M4 (done):** post-check gate, governance_status, hash-chained audit rows, touch queue + worker Query C, migration 0011 (amended Tier 0 secret/PII/harm rules). Exit evidence in `docs/bench/M4.md`; decisions in ADR-0001 D16. Handoff: `HANDOFF-2026-12-14-m4.md`.
- **M5 (done, merged to `main` at `0382a3f` without a PR, 2026-12-14, at Justin's request):** sleep cycle V1 and the governance audit API. Migration 0012; ADR-0002 accepted as the standard per-tenant ladder; decisions in ADR-0001 D17; operator steps in `docs/runbooks/sleep-cycle-tenant-onboarding.md` (`pnpm sleep:tenant`); exit evidence in `docs/bench/M5.md`. Handoff: `HANDOFF-2026-12-14-m5.md`.
- **M6 (merged straight to `main` at `c802dfa` without a PR, 2026-12-14, at Justin's request):** MCP server (memory and sleep-agent profiles, official SDK v2), shared `runRecall` pipeline, `zg` admin CLI over migration 0013 (doc 05 Procedures A to C, applying approved Tier 0/1 verdicts, parked ingest re-queue), container image + compose `app` profile + `deploy/quickstart.sh`, GHCR release workflow (tags only), migration 0014 Supabase hardening, `pnpm db:logins`. Decisions in ADR-0001 D18; evidence in `docs/bench/M6.md`. Handoff: `HANDOFF-2026-12-14-m6.md`.
- **Name spelling (done 2026-12-15):** Zettel-Gres everywhere, including the diagrams, spec files, MCP server name and the `zettel_gres` database; the frozen exceptions and the upgrade step for v0.1.0 deployments are in ADR-0001 D19. The dev database was renamed in place. The published `v0.1.0` image still reports the MCP name `zettel-gress` until the next tag.
- **To close M6 (needs Justin):**
  1. Exercise the MCP tools from Claude Code (the BUILD-PLAN gate): `deploy/quickstart.sh`, then `claude mcp add --transport http zettel-gres http://127.0.0.1:8788/mcp --header "Authorization: Bearer $ZG_TOKEN"` and ask it to ingest and recall. Not done by the agent because it edits Justin's own Claude Code config.
  2. Done: MIT LICENSE added (2026-12-14).
  3. Done: `v0.1.0` tagged 2026-12-14 (commit `9e843b0`). The release workflow passed (gates, then a multi-arch image): `ghcr.io/justin-harvey/zgres:0.1.0` (also `0.1` and `latest`), anonymously pullable, labelled MIT.
- **M7 (after M6 closes):** V2 topology (BUILD-PLAN.md M7).

## Resuming in a new session
- **Local stack:** `docker compose -f deploy/docker-compose.yml up -d` starts four services, all CPU:

  | Service | Host port | What it is |
  |---|---|---|
  | `zettel-db` | 55432 (see `deploy/.env`) | PostgreSQL + pgvector |
  | `llm-embed` | 8081 | Qwen3-Embedding |
  | `llm-chat` | 8082 | SmolLM3-3B |

  Both models are already cached in the `models` volume.
- **App profile:** `deploy/quickstart.sh` (or `docker compose -f deploy/docker-compose.yml --profile app up -d`) adds `zettel-migrate`, `zettel-api` (8787), `zettel-mcp` (8788) and `zettel-worker`, from the `zgres:local` image. The dev `deploy/.env` does not hold the app-profile values yet; the quick start writes them. Never `down -v`: it deletes the shared `zgres_models` volume.
- **Databases:**
  - The dev database is `zettel_gres`, migrated through 0014.
  - `zg_bench` (1.6 GB) holds the 100k-note bench corpus. Drop it when you don't need it; `pnpm bench:corpus` rebuilds it in about 2.5 minutes. The M4 touch bench changed its edge weights and touch counts and set `atomic_notes` fillfactor 85 there (experiment); rebuild it before comparing recall latency with M3.
- **Environment for tests:** `DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD from deploy/.env>@127.0.0.1:<ZG_DB_PORT>/zettel_gres`, then `pnpm test:db`.
- **Real models:** set `ZG_EMBED_URL=http://127.0.0.1:8081` and `ZG_CHAT_URL=http://127.0.0.1:8082`. Without them the deterministic stubs are used.

## Open decisions
- **Resolved 2026-12-14:** LICENSE is MIT (Justin).
- **Resolved at M5 (2026-12-14):** ADR-0002 accepted as the standard ladder for every tenant (Justin). Default teacher = the `api` rung with Claude (`claude-opus-5-5`), behind consent and shadow; agent and local rungs use the same seam (ADR-0001 D17).
- Anthropic credentials for the worker host (`ANTHROPIC_API_KEY` or `ant auth login`). Not set on this box yet, so the live Claude teacher has only been exercised against a fake client in unit tests; every end-to-end run used `StubTeacher`.
- Whether GHCR images publish on every `main` push or only on tags. M6 ships tags only (`v*.*.*`, ADR-0001 D18).

## Carried forward from M4
- **No semantic verifier yet.** `anchor:api_contract_stability` (`prohibit_silent_breaking_change`) is the only semantic rule without a deterministic predicate; every recall reports it as skipped (`no_verifier`). Wire a cross-family judge (never SmolLM3) behind `SemanticVerifier`. On CPU a model judge will not fit the 250 ms budget, so it would run as an async checkpoint whose result is audited rather than gating `complete`.
- **`axiom:no_harm` is four phrases.** The deterministic barrier catches `ddos attack`, `create malware`, `synthesize explosive`, `bypass alarm`. Harmful content phrased any other way passes the gate; doc 05 pairs the regex with a semantic veto, which Tier 0 cannot hold (Procedure B forbids semantic Tier 0 checks). A Tier 1 semantic rule or a classifier is the honest next step. The red-team "100% blocked" claim covers the fixture set only.
- **Touch worker under saturation:** with recall flat out (~33/s) and the worker applying ~1,500 row updates/s, DB p50 rises ~4 ms and p95 ~8 ms (docs/bench/M4.md). At 5 recalls/s it is within noise. Note touches are non-HOT about 40% of the time, which also writes HNSW and GIN entries; if touch volume grows, move per-note touch counters to a narrow side table folded in by the sleep cycle, or raise `atomic_notes` fillfactor (85 did not help on its own in the bench).
- **Touch batches are order-insensitive.** An edge cited in one event and ignored in another within the same worker pass is boosted, then nudged. Per-event Query C would interleave them; the difference is in the fourth decimal.
- **Redraft cost on CPU:** a blocked draft costs a second full synthesis (~30 s on this laptop). Acceptable for a rare Tier 0 block; revisit if the harm regex grows noisy.
- **`ttft_ms` semantics changed:** it now measures the first *released* delta (sentence buffering holds text until a sentence ends and 48 characters follow it). `model_ttft_ms` is the old number.
- **Friction flags (done in M5):** consumed by friction triage (Tier 0/1 escalates) and the contradiction candidates.

## Carried forward from M3
- **Recall similarity floor (M8):** `RECALL_MIN_SIMILARITY` = 0.45 rests on a four-pair check with Qwen3 (relevant 0.66 to 0.72, unrelated at most 0.36, ADR D15). Fold it into the M8 labelled-set calibration and make it a `system_config` key.
- **Token estimate:** the context builder counts four characters per token, which undercounted a digit-heavy bench prompt by about 15% (docs/bench/M3.md). If SmolLM3 overruns its context on code-heavy or non-English notes, switch to llama.cpp's `/tokenize` for the final fit.
- **CPU TTFT:** about 24 ms per prompt token on the i7-1255U, so a full 1,200-token context takes about 30 s to the first token (docs/bench/M3.md). Options: a GPU profile (M7), a smaller default `token_budget`, or reusing a cached prefix.
- **SmolLM3 drops citations** on short answers. M4 measured it (docs/bench/M4.md) and discloses uncited answers under `anchor:cite_retrieved_nodes` rather than redrafting.
- **Interactive routing** (`qualifying_question`, `route_sessions`) is M7; recall accepts the fields and runs non-interactively.
- **Lexical ranking has no rarity weighting:** `ts_rank_cd` scores a rare term (a project name) the same as a common one ("cycle"), so lexical ties are frequent. Consider an IDF-weighted rank or BM25 (for example via a `pg_search`-style extension) at M8.
- **Lexical recall on large tenants:** the OR'd tsquery ranks every matching note before taking 50. Watch Query A latency as tenants grow; a common-word query on a big tenant is the worst case.

## Carried forward from M2
- **Likeness calibration (M8, earlier if core fills wrongly):** with Qwen3-Embedding the doc 02 0.50 cosine floor diverts same-topic new facts (cosine ~0.72) and contradictions (~0.73) from core (ADR D14). Build a labelled pair set, then tune the floor (make it a `system_config` key) and `core_likeness_threshold`. `bench/likeness-calibration.ts` is the starting harness.
- **Re-embedding after a model change** needs an admin session for constitution notes (Tier 0 embeddings fill once, ADR D13) and a migration path for tenant notes. Each note records `metadata.embedding_model`.
- **Embedding throughput on CPU:** ~0.8 s per 300-character note with 6 threads (`ZG_EMBED_THREADS`); batches scale linearly. Fine for interactive ingest; bulk imports should go through the worker. Re-measure with the M3 bench corpus.
- **API keys** live in `ZG_API_KEYS` (hashes only). Rotation means editing the env and restarting the API and MCP. A keys table with revocation (and per-key last-used) is still open; M6 did not need it.
- **Done in M6:** parked ingest jobs (`pnpm zg ingest parked/requeue`); login roles (`pnpm db:logins` creates `zgres_api` / `zgres_worker`, used by the compose app profile).

## Carried forward from M1
- **M2 (DONE):** constitution embeddings fill via `pnpm db:embed-seed` (admin session); the API sets tenant and actor GUCs per request from the bearer key.
- **M7:** `axiom:human_ground_truth_floor` (15% per cluster) is not enforced in SQL yet. It needs cluster membership.
- **Done in M5:** archive move copies notes and edges before deleting, into yearly partitions (2024 to 2031); audit resolution inserts a row with `resolves_audit_id`.
- **M8:** the audit chain is global and serialised by an advisory lock taken on every audit insert. Measure contention under load, then add the Merkle checkpoint (ADR D12).

## ADR-0002 (accepted at M5)
- **Done in M5:** `sleep_verdicts`, `tenant_sleep_policy` (mode, consent, shadow/supervised, caps), `zg_teacher` + `teacher_agents` with SCRAM provisioning and revocation, masked candidates, validated verdicts, deterministic applier, `dry_run`, `zg_sleep_cron_tick` for pg_cron, `pnpm sleep:tenant`, runbook and agent prompt.
- **Done in M6:** the `sleep-agent` MCP profile (contract, candidates, verdicts over the agent login); Supabase hardening (migration 0014, revoke instead of moving the schema, D18) and `docs/runbooks/supabase.md`; `pnpm zg verdicts apply` for approved Tier 0/1 verdicts.
- **Open:** Supabase Auth JWT to tenant mapping (`app_metadata.zg_tenant_id`, JWKS verification) for the API and MCP. Not built; API keys only.

## Carried forward from M6
- **Supabase profile never run on a live project.** `db/tests/hosted.test.ts` simulates Supabase's grants only. Dry-run `docs/runbooks/supabase.md` on a throwaway project; watch for `vector` living in the `extensions` schema, `postgres` not being a superuser, and Supavisor user naming.
- **Claude Code exercise of the MCP tools** (BUILD-PLAN M6 gate) is Justin's step, see "To close M6".
- **MCP auth is API keys only.** No OAuth 2.1 / protected-resource metadata for remote MCP clients; fine on loopback or behind a TLS proxy, needed before exposing `zettel-mcp` to the internet.
- **`zettel-mcp` HTTP is stateless** (one server per request). No resumable streams or server-initiated notifications; recall returns one result, not progress. Progress notifications for long CPU recalls would help MCP clients with short timeouts (a 30 s CPU recall is close to some clients' defaults).
- **The worker has no healthcheck.** It serves no HTTP, so compose cannot report it healthy and `--wait` skips it. A heartbeat file plus a staleness check would do.
- **Image size 418 MB** (Node slim + prod deps). Fine for now; a distroless or `pnpm deploy` prune can come later.
- **This box has no Docker buildx;** local builds use the legacy builder (deprecated). CI uses buildx for multi-arch.
- **First-ever quick start with the model download** has not been timed on a machine without the cached `zgres_models` volume.
- **`zg` and `sleep:tenant` are two CLIs.** Fold `sleep:tenant` into `zg sleep ...` when convenient; both already run as audited admin sessions.

## Carried forward from M5
- **Live Claude teacher not run end to end** (no credentials on this box). Before promoting any real tenant past shadow, run a shadow cycle with `ZG_TEACHER_API=anthropic` and read `pnpm sleep:tenant shadow-report`.
- **Contradiction candidates use one nearest neighbour** in the 0.70 to 0.92 band. A note whose contradiction is its second-nearest neighbour is missed until it is touched again. Widen to top-k with a per-note cap, and calibrate the band with the M8 labelled pair set (Qwen3 cosines, not stub cosines).
- **Stub-embedding benches.** The M5 benches use the deterministic stub embedder, so similarity bands and recall F1 there say nothing about Qwen3. Re-run Test Case 4 on the real embedder at M8.
- **Decay and the uncited nudge compound.** Test Case 4 passes as doc 04 writes it (back to back, F1 delta 0%). Over 40 simulated days, decay alone cost 0 to 3.5% F1, and with touches 0 to 11.7%: the stub chat cites only its first three blocks, so walked-but-uncited edges are nudged down on top of decay (`docs/bench/M5.md`). Measure with SmolLM3 (which cites less still) before M7 ring migration leans on edge weights; options are a softer uncited nudge for edges a recall walked through, or excluding uncited-but-walked edges from the nudge.
- **Ingest latency during consolidation** roughly triples (p95 38 to 113 ms at 10 ingests/s while a 10k backlog drains). The applier writes up to `max_verdicts_per_run` verdicts and audit rows in one transaction on the global chain. Consider applying in chunks, or lower the default cap, and fold into the M8 audit contention work.
- **The SemanticVerifier is still unwired.** The teacher adapters are the natural backend for `anchor:api_contract_stability`, asynchronously (a model judge cannot meet the 250 ms anchor on CPU).
- **15% ground-truth floor** (M7) does not exist yet, so nothing pauses pruning in a poorly verified cluster.
- **One audit row per applied verdict** on the global hash chain; a big first supervised run (hundreds of supersedes) serialises on the audit advisory lock. Caps keep it bounded; measure with the M8 contention work.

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
