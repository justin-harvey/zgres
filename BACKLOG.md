# BACKLOG

Living list of open items. Milestone scope lives in `BUILD-PLAN.md`; this file tracks open engineering work across milestones.

## ▶ NEXT SESSION PICKUP
- **Updated:** 2026-12-17 · **Branch:** `cc-4-conflict-cards` (from `main` @ `6c6866d`, local, not pushed, not merged).
- **Verified gates (2026-12-17, fresh scratch DB `zgres_cc4cards` migrated 0001 to 0029):** `pnpm typecheck` (0 errors), `pnpm test` 147/147 unit, `pnpm test:db` 133/133 (incl. new `db/tests/cc4_conflict_cards.test.ts`). Local `zettel_gres` is migrated through `0029_cc4_conflict_cards.sql`. Biome: warnings only (non-null assertions in the new test, same style as the CC-4 test). Browser-verified headless at 1440 and 390: two cards render side by side, Keep B with a reason, the locked-rule confirm dialog, Both true scoped editor, empty state, two `conflict:*` audit rows, no console errors.
- **Landed this session:** the **CC-4 conflict card** (ADR-0005 CC-4): one side-by-side card per contradicting note pair, four actions (keep A, keep B, reconcile, both true in different cases), loser superseded never deleted, `conflict:<action>` audit row, resolving is not locking, superseding a locked rule needs explicit owner/admin confirmation.
- **Next concrete step:** Justin reviews the branch and says whether to merge to `main`; then **CC-6 dashboards**. Conflict-card follow-ups are listed under CC-4 below.

## Next up
- **Done:** M0 to M7 and Multi-Channel SME (`SME-0` to `SME-6`) are merged to `main`, with `v0.1.0` published to GHCR (`ghcr.io/justin-harvey/zgres:0.1.0`, MIT) and a read-only demo at `https://z-gres.netlify.app`.
- **M4 (done):** post-check gate, `governance_status`, hash-chained audit rows, touch queue + worker Query C, migration 0011 (amended Tier 0 secret/PII/harm rules). Exit evidence in `docs/bench/M4.md`; decisions in ADR-0001 D16; handoff in `docs/handoffs/HANDOFF-2026-12-14-m4.md`.
- **M5 (done):** sleep cycle V1 and the governance audit API. Migration 0012; ADR-0002 accepted as the standard per-tenant ladder; decisions in ADR-0001 D17; operator steps in `docs/runbooks/sleep-cycle-tenant-onboarding.md` (`pnpm sleep:tenant`); exit evidence in `docs/bench/M5.md`; handoff in `docs/handoffs/HANDOFF-2026-12-14-m5.md`.
- **M6 (done):** MCP server (memory and sleep-agent profiles, official SDK v2), shared `runRecall` pipeline, `zg` admin CLI over migration 0013 (doc 05 Procedures A to C, applying approved Tier 0/1 verdicts, parked ingest re-queue), container image + compose `app` profile + `deploy/quickstart.sh`, GHCR release workflow (tags only), migration 0014 Supabase hardening, `pnpm db:logins`. Decisions in ADR-0001 D18; evidence in `docs/bench/M6.md`; handoff in `docs/handoffs/HANDOFF-2026-12-14-m6.md`.
- **Name spelling (done 2026-12-15):** Zettel-Gres everywhere, including the diagrams, spec files, MCP server name and the `zettel_gres` database; frozen exceptions and the upgrade step for `v0.1.0` deployments are in ADR-0001 D19.
- **M7 (done, merged to `main` 2026-12-16):** V2 topology (BUILD-PLAN.md M7). Exit evidence in `docs/bench/M7.md`; handoff in `docs/handoffs/HANDOFF-2026-12-16-m7.md`; decisions in ADR-0001 D20 to D24 and ADR-0004. Order completed: ground-truth floor (0015), ring migration (0016), pruning under floor (0017), Job 3 tag hygiene (0018), route sessions + `qualifying_question` (0019), two-tier cascade plumbing (ESC-1).
  - **Open from M7:** parallel-path compression (Job 6); `zg rings status` CLI; hub tag split (Job 3); recall/ingest alias resolution; M8 real-model ring stability and threshold calibration.
  - **Flow D calibration (from UX-27, 2026-12-17, `f480a4d`):** perimeter-vs-established folds and conflicts now use a 0.20 gate (ADR-0003 D8), but perimeter-vs-perimeter clustering keeps the spec's 0.33, which is loose for Qwen3-Embedding (unrelated same-company notes sit at 0.25 to 0.30). Revisit with a teacher or a larger real corpus in M8.
- **Multi-Channel SME (SME-0 to SME-6 done and merged to `main`, 2026-12-16):** `SME-0` (`docs/adr/0003-multi-channel-sme.md` Accepted), `SME-1` (`0020_sme_foundation.sql`, `packages/sme`, `/api/v1/events/ingest` + `/api/v1/memory/graph`), `SME-2` (`0021_sme_router_escalation.sql`, Layer 3 router + confidence gate + multi-hop traversal, Layer 4 escalation state machine + `zg_sme_resolve_escalation`), `SME-3` (`DiscordAdapter`, `SlackAdapter`, `TwilioAdapter`, `EmailAdapter`, `/api/v1/identities`, `/api/v1/webhooks/*`), `SME-4` (`0022_sme_compaction_wiki.sql`, Flow D compaction, versioned `wiki_documents` SOP compiler, `compaction_runs` diff summary, `sme_query_events` deflection telemetry), `SME-5` (`0023_sme_clickup_artifacts.sql`, `ClickUpAdapter`, Scheduled Doc Diff Sync, Flow D overnight SOP drift detection), and `SME-6` (`packages/control-center`, zero-dependency utilitarian Control Center SPA + Memory Orb at `/app`, landing page at `/`, read-only public demo on Netlify).
- **Escalation model configuration (ADR-0004, Proposed 2026-12-16):** option D. **ESC-1 done** (`f1a7dc3`); **ESC-2 to ESC-5 done** inside CC-2 (merged to `main`, `013170c`).
- **Control Center, setup wizard and agent-assisted population (ADR-0005, Proposed 2026-12-16):**
  - **CC-1 (done, merged to `main`, 2026-12-16):** migration `0024_tenant_members.sql` (`owner`/`admin`/`member` roles, RLS, last-owner guard, `zg_user_tenants`, `zg_create_tenant_with_owner`), Supabase Auth JWT verification (HS256 + RS256/ES256 JWKS) in `packages/api`, role checks on `/api/v1/*` and `/v1/*`, `/api/v1/auth/*` + `/api/v1/tenants*` routes, and sign-in + SME switcher + team management in `packages/control-center` at `/app`. Gates: 112/112 unit, 126/126 DB (incl. cross-tenant isolation & role tests in `db/tests/cc1_auth.test.ts`).
  - **CC-2 (done, merged to `main`, 2026-12-16, `013170c`):** migration `0025_cc2_setup_secrets_escalation.sql` (workspace profile columns, AES-256-GCM envelope-encrypted `tenant_secrets` with hash-chained audit, `tenant_escalation_policy` with two-way `ERR-CROSS-FAMILY` + `ERR-EGRESS-CONSENT` guardrails, `escalation_shadow_results`, `escalation_usage_events`), `AnthropicEscalation` + SSRF host allow-list + canary `testEscalationConnection` in `packages/llm`, per-tenant cascade + background shadow mode + hourly/monthly cap fallback in `runRecall`, workspace `/api/v1/settings/*` & `/api/v1/secrets/*` + ESC-4 `/v1/admin/tenants/:id/escalation*` routes, `zg escalation` CLI subcommands, and Control Center 5-step Setup Wizard + Settings & Keys view. Gates: `pnpm typecheck`, 123/123 unit, CC-2 & ESC-4 DB integration tests in `db/tests/cc2_setup_escalation.test.ts`.
  - **CC-3 (done, merged to `main`, 2026-12-17):** migration `0026_cc3_document_import_review.sql` (`import_jobs`, `proposed_notes`, `zg_review_decide_proposal`, `zg_ground_truth_live_status`), zero-dep Markdown/TXT/HTML/DOCX/PDF parser + heading chunker (`packages/core/src/document-import.ts`), strict-JSON untrusted-input `AnthropicExtractor` + `StubExtractor` (`packages/llm/src/extractor.ts`), `packages/store/src/import-review.ts`, `/api/v1/imports/*` + `/api/v1/review/*` routes (`packages/api/src/import-routes.ts`), and Control Center document upload/extract + unified Review Queue with bulk actions and live 15% ground-truth floor meter. Gates: `pnpm typecheck`, 133/133 unit, 22/22 DB integration tests incl. `db/tests/cc3_document_import.test.ts` (seeded handbook -> review queue -> bulk approve -> lifts 15% floor & unpauses sleep cycle + re-upload in-place revisioning).
  - **CC-4 (done, merged to `main`, 2026-12-17, `c013407`):** migration `0027_cc4_interview_mode.sql` (`interview_sessions`, `interview_messages`, `proposed_notes.interview_session_id` + `suggest_lock_as_rule`, `zg_interview_scan_gaps()`), strict-JSON zero-tool `AnthropicInterviewer` + `StubInterviewer` (`packages/llm/src/interviewer.ts`), `packages/store/src/interview.ts`, `/api/v1/interviews/*` routes (`packages/api/src/interview-routes.ts`), and Control Center Interview view + Setup Wizard Step 4 Interview tab + one-click owner/admin "Approve & lock as rule" (Tier 1 `sme:founder_rule` in Memory Radar `core`). Gates: `pnpm typecheck`, 137/137 unit, 23/23 DB integration tests incl. `db/tests/cc4_interview_mode.test.ts` (seeded contradiction/unverified/thin gaps -> interview -> review queue -> explicit lock as rule -> visible in Memory Radar core).
    - **Conflict card (done 2026-12-17, branch `cc-4-conflict-cards`, not merged):** migration `0029_cc4_conflict_cards.sql` (`zg_conflict_list`, `zg_conflict_resolve`), `packages/store/src/conflicts.ts`, `GET /api/v1/review/conflicts` + `POST /api/v1/review/conflicts/:id/resolve`, Review queue **Conflicts** tab. Exit test `db/tests/cc4_conflict_cards.test.ts`. Decisions in ADR-0005 CC-4. Handoff `docs/handoffs/HANDOFF-2026-12-17-cc4-conflict-cards.md`.
      - **Follow-ups (not started):** (a) in-session catch in the interview agent when an answer contradicts an earlier answer or an existing note (ADR-0005 CC-4 first bullet); (b) demo deploy needs migration 0029 on the demo Supabase and the Netlify function to route `/api/v1/review/conflicts*` (the tab stays empty on the read-only demo until then); (c) reconciled and scoped notes do not inherit `external_ref_id`, so re-uploading the same document section proposes a new note instead of a revision; (d) pre-select a suggested side on the card once the local Qwen judge below is proven.
  - **Proposed: local Qwen judge for contradictions (not started, 2026-12-17).** Auto-pick or pre-select the prevailing note with a local Qwen3 chat model (4B or 8B GGUF, CPU) as the llama.cpp teacher (`ZG_TEACHER_LOCAL_URL` / `ZG_TEACHER_LOCAL_MODEL`; `ContradictionVerdict` already carries `prevailing_id`, `resolution`, `confidence`, `reasoning`). Qwen3-Embedding cannot judge; it only scores similarity. A Qwen judge over the SmolLM3 student is also cross-family (ADR-0004).
    - **Step 1 (shadow only, no behaviour change):** add a Qwen3 chat container to compose, run the contradictions job in ADR-0002 shadow on the Tidewell planted conflict plus a 20 to 30 pair labelled set, report agreement and confidence calibration.
    - **If it holds up:** auto-apply only on Tier 2 unverified pairs with confidence >= ~0.85 that agree with the deterministic order (human_verified, then recency for changing state, then source authority); otherwise pre-select the pick on the CC-4 conflict card ("Suggested: keep B (0.72), because ..."). Never for locked rules or Tier 0/1 (ADR-0002). Every auto-pick supersedes (never deletes) and shows in the Morning Diff with Undo.
    - **Needs Justin:** relaxing ADR-0005's "never auto-pick" to "auto-pick only Tier 2 unverified above the bar, otherwise suggest" (amend ADR-0005 CC-4 when decided).
  - **CC-5 (done, merged to `main` 2026-12-17, `88ea2c0`):** migration `0028_cc5_platform_connections.sql`, bot-credential install verified live, per-connection signed webhooks, backfill through the Flow A gate + extraction agent into `proposed_notes`, live-capture toggle, disconnect with keep/remove notes. Decisions in ADR-0005 CC-5. Exit test `db/tests/cc5_platform_backfill.test.ts`.
    - **Follow-ups (not started):** (a) hosted OAuth install for Slack / Discord / ClickUp (needs app credentials registered per platform; today the admin pastes bot credentials). (b) Discord live *passive* capture needs a Gateway relay: the interactions webhook only delivers slash commands and components, not channel messages (backfill works). (c) ClickUp: auto-register the task webhook against the connection URL via the API (today the admin creates it in ClickUp). (d) Tie live-captured notes to their connection so "remove notes" on disconnect can include them (today only backfilled notes are removed). (e) Move backfill to the worker with resume for very large ranges (today it runs in the API process; caps 25 channels / 366 days / 2000 messages per channel). (f) Real-workspace smoke test with a Slack test app before go-live.
  - **CC-6:** dashboards (Memory Radar, Escalation Inbox, Morning Diff, KPI, Simulator, audit history).
  - **Decided (Justin, 2026-12-16):** extraction and interview agent = Claude with consent; visual direction = utilitarian; hosted by us with each SME bringing its own Claude key; CC-1 extends the existing zero-dependency `packages/control-center` at `/app`.
- **Low-Fidelity Context & Progressive Hydration (ADR-0006, Proposed 2026-12-16):** `LFC-1` to `LFC-5` added below.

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
  - The dev database is `zettel_gres`, migrated through 0029.
  - `zg_bench` (1.6 GB) holds the 100k-note bench corpus. Drop it when you don't need it; `pnpm bench:corpus` rebuilds it in about 2.5 minutes. The M4 touch bench changed its edge weights and touch counts and set `atomic_notes` fillfactor 85 there (experiment); rebuild it before comparing recall latency with M3.
- **Environment for tests:** `DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD from deploy/.env>@127.0.0.1:<ZG_DB_PORT>/zettel_gres`, then `pnpm test:db`.
- **Real models:** set `ZG_EMBED_URL=http://127.0.0.1:8081` and `ZG_CHAT_URL=http://127.0.0.1:8082`. Without them the deterministic stubs are used.

## Recall quality (from `bench:recall-live`, 2026-12-16)
- **Edges too sparse for multi-hop.** Calibrate `ingest_edge_min_similarity` on Qwen3 (0.6 yields 1 edge per 26 notes), and/or add entity-overlap edges at ingest, and/or have the sleep cycle propose links. Re-run `pnpm bench:recall-live` after each change; target: two_hop and three_hop pass via `traversed_nodes > 0`.
- **Constitution crowds the 3 anchors** (9 of 24 context slots). Decide (Justin): gate constitution notes separately from the anchor count, or raise their similarity bar. ADR-0001 D15 says recall sees them; it does not say they should compete for anchors.
- **Citation rate** with SmolLM3 still about 1 in 3.

- **Demo seed findings (2026-12-16, `scripts/seed-demo.ts` on Qwen3 + SmolLM3):**
  - With 23 explicit links (weight 0.9 for chain links, 0.6 for associations) and `max_hops` 2, all 5 suggested questions answer correctly, including two- and three-note chains. With every link at 0.8, "EU data region" lost its context slot to loosely linked notes, so link weights matter more than hop count.
  - The SME router's `final_score` is a blend that can exceed 1, so the 0.85 confidence gate has no fixed meaning: with Qwen3 several team questions passed it and were answered instead of escalated, and a 1.01 threshold still let one through. Define the score's range, or gate on cosine similarity.
  - Clean-up (`runSmeCompaction`) on Qwen3 embeddings merged **11 of 44** distinct single-fact notes and flagged 3 conflicts; on the stub embedder it merged the 1 intended duplicate. The 33% likeness clustering is far too loose for real embeddings; calibrate it before any real tenant runs clean-up.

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

### SME-0. Spec reconciliation and ADR-0003 (done 2026-12-16)
- Done: source spec archived as `docs/spec/06 - Zettel-Gres_ Multi-Channel SME Backend Architecture & Developer Handoff Spec.{docx,md}`.
- Done: `docs/adr/0003-multi-channel-sme.md` Accepted covering D1 (extend `atomic_notes`/`memory_edges`, append-only ClickUp Doc revisions), D2 (Postgres-first idempotency and queue, Redis optional), D3 (`identities` + `zg_sme_resolve_escalation` preserving ADR-0001 D4), D4 (`packages/sme` + opt-in `/api/v1/*` plugin), D5 (webhook <40 ms ack + async fallback on CPU), D6 (Flow D on top of ADR-0002 sleep cycle), and D7 (signal-driven importance: chat prevalence via `mention_count` + explicit workflow severity/priority via `explicit_priority`).

### SME-1. Foundation, SME schema and ingestion gateway (Spec Phase 1, done 2026-12-16 on `sme-1-foundation`)
- Done: migration `0020_sme_foundation.sql` (numbered 0020 to avoid M7 `0015+` collisions) extending `atomic_notes` (`title`, `source_event_id`, `external_ref_id`, `content_hash`, `created_by_role`, `mention_count`, `explicit_priority`, active partial unique index) and `memory_edges` (`supports`, `refines`), plus RLS-isolated `tenants`, `identities`, `escalations`, `wiki_documents`, `compaction_runs`, `workflow_friction_events`, `sme_event_idempotency` (UNLOGGED), and `sme_ingest_queue`.
- Done: `packages/sme` (`ChannelEvent`, `ChannelOutboundAction`, `ArtifactContext`, `IChannelAdapter`, `SimulatorAdapter`, Flow A `evaluatePassiveMessage` noise gate, Postgres idempotency/queue/graph store, `ingestChannelEvent` gateway).
- Done: opt-in `/api/v1/events/ingest` and `/api/v1/memory/graph` routes in `packages/api/src/sme-routes.ts` (`ZG_SME_ENABLED=true` or `ServerDeps.sme.enabled`).
- Done: verified with `pnpm typecheck`, `pnpm lint`, 69 unit tests, and 77 DB integration tests (`db/tests/sme.test.ts` on isolated `zettel_gres_sme_test`).

### SME-2. Online SME router, confidence gate and escalation engine (Spec Phase 2, done 2026-12-16 on `sme-2-router-escalation`)
- Done: migration `0021_sme_router_escalation.sql` (`zg_sme_match_memory` ring-weighted vector search with bounded chat prevalence + workflow `explicit_priority` boost and active contradiction flag, `zg_sme_traverse_edges` 1-to-2 hop traversal, and `SECURITY DEFINER` `zg_sme_resolve_escalation` enforcing tenant ownership, pending state, verified founder/admin identity, Tier 1 `sme:founder_rule` core locking, and hash-chained `sme:escalation_resolved` audit rows).
- Done: `packages/sme/src/router.ts` (`evaluateConfidenceGate`, `matchSmeMemory`, `traverseSmeEdges`, `recordRecallTouches`, `synthesizeSmeAnswer`, `routeDirectQuery`) and `packages/sme/src/escalation.ts` (`createEscalation`, `listEscalations`, `resolveEscalation`, holding reply + founder approval card + loop-closure dispatch).
- Done: `packages/sme/src/gateway.ts` wired for Flow B (`direct_query` with 1.5 s `syncBudgetMs` fallback to `accepted_async`) and Flow C (`approval_action`), plus `GET /api/v1/escalations` and `POST /api/v1/escalations/:id/resolve` in `packages/api/src/sme-routes.ts`.
- Done: verified with `pnpm typecheck`, `pnpm lint`, 75 unit tests, and 80 DB integration tests (`db/tests/sme.test.ts` on isolated `zettel_gres_sme_test`).

### SME-3. Live multi-channel adapters (Spec Phase 3 / Priority 1, done 2026-12-16 on `sme-3-live-adapters`)
- Done: `packages/sme/src/adapters/discord.ts` (Ed25519 signature verification via `X-Signature-Ed25519`/`X-Signature-Timestamp`, Interactions API PING/commands/buttons/modals, native `thread_id` replies with automatic channel-mention fallback on 403/404, Rich Embeds + Button `MessageComponent` approval cards).
- Done: `packages/sme/src/adapters/slack.ts` (HMAC-SHA256 `X-Slack-Signature` + `< 300 s` replay window, Events API + `url_verification` handshake, `thread_ts` parent-child tracking, Block Kit interactive approval cards + URL-encoded `block_actions`/`view_submission` callbacks + DM open).
- Done: follow-on `packages/sme/src/adapters/twilio.ts` (`X-Twilio-Signature` HMAC-SHA1, daily conversation-window threading, plain-text cards with HMAC-signed short-code approval links) and `packages/sme/src/adapters/email.ts` (`X-Email-Signature` + SPF/DKIM/DMARC check, RFC `In-Reply-To`/`References` threading, HTML actionable templates + plain-text fallback).
- Done: cross-platform identity wiring (`upsertIdentity`, `listIdentities`, `deleteIdentity`, `findUserIdentities` + `/api/v1/identities` CRUD) and scoped raw-body webhook routes (`/api/v1/webhooks/{discord,slack,twilio,email}`) in `packages/api/src/sme-routes.ts` plus env-configured adapter wiring in `packages/api/src/main.ts`.
- Done: verified with `pnpm typecheck`, `pnpm lint`, 83 unit tests (`packages/sme/test/adapters.test.ts`), and 83 DB integration tests (`db/tests/sme.test.ts` on isolated `zettel_gres_sme_test`), including the full Discord -> Slack DM approval -> locked core rule -> cited Discord thread reply E2E exit test.

### SME-4. "Beauty Sleep" compaction extensions, living SOP wiki and deflection metrics (Spec Phase 4, done 2026-12-16 on `sme-4-compaction-wiki`)
- Done: migration `0022_sme_compaction_wiki.sql` (`atomic_notes.decayed_at` + partial decay candidate index, RLS-isolated `sme_query_events` table for executive deflection metrics).
- Done: `packages/sme/src/compaction.ts` (Flow D 24h perimeter `<= 0.33` cosine-distance clustering, optional cross-family `Teacher` deduplication & contradiction evaluation, automatic `contradicts` edge creation, Tier 2 tag normalization, prevalence/`explicit_priority` promotion to `active` + Tier 1 candidate surfacing, 30-day malleable decay into quarantine with `decayed_at` strictly skipping Tier 0/1 & `human_verified` rules, versioned Living SOP Markdown compilation in `wiki_documents` with verified `source_note_ids`, and `compaction_runs` audit diff summary).
- Done: query outcome telemetry wired in `packages/sme/src/gateway.ts`, REST routes (`GET /api/v1/wiki`, `GET /api/v1/wiki/:slug`, `GET /api/v1/compaction/latest`, `POST /api/v1/compaction/run`, `GET /api/v1/metrics/deflection`) in `packages/api/src/sme-routes.ts`, and opt-in worker post-consolidation hook (`ZG_SME_ENABLED=true`) in `packages/worker/src/main.ts`.
- Done: verified with `pnpm typecheck`, `pnpm lint`, 87 unit tests (`packages/sme/test/compaction.test.ts`), and 85 DB integration tests (`db/tests/sme.test.ts` on isolated `zettel_gres_sme_test`), including the 20-note overlap -> deduplicated active nodes -> higher deflection rate -> `compaction_runs` diff -> versioned SOP wiki exit test.

### SME-5. ClickUp and workflow artifact adapter extension (Spec Section 9 / Phase 5, done 2026-12-16 on `sme-5-clickup-artifacts`)
- Done: migration `0023_sme_clickup_artifacts.sql` (`atomic_notes.artifact_type` + partial index, RLS-isolated `sme_doc_sync_state` watermark table for Scheduled Doc Diff Sync).
- Done: `packages/sme/src/adapters/clickup.ts` (`ClickUpAdapter` implementing `IChannelAdapter` with HMAC-SHA256 `X-Signature` verification, `taskCommentPosted` Flow A passive capture with List/Folder/custom-field tagging, `taskCreated` / `taskStatusUpdated` `Blocked`/`Needs Founder` Flow B/C preflight & escalation, `Review -> Rework` `workflow_friction_events` capture, cited task-comment outbound dispatch, and ClickUp Docs API v3 client + inline comment helper).
- Done: `packages/sme/src/clickup-sync.ts` (`chunkMarkdownByHeading`, SHA-256 `content_hash`, `syncClickUpDocPage` append-only in-place revisioning via `superseded_by` carrying forward all active tags and `memory_edges` with zero duplicate active nodes, and `pollClickUpDocs` watermark poller).
- Done: Flow D overnight SOP drift detection (`ticket` vs `doc` cross-comparison creating `contradicts` edges, `diff_summary.stale_doc_sections`, optional inline ClickUp Doc proposed-change comments, and `diff_summary.workflow_friction_bottlenecks`) in `packages/sme/src/compaction.ts`, gateway friction routing in `packages/sme/src/gateway.ts`, `/api/v1/webhooks/clickup` & `/api/v1/artifacts/clickup/sync-docs` in `packages/api/src/sme-routes.ts`, env wiring in `packages/api/src/main.ts`, and scheduled ClickUp Doc sync poller in `packages/worker/src/main.ts`.
- Done: verified with `pnpm typecheck`, `pnpm lint`, 92 unit tests (`packages/sme/test/clickup.test.ts`), and 88 DB integration tests (`db/tests/sme.test.ts` on isolated `zettel_gres_sme_test`), covering in-place Doc diff sync with preserved edges, <1.5 s Needs Founder preflight + Slack DM unblock synced back to ClickUp, and overnight SOP drift + Review->Rework friction surfacing.

### SME-6. Control Center and frontend UI (Spec Section 11 / Priority 2, done 2026-12-16; extended by ADR-0005 CC-1 to CC-6)
- Done: workspace package `packages/control-center` (`@zgres/control-center`, `pnpm ui`) built strictly against the Section 6 REST API with zero backend schema changes and zero external runtime dependencies, later rebuilt in the utilitarian ADR-0005 style with the Memory Orb at `/app` and public landing page at `/`.
- Done: typed `SmeApiClient`, concentric `computeRadarLayout` geometry engine, XSS-safe `renderMarkdown` with clickable `[node:UUID]` citation pills, and zero-CORS HTTP static + `/api/v1/*` proxy server (`startControlCenterServer`).
- Done: verified with `pnpm typecheck`, `pnpm lint`, 96 unit tests, and 89 DB integration tests, including full end-to-end coverage of all six views through the Control Center proxy server.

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

## Known gaps / notes
- pgvector in the pinned image is 1.0.0, newer than the 0.8.x the specs target. `hnsw.iterative_scan = 'relaxed_order'` is accepted and used by recall (M3).
- Compose gives the database `shm_size: 1g`; Docker's default 64 MB `/dev/shm` makes parallel HNSW builds fail with SQLSTATE 53100. Production hosts need the same.
- Branch protection on `main` is not configured (repo admin setting).
- The migrator must be a superuser, or have CREATEROLE and be able to receive `zg_admin` (migration 0002 grants it).
