# BACKLOG

## ▶ NEXT SESSION PICKUP
- **Updated:** 2026-12-16 · **Worktree:** `/home/nah/zgres` · **Branch:** `m7-v2-topology` (M7 closed out, awaiting Justin's go-ahead to reconcile & merge with `main`)
- **Verified gates (2026-12-16):** `pnpm typecheck` clean; `pnpm exec biome check packages db` clean (66 files; repo-wide `pnpm lint` hits 3 pre-existing parse errors in `docs/mockups/control-center/Main.dc.html`); `pnpm test` **69/69** passing; `pnpm test:db` **107/107** passing on a clean DB migrated from scratch (`0001`–`0019`, `zettel_gres_m7_verify`, dropped after verification). On persistent dev DB `zettel_gres`, `pnpm test:db` is **106/107** (only failure is pre-existing leftover unprocessed `reconsolidation_queue` rows in `governance.test.ts:183`).
- **Landed this session:**
  - **M7 close-out:** exit evidence in `docs/bench/M7.md`, handoff in `HANDOFF-2026-12-16-m7.md`, `BUILD-PLAN.md` and `BACKLOG.md` updated, and full clean-DB migration + test verification (`0001`–`0019`, 69/69 unit, 107/107 DB).
- **Next concrete step:**
  1. When Justin asks: reconcile & merge `m7-v2-topology` (`0015`–`0019`) with `main` (`0020`–`0023`) and verify `0001`–`0023` end to end.
  2. Start **CC-1** sign-in and app shell (per ADR-0005, or fold in mockup feedback before CC-2) or **M8** (evaluation, observability, hardening) per Justin's priority.
- **Open / human-only items:** M6 Claude Code MCP exercise; `ANTHROPIC_API_KEY` for live teacher; Justin's mockup feedback before CC-2; live recall anchor-slot finding (constitution notes crowding out tenant facts in small tenants).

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
- **M7 (done on branch `m7-v2-topology`, closed out 2026-12-16; awaiting Justin's go-ahead to reconcile & merge with `main`):** V2 topology (BUILD-PLAN.md M7). Exit evidence in `docs/bench/M7.md`; handoff in `HANDOFF-2026-12-16-m7.md`; decisions in ADR-0001 D20–D24 and ADR-0004. Order completed: ground-truth floor (0015), ring migration (0016), pruning under floor (0017), Job 3 tag hygiene (0018), route sessions + `qualifying_question` (0019), two-tier cascade plumbing (ESC-1).
  - **Done: 15% ground-truth floor** (`8ada9fd`). Migration 0015, ADR-0001 D20, runbook step 9, `db/tests/floor.test.ts` (8 tests) plus a CLI test; `zg note verify` and `zg floor status`. Branch pushed to `origin/m7-v2-topology` 2026-12-16; not merged, no PR. Gates: unit 61/61, db 82/82; dev DB migrated through 0015.
  - **Done: ring migration (Job 6), 2026-12-16** (pushed to `m7-v2-topology` at `f49dfa3`). Migration 0016, ADR-0001 D21, `db/tests/rings.test.ts` (9 tests incl. the 10-cycle stability exit check). Node-level `atomic_notes.cited_count` (0-hop hits included) and `last_cited_at` written only by the touch worker; `ring_changed_at` trigger stamp; promotion on node signals with a 0.40 one-edge structural floor (doc 03's `extends`/`exemplifies` rule could never fire, ingest writes only `topical_association`); core capped at 20%; stale core demoted after 45 days; floor pauses promotion only (verified notes and a small residual cluster exempt), demotion always runs; `zg_admin_verify_note` re-evaluates the floor at once; `ring_migration` / `ring_health_alert` events. `rings` is in the cron and default job lists. Gates: unit 61/61, db 91/91; dev DB migrated through 0016 (0017 since).
  - **Open from ring migration:**
    - **Done (Justin, 2026-12-16): pruning runs under the floor.** Migration 0017, ADR-0001 D22: noise quarantine, quarantine pruning, archival, decay edge deletion and dedupe verdicts no longer pause; only promotion and pending contradiction verdicts wait.
    - **Moot after D22:** the small-cluster guard for pruning (pruning no longer pauses at all).
    - **Parallel-path compression** (doc 03 Job 6 "redundant parallel paths compressed") not built: needs a definition and a merge rule.
    - **Done (0017):** archive copies carry `cited_count` / `last_cited_at` / `ring_changed_at`.
    - **`zg rings status` CLI** and an API view of ring health; today it is `sleep_runs.stats.rings` and `system_event_log`.
    - **Bench on real models:** the 10-cycle check is a seeded simulation; re-run ring telemetry with SmolLM3 citations (it cites less than the stub) at M8.
  - **Done: Job 3 tag hygiene, 2026-12-16.** Migration 0018, ADR-0001 D23, `db/tests/tags.test.ts` (6 tests) plus a CLI test. Worker embeds tag names (`embedTags`); synonyms at cosine >= 0.88 alias to the most-used tag as star groups (no chaining); `note_tags` untouched, readers use `coalesce(canonical_tag_id, id)`; hub tags (> 15% of active notes, tenant >= 50) flagged and cleared; Tier 0/1 and rule tags never touched; `zg tag list`, `zg tag unalias` (audited, blocks re-aliasing). `tag_hygiene` in the cron and default job lists. Gates: unit 61/61, db 98/98; dev DB migrated through 0018.
  - **Open from tag hygiene:**
    - **Hub split** (doc 03: "flag for hierarchical splitting via the teacher during the next consolidation pass"): a teacher job proposing child tags and re-tagging notes, behind the ADR-0002 ladder. Not built; hubs are only flagged.
    - **Recall and ingest do not resolve aliases yet.** Clusters do; if recall or routing ever filters by tag, read `coalesce(canonical_tag_id, id)`. Ingest still links new notes to an alias tag by name, which is harmless.
    - **Threshold calibration** at M8: 0.88 misses billing~invoicing (0.83) and ci~continuous_integration (0.63) on Qwen3.
  - **Session 2026-12-16 log (one session, three commits, all pushed to `origin/m7-v2-topology`, no PR, not merged):** `f49dfa3` ring migration (0016, D21), `8dfc9b1` pruning under the floor (0017, D22, Justin's decision), `b6c9595` tag hygiene (0018, D23). Input was a pasted review of four spec-vs-schema mismatches (note vs edge citation counts, a dedicated 45-day citation stamp, asymmetric floor pause, decoupling promotion from edge weights); all four are built. Gates at the end: unit 61/61, db 98/98, lint and typecheck clean; dev DB migrated through 0018.
  - **Session 2026-12-16, part 2 (docs only, no code; commits `a5bfd87`, `241e3a4`, `d73cf39`, `7aea313`, `6da0d5a`, all pushed to `m7-v2-topology`, not merged):** amended the M7 exit criterion for D22 (floor pauses promotion and contradiction verdicts, pruning continues); wrote ADR-0004 (per-tenant escalation model, ESC-1 to ESC-5; Justin chose option D) and ADR-0005 (Control Center, setup wizard, agent-assisted population, CC-1 to CC-6). Justin's decisions: each SME's admins configure; keys pasted in the UI and stored encrypted; settings live in the Control Center; all three escalation triggers on by default; extraction and interview agent = Claude with consent; UI utilitarian; hosted by us with each SME bringing its own Claude key. Clickable mockup (private canvas): https://claude.ai/artifact/2z5BXV1ATBZxj5Dr3n5eVJ, source in `docs/mockups/control-center/`. Waiting on Justin's comments on the mockup.
  - **Done: route sessions + `qualifying_question`, 2026-12-16** (`47df6a5` on `m7-v2-topology`). Migration 0019 (`resolved_branch_id`, `resolved_at`, `zg_expire_route_sessions`), ADR-0001 D24, `db/tests/route_sessions.test.ts` (4 end-to-end tests incl. REST, MCP, 410 expiry, RLS, worker sweep) plus 3 core unit tests. Opt-in `interactive: true` pauses at an ambiguous tenant hub (`top1 - top2 < branch_ambiguity_margin`), builds a deterministic question from `routing_prompt` or branch labels without a CPU model call, persists a 15-minute `route_sessions` row, and resumes via both REST and MCP along only the chosen branch and its descendants; expired sessions return HTTP 410 and are swept by the worker.
  - **Done: ESC-1 two-tier online cascade plumbing, 2026-12-16** (`f1a7dc3` on `m7-v2-topology`, ADR-0004, BUILD-PLAN M7; no new migration). `EscalationModel` seam + `OpenAiCompatibleEscalation` (Bearer auth, timeout, `redirect: "error"`) + `StubEscalation` + `escalationFromEnv` in `packages/llm`; non-interactive hub ambiguity + subgraph contradiction detection in `packages/store/src/recall.ts`; `system_event_log` event writes in `finishRecall`; all three triggers (`contradictions > 0`, `hops == 3`, high ambiguity), timeout/error non-fatal fallback (D7), `escalated`/`escalation_skipped` disclosure in REST SSE + MCP, and `OutputGate` + audit attribution in `packages/api/src/recall-run.ts`. Covered by 5 unit tests and 5 DB tests (`db/tests/escalation.test.ts`).
  - **Order from here:** (1) Reconcile and merge `m7-v2-topology` with `main` when Justin asks; (2) CC-1 sign-in and app shell, then CC-2 onwards per ADR-0005 (or M8 evaluation/observability/hardening per Justin's priority). Mockup feedback can be folded in at any point before CC-2.
  - **Git note:** this box has no global git identity; commit with `git -c user.name=justin-harvey -c user.email=<Justin's email from earlier commits>`. Push with the token in `.session-tokens.env` via an `http.extraheader` Basic auth header.
  - **Next session:** Reconcile & merge `m7-v2-topology` with `main` (when Justin asks), then start CC-1 or M8.
- **Escalation model configuration (ADR-0004, Proposed 2026-12-16):** option D. **ESC-1 done** (`f1a7dc3` on `m7-v2-topology`: cascade plumbing, stub, env default, all three triggers on). ESC-2 to ESC-5 (tenant policy, safety, test and shadow, API, page) now live inside the Control Center track (ADR-0005 CC-2). Justin's answers: each SME's admins configure; keys entered in the UI and stored encrypted; Control Center dashboard; all three triggers.
- **Control Center, setup wizard and agent-assisted population (ADR-0005, Proposed 2026-12-16, Justin's "go crazy with the UI" direction for doc 06):** people sign in, run a setup wizard and populate their SME three ways (document upload, an interviewing onboarding agent, Slack/Discord/ClickUp connect + backfill) through one review queue; approvals are `human_verified`, which also lifts new tenants out of the floor pause. Milestones:
  - **CC-1** sign-in (Supabase Auth, `tenant_members` roles), app shell (`apps/control-center`, React + Vite).
  - **CC-2** setup wizard + settings, encrypted `tenant_secrets`, escalation model step (ESC-2 to ESC-5).
  - **CC-3** document import, extraction agent, review queue.
  - **CC-4** interview mode, "lock as rule".
  - **CC-5** platform connections and backfill (shares adapters with SME-3/SME-5; needs SME-1 gateway).
  - **CC-6** dashboards: Memory Radar, Escalation Inbox (needs SME-2), Morning Diff, KPI, Simulator, audit history. Replaces SME-6.
  - **Decided (Justin, 2026-12-16):** extraction and interview agent = Claude with consent; visual direction = utilitarian (dense tables, plain status, one accent colour), cheap clickable mockup before CC-1: done 2026-12-16, https://claude.ai/artifact/2z5BXV1ATBZxj5Dr3n5eVJ (private canvas; wizard + overview). Next: Justin's comments on it.
  - **Decided: hosting** (Justin, 2026-12-16): hosted, each SME brings its own Claude key. Rough monthly cost if we host (estimate, check live prices before committing): database (managed Postgres tier, low tens of dollars), one CPU server for API, worker and the local SmolLM3 + Qwen3 models (about 8 vCPU / 16 GB, tens of dollars on a budget host, more on a big cloud), email for sign-in links, domain. Slack, Discord and ClickUp app registration is free. Claude usage per SME (Opus 5.5 at $4 in / $20 out per million tokens, Sonnet 5.5 $2 / $10, batch 50% off): importing a 100-page handbook is roughly $0.50 to $1, an interview session cents, nightly teacher runs cents (batchable). Recommendation: hosted, with each SME pasting its own Claude key (ADR-0005 D2), so our cost stays at the server and database; self-host stays possible since it is the same image.
- **Multi-Channel SME (in progress at SME-0, 2026-12-16):** `SME-0` to `SME-6` added below. Spec archived in `docs/spec/06 ...` and `docs/adr/0003-multi-channel-sme.md` drafted (Proposed; needs Justin's review to close `SME-0` and unlock `SME-1`).
- **Low-Fidelity Context & Progressive Hydration (ADR-0006, Proposed 2026-12-16):** `LFC-1` to `LFC-5` added below. Positions `zgres` as a bounded, low-token index/router in front of high-fidelity enterprise context graphs and SOP wikis via `fidelity: "index" | "summary" | "full"` recall, `tool_memory_hydrate`, zero-token interactive disambiguation, `external_ref_id` graph projection, and token-savings benchmarks. `LFC-1` to `LFC-2` can start right after M7; `LFC-3`+ after `m7-v2-topology` merges with `main`.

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
  - The dev database is `zettel_gres`, migrated through 0019.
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

## Carried forward from M7 (so far)
- **New tenants start paused.** No verified notes means every cluster is below the floor, so the sleep cycle consolidates nothing until an admin verifies about 15% (`zg note verify`) or approves the floor escalation. This is the axiom as written; decide whether onboarding should include a verification pass, or whether the default `ground_truth_min_cluster_size` (10) or the waiver window (7 days) should change.
- **`bench/sleep-cycle.ts` not re-run under the floor.** Its tenants have no verified notes, so a re-run would measure a paused cycle. Seed a verified share (or set the floor to 0, and say so) before re-running for M8.
- **Floor status over the API/MCP.** Run stats carry `ground_truth` (so `GET /v1/workers/sleep-cycle/{id}` and `tool_sleep_cycle_status` show it), but there is no route listing `ground_truth_clusters`; `zg floor status` is admin-only. Add a read route with the M8 audit dashboard.
- **Floor evaluation cost.** The snapshot is a group-by over `note_tags` for the tenant, run twice a pass; not measured on the 100k bench corpus yet.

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
- **Done at M7:** the 15% ground-truth floor (ADR-0001 D20); ring promotion no longer leans on edge weights (D21), so the decay/uncited-nudge compounding only affects traversal ranking now.
- **One audit row per applied verdict** on the global hash chain; a big first supervised run (hundreds of supersedes) serialises on the audit advisory lock. Caps keep it bounded; measure with the M8 contention work.

## Future work: Multi-Channel SME (SME-0 to SME-6)
Source spec: `docs/spec/06 - Zettel-Gres_ Multi-Channel SME Backend Architecture & Developer Handoff Spec.md` (docx archived alongside it, 2026-12-16). Six-layer hub-and-spoke coworker runtime (Channel Adapters -> Ingestion Gateway -> Online SME Router -> Human-in-the-Loop Escalation -> zgres Core Storage -> "Beauty Sleep" Compaction & Living SOP Wiki) plus ClickUp artifact sync and a headless Control Center UI. Numbered `SME-0` to `SME-6` so they stay distinct from core engine milestones `M0` to `M8`.

### SME-0. Spec reconciliation and ADR-0003 (drafted 2026-12-16, awaiting review)
- Done: source spec archived as `docs/spec/06 - Zettel-Gres_ Multi-Channel SME Backend Architecture & Developer Handoff Spec.{docx,md}`.
- Done: `docs/adr/0003-multi-channel-sme.md` drafted (Proposed) covering D1 (extend `atomic_notes`/`memory_edges`, append-only ClickUp Doc revisions), D2 (Postgres-first idempotency and queue, Redis optional), D3 (`identities` + `zg_sme_resolve_escalation` preserving ADR-0001 D4), D4 (`packages/sme` + opt-in `/api/v1/*` plugin), D5 (webhook <40 ms ack + async fallback on CPU), and D6 (Flow D on top of ADR-0002 sleep cycle).
- **Exit:** Justin reviews and accepts ADR-0003 (including Tier 1 vs Tier 0 default for founder-locked rules and sequencing vs M7).

### SME-1. Foundation, SME schema and ingestion gateway (Spec Phase 1)
- **Migrations:** `tenants` (`founder_preferred_channel`, `settings`), `identities` (unique `(tenant_id, platform, platform_user_id)`), `escalations`, `wiki_documents`, `compaction_runs`, `workflow_friction_events`, plus `external_ref_id` + `content_hash` partial unique index on memory notes/nodes; RLS enabled on all new tables; immutability trigger blocking non-founder/admin content, tier or decay mutations while allowing read-time access counter increments.
- **Contracts:** `ChannelEvent` (including optional `artifact_context`), `ChannelOutboundAction` and `IChannelAdapter` (`verifySignature`, `normalizeInbound`, `dispatchOutbound`) as shared TypeScript types and Zod schemas.
- **Layer 2 Gateway:** cryptographic signature validation hook, tenant + identity resolution, 24h idempotency deduplication gate (replays return 200 OK without enqueueing), prompt-injection boundary (employee/external inputs never write directly to core).
- **Flow A (Passive Eavesdropping):** leadership-only + substantive message noise gate -> async enqueue -> embed + auto-tag -> perimeter/malleable insert.
- **Baseline REST API + Simulator:** `POST /api/v1/events/ingest` (with `simulator` bearer-auth adapter) and `GET /api/v1/memory/graph`.
- **Exit:** Day-1 smoke test and automated integration tests pass for cross-tenant RLS isolation, immutability trigger enforcement (employee blocked from updating or decaying core rules), replay deduplication, and simulator ingest.

### SME-2. Online SME router, confidence gate and escalation engine (Spec Phase 2)
- **Layer 3 Router & Multi-Hop Recall:** ring-weighted hybrid vector search (`core` 1.5x, `active` 1.2x, `perimeter` 1.0x, excluding decayed nodes, flagging `has_contradiction`, via `match_zgres_memory` or shared `runRecall`), 1 to 2 hop traversal over `memory_edges` (`supports`, `refines`, `contradicts`, `supersedes`).
- **Deterministic Confidence Gate:** pass when top result is `core`/`active`, has no active `contradicts` edge, and score >= 0.85 -> atomically increment `access_count`/`last_accessed_at` and synthesize markdown response with exact node citations; fail -> route to Flow C. Drop to async thread reply if latency exceeds 1.5 s.
- **Layer 4 Escalation State Machine (Flow C):** create `pending` row in `escalations`, post holding reply to employee thread, dispatch interactive approval card (`[Approve]`, `[Edit Ruling]`, `[Reject]`) to `tenants.founder_preferred_channel`, run atomic resolution transaction (lock `core`/`immutable` rule + resolve escalation), and dispatch loop-closure reply back to original employee thread.
- **REST API:** `GET /api/v1/escalations`, `POST /api/v1/escalations/:id/resolve`.
- **Exit:** simulated employee query lacking an authoritative rule (or hitting a contradiction) creates a pending escalation, suspends execution, locks a new immutable core rule via `POST /api/v1/escalations/:id/resolve`, and emits the employee thread closure action.

### SME-3. Live multi-channel adapters (Spec Phase 3 / Priority 1)
- **Discord adapter (Priority 1):** Ed25519 signature verification (`X-Signature-Ed25519`, `X-Signature-Timestamp`), Interactions API, native `thread_id` replies, Rich Embeds + Button `MessageComponent` approval cards, channel-mention fallback.
- **Slack adapter (Priority 1):** HMAC-SHA256 verification (`X-Slack-Signature`, <300 s replay window), Events API + URL verification handshake, `thread_ts` parent-child tracking, Block Kit interactive approval cards and callback handling.
- **SMS/WhatsApp adapter (Twilio, follow-on):** `X-Twilio-Signature` validation, flattened conversation-window threading, plain-text cards with signed short-code approval links.
- **Email adapter (follow-on):** SPF/DKIM/DMARC + webhook verification, `In-Reply-To`/`References` RFC threading, HTML actionable approval templates with signed links and plain-text fallback.
- **Cross-platform identity wiring:** map external platform user IDs to internal tenant users in `identities`.
- **Exit:** end-to-end integration test passes: employee asks a question in Discord -> gap flagged -> approval card appears in founder's Slack DM -> founder clicks `[Approve]` -> rule locked to core memory -> final cited answer posts back to the original Discord thread.

### SME-4. "Beauty Sleep" compaction extensions, living SOP wiki and deflection metrics (Spec Phase 4)
- **Worker extensions (Flow D):** extend `packages/worker` nightly compaction with 24h perimeter 33% likeness clustering (`distance <= 0.33`), cross-family teacher deduplication, automatic `contradicts` edge creation, and tag normalization.
- **Densification and decay:** promote recurring perimeter nodes (`access_count >= 5`) to `active`; mark 30-day unaccessed malleable nodes with `decayed_at`; strictly skip `immutable` core rules.
- **Living SOP Wiki:** compile and version markdown SOPs in `wiki_documents` with `source_node_ids` provenance.
- **Audit and KPI surface:** record per-run counts and `diff_summary` in `compaction_runs`; expose `GET /api/v1/wiki`, `GET /api/v1/wiki/:slug`, `GET /api/v1/compaction/latest`, `POST /api/v1/compaction/run`, and `GET /api/v1/metrics/deflection`.
- **Exit:** injecting 20 overlapping conversational notes triggers a compaction run that produces deduplicated active nodes, raises the deflection rate metric, writes a `compaction_runs` diff summary, and generates a versioned SOP in `wiki_documents` with verified source citations.

### SME-5. ClickUp and workflow artifact adapter extension (Spec Section 9 / Phase 5)
- **Contract and schema:** add `clickup` to platform enums/checks and support `ChannelEvent.artifact_context` (`artifact_type`: `ticket`|`doc`, `external_id`, `list_or_folder`, `status_from`, `status_to`, `custom_fields`, `content_hash`).
- **ClickUp webhook triggers:**
  - `taskCommentPosted` (founder/admin) -> Flow A passive capture tagged with List/Folder hierarchy and custom fields.
  - `taskCreated` / `taskStatusUpdated` (`Blocked` or `Needs Founder`) -> Flow B zero-prompt preflight comment (<1.5 s) or Flow C cross-channel founder escalation with approved ruling posted back to the ticket thread.
  - `taskStatusUpdated` (`Review -> Rework` loop) -> log to `workflow_friction_events` for compaction surfacing.
- **Scheduled Doc Diff Sync:** poll ClickUp Docs API every 15 to 30 min via `date_updated`, chunk by heading, hash with SHA-256 (`content_hash`), and upsert changed sections in place via `(tenant_id, external_ref_id)` without severing `memory_edges`.
- **Overnight SOP drift detection:** cross-compare `ticket` rulings against `doc` sections during Flow D, create `contradicts` edges, log stale sections in `compaction_runs.diff_summary`, and optionally post inline proposed-change comments on outdated ClickUp Docs.
- **Exit:** editing a ClickUp Doc heading updates the existing memory record in place with zero duplicates or severed edges; moving a ticket to `Needs Founder` either posts cited core rules in <1.5 s or escalates to Slack/SMS and syncs the ruling back; a contradicting founder ticket comment creates a `contradicts` edge in the next morning diff.

### SME-6. Control Center and frontend UI (Spec Section 11; superseded by ADR-0005 CC-1 to CC-6, 2026-12-16)
Build the headless frontend strictly against the Section 6 REST API after the backend webhook pipeline is live:
- Memory Radar visualizer (`GET /api/v1/memory/graph`).
- Escalation Triage Inbox and resolution modal (`GET /api/v1/escalations`, `POST /api/v1/escalations/:id/resolve`).
- Living Wiki navigation and markdown renderer (`GET /api/v1/wiki`, `GET /api/v1/wiki/:slug`).
- Morning Diff / Operations Feed (`GET /api/v1/compaction/latest`, `POST /api/v1/compaction/run`).
- Executive KPI deflection dashboard (`GET /api/v1/metrics/deflection`).
- Multi-Channel Simulator test console (`POST /api/v1/events/ingest`).
- **Exit:** all six views operate end-to-end against the Section 6 REST API with zero backend schema changes.

## Future work: Low-Fidelity Context & Progressive Hydration (LFC-1 to LFC-5)
Tracked from `docs/adr/0006-low-fidelity-context-layer.md` (Proposed 2026-12-16). Enables `zgres` to act as a low-fidelity, bounded-token front-end index and router in front of high-fidelity operational context graphs and large SOP repositories so agents only hydrate full notes or upstream workflow nodes when needed.

### LFC-1. Summary-first recall and on-demand hydration (after M7)
- Add `fidelity: "index" | "summary" | "full"` (default `"full"`) to `POST /v1/memories/recall` and `tool_memory_recall`: `index` skips chat synthesis and returns compact node stubs (`note_id`, `summary`/label fallback, `ring`, `effective_tier`, `external_ref_id`, `source_uri`, edges); `summary` packs summaries into `token_budget`.
- Add `POST /v1/memories/hydrate` and `tool_memory_hydrate` (`note_ids[]`, `token_budget`) with RLS and Tier 0 masking.
- Report `estimated_tokens` and `tokens_saved_vs_full` on recall/hydrate responses.
- **Exit:** unit, DB, and MCP tests confirm `fidelity: "index"` makes 0 chat-model calls, enforces RLS and Tier 0 masking on hydrate, and respects `token_budget`.

### LFC-2. Zero-token disambiguation and hydration hints (after LFC-1)
- Allow `fidelity: "index"` to combine with M7 `interactive: true` route sessions (`qualifying_question`, `route_session_id`, `selected_branch_id`) so MCP clients disambiguate ambiguous hubs at 0 LLM tokens before hydrating payloads.
- Add deterministic `hydration_hint` (`sufficient_at_index` | `hydrate_local_notes` | `hydrate_external_source`) derived from `ring`, `effective_tier`, `contradictions`, `max_hops`, `ambiguity`, and `external_ref_id`.
- **Exit:** MCP test runs a 2-step disambiguation (`index` -> `awaiting_clarification` -> resume) using 0 chat tokens and asserts expected `hydration_hint` values across `core`, `contradicts`, and external-pointer fixtures.

### LFC-3. External context-graph projection and sync adapter (after m7-v2-topology merge with main)
- Build projection adapter + worker sync job ingesting high-fidelity external process graphs (MCP/JSON export) into compact `atomic_notes` + typed `memory_edges`, preserving `external_ref_id`, `source_uri`, and `content_hash` (ADR-0003 D1).
- Idempotent re-sync: skip unchanged hashes; update changed nodes via append-only `superseded_by` revisions carrying forward active edges; enforce strict JSON schema validation on untrusted input (ADR-0005 D5).
- **Exit:** fixture test projecting a 25-step process graph with exceptions yields compact summary cards + intact edges; unchanged re-sync is a no-op; mutating one step creates a single `superseded_by` revision with zero duplicate active nodes.

### LFC-4. Targeted external hydration bridge and governance audit (after LFC-3)
- Add `procedural_detail_required` trigger/flag alongside M7 escalation triggers (`contradictions`, `max_hops == 3`, `ambiguity`).
- Default pointer handoff (`external_ref_ids`, `source_uris`, `conflict_note_ids`) plus optional MCP federation proxy enforcing Tier 0 `OutputGate` masking, host allow-list, egress consent (ADR-0004 D4–D5), and `lfc:external_hydration` audit log entries.
- **Exit:** end-to-end test against a mock upstream high-fidelity MCP server verifies routine queries make 0 upstream calls, procedural/contradiction queries fetch only 1–2 targeted upstream nodes, and Tier 0 masking + audit chain entries are enforced.

### LFC-5. Token-consumption benchmarks and compression telemetry (after LFC-4; feeds M8)
- Add `bench/token-savings.ts` comparing baseline raw high-fidelity graph prompting against tiered `zgres` LFC (`index` -> optional disambiguation -> targeted `hydrate`/external fetch) across a mixed workload.
- Report `p50`/`p95` input tokens per query, Tier 1 rule accuracy (F1), hydration rate, and `core`-ring compression ratio across sleep cycles; expose summary on `GET /v1/metrics/context-efficiency`.
- **Exit:** `bench/token-savings.ts` runs reproducibly in CI (stub mode) and locally, with evidence in `docs/bench/LFC.md` targeting >= 60% input token reduction on mixed workloads and < 1% Tier 1 rule accuracy regression.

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
