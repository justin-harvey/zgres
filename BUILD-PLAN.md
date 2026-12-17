# Zettel-Gres (zgres) Build Plan

Source specs: `docs/spec/01` to `05` plus the architecture diagrams (`docs/spec/00 *.jpg`).
Target repo: https://github.com/justin-harvey/zgres (public, empty as of 2026-12-13).
Written 2026-12-13.

## What we are building

A relational graph-memory engine for small local LLMs:

- **Storage:** PostgreSQL 16 + pgvector 0.8 holds an append-only Zettelkasten of atomic notes, typed edges with Hebbian weights, tags with tiered criticality, and a governance audit log.
- **Online path:** capture-first ingest, hybrid HNSW + FTS entry search with RRF, recursive-CTE multi-hop traversal, synthesis by a small in-RAM model, a deterministic post-check governance gate, and an SSE answer stream.
- **Offline path:** a sleep-cycle worker that dedupes, prunes, decays, fixes tag drift, resolves contradictions and migrates rings. A cross-family teacher model is allowed to output JSON verdicts only.
- **Interfaces:** REST `/v1/...` with each endpoint mirrored 1:1 as an MCP tool.

The specs' own V1/V2 split (doc 04 §3.1) is kept. **V1 Lean MVP = M0 to M6.** V2 topology and evaluation = M7 to M8.

## Stack decisions (defaults, change any before M0 closes)

| Area | Choice | Why |
|---|---|---|
| Language | TypeScript on Node 24 (pnpm workspaces) | Doc 05 already specifies the post-check evaluator in TS for `zettel-api` |
| API | Fastify + zod schemas, SSE | Lightweight, streaming-friendly, schemas reused by MCP |
| MCP | Official `@modelcontextprotocol/sdk`, stdio + Streamable HTTP | Doc 04: every endpoint maps to a `tool_*` |
| DB migrations | Plain SQL files + a tiny runner (or `dbmate`) | DDL is spec'd as raw SQL, triggers and RLS must stay readable |
| DB tests | `node:test` + `pg` against a `pgvector/pgvector:pg16` container, each case in a rolled-back transaction (pgTAP is not in the image, ADR D13) | Tier 0 invariants are enforced in SQL, so test them against real roles |
| Inference | llama.cpp server, **two containers** (chat + embeddings) | One server process serves one model; `LLAMA_ARG_MODEL_EMBED` in doc 04 is not a real llama.cpp setting |
| Default hardware profile | **CPU** (this box: 12 cores, 31 GB RAM, no NVIDIA GPU) with an optional `gpu` compose profile | Doc 04's compose assumes CUDA |
| Teacher model | Pluggable: external API (cross-family, e.g. Claude) by default, local llama.cpp optional | Qwen3-30B-A3B is the same family as the Qwen3 embedder and is also listed as the online escalation model, which violates `anchor:prefer_cross_family_teacher`; a 30B local model is also tight in 31 GB RAM |
| CI | GitHub Actions, pgvector service container, stub LLM (deterministic fake) | Real models are too heavy for CI; model-backed tests run locally / nightly |
| Release / "deploy" | GHCR images (`zgres-api`, `zgres-worker`, `zgres-db` with migrations baked in), `docker compose up` quick start, tagged releases | Self-hosted product; no hosted service implied by the spec |

## Spec reconciliation (M0 deliverable: `docs/adr/0001-spec-reconciliation.md`)

The five docs disagree in places. These get decided once, in writing, before code:

1. **Table names.** `memory_edges` (doc 02) vs `note_edges` (doc 04) vs `raw_notes` (doc 03). Use doc 02 (`atomic_notes`, `memory_edges`).
2. **Edge types.** Doc 04 ingest returns `topical_association`, which is not in doc 02's CHECK list. Add it as the ingest-time provisional type.
3. **Where tier lives.** Doc 04 Test Case 1 does `INSERT ... tier = 0` on `atomic_notes`, but doc 02 derives tier from tags. Add a denormalised `effective_tier` on `atomic_notes` (min tier of its tags, kept by trigger) so triggers and traversal weighting are cheap.
4. **Tier 0 trigger coverage.** Doc 02 only protects `tags`. Docs 04/05 need: `atomic_notes.content` append-only for every note (`axiom:raw_note_immutability`), Tier 0 notes undeletable, error code `ERR-T0-IMMUTABLE`, worker role can never set the override (`axiom:no_self_escalation`).
5. **Missing columns/tables.** `tenant_id` + RLS (`axiom:tenant_isolation`), `human_verified` / `verified_by` (15% floor), `quarantine_expires_at`, `atomic_notes_archive` (partitioned), `memory_edges_history`, `system_event_log`, a revisions model for "append-only delta revisions".
6. **Grace period.** 14 days (docs 03, 05) vs "30-day quarantine grace" (doc 04 audit example). Use 14 days, configurable in `system_config`. Doc 05 says `status = 'archived'` but the enum has no `archived`; map to `pruned`.
7. **Tier numbers.** Tier 1 logic weight 0.80 vs 0.75 to 0.90; Tier 2 decay 0.01 (doc 02) vs 0.05 (doc 03) vs a 45-day normalisation window. Make all of it `tag_rulesets` / `system_config` data and pick one default set.
8. **Query B (traversal).** The anchor member joins `memory_edges` on `target_note_id = seed`, so a seed with no inbound edges returns nothing; and the recursive term references the CTE inside a ranked subquery, which PostgreSQL may reject. Spike on real PG16 first; fallback is a PL/pgSQL frontier loop with the same semantics.
9. **Latency targets.** "<250 ms synthesis initiation" assumes a GPU. On CPU, keep the DB budgets (p95 traversal <45 ms at 100k) as hard gates and treat time-to-first-token as a measured, profile-specific number.
10. **"Tamper-evident" audit log.** Doc 02 is a plain table. Add a hash chain (prev_hash, row_hash) in M4 and an RFC 9162-style Merkle checkpoint in M8 (a plain hash chain accepts a re-chained truncation).

## Repo layout (target)

```
zgres/
  db/migrations/      0001_extensions.sql ... (idempotent, forward-only)
  db/seed/            tier0_tier1_constitution.sql (doc 05 §4)
  db/tests/           node:test DB suites
  packages/core/      shared types, zod schemas, RuleExpression, config
  packages/store/     DB access shared by api and worker (tx runner, ingest pipeline)
  packages/api/       Fastify zettel-api (REST + SSE)
  packages/mcp/       MCP server wrapping the same handlers
  packages/worker/    sleep-cycle jobs + reconsolidation consumer
  packages/llm/       llama.cpp / external-teacher / stub clients
  packages/cli/       zg audit, zg ingest, zg sleep (ops CLI)
  bench/              synthetic 100k corpus gen, latency + multi-hop eval
  deploy/             docker-compose.yml (cpu default, gpu profile), Dockerfiles
  docs/spec/  docs/adr/  BACKLOG.md  HANDOFF-*.md
```

## Milestones

Each milestone ships as one or more PRs to `main`, with CI green and an exit gate that is tested, not asserted.

### M0. Repo bootstrap and spec reconciliation
- Initial commit: specs (docx + extracted md), this plan, README, LICENSE (decide), `.gitignore` (models/ excluded).
- ADR-0001 resolving the 10 items above.
- pnpm workspace skeleton, lint/format/typecheck, GitHub Actions running on a pgvector service container.
- `deploy/docker-compose.yml` with `zettel-db` only, healthy on `docker compose up`.
- **Exit:** CI green on an empty test; `docker compose up zettel-db` healthy; ADR merged.

### M1. Schema, Tier 0 guardrails, constitution seed (Phase 1a)
- Migrations for all doc 02 tables plus the ADR additions; indexes from doc 02 §4; pgvector >= 0.8 check.
- Triggers: tag Tier 0 protection, `atomic_notes.content` append-only, Tier 0 note undeletable, quarantine-grace guard, no-self-escalation (role-based: `zg_api`, `zg_worker`, `zg_admin`; override GUC only honoured for `zg_admin`).
- RLS on every table keyed by `app.current_tenant_id`, default deny.
- Doc 05 seed: 10 Tier 0 axioms + 9 Tier 1 anchors as both `tags.rule_expression` and human-verified `atomic_notes`, linked via `note_tags`.
- **Exit:** DB tests cover doc 04 Test Case 1 (UPDATE and DELETE on a Tier 0 note both raise `ERR-T0-IMMUTABLE` and roll back), worker role cannot elevate, cross-tenant SELECT returns 0 rows, seed is idempotent.

### M2. Embeddings and capture-first ingest (Phase 1b)
- `packages/llm`: embedding client for llama.cpp (Qwen3-Embedding-0.6B, 1024-d) + deterministic stub for CI.
- `POST /v1/memories/ingest`: insert first, always (no pre-mute), then compute embedding, ring assignment (`ring_hint`, exterior default for speculative), 33% likeness gate (doc 02 Query D) with `HEBBIAN_REINFORCE_EXISTING` path, provisional `topical_association` edges from kNN.
- Ingest-scope Tier 0 rules run but never drop the raw row (they quarantine/flag).
- Compose gains `llm-embed` (CPU).
- **Exit:** doc 04 Test Case 2 first half (contradictory text returns 201 with `note_id`); embed-failure still persists the raw note and enqueues a retry; likeness-gate unit tests on calibrated scores.

### M3. Hybrid recall, multi-hop traversal, synthesis stream (Phase 2)
- Query A (RRF hybrid search) with `hnsw.iterative_scan`.
- Query B traversal after the spike in ADR item 8; `max_hops`, `max_forks` (default 3, max 6), weight floor 0.05, cycle guard.
- Context builder honouring `token_budget`, citation IDs embedded per note.
- `POST /v1/memories/recall` SSE: `traversal_trace`, `delta`, `complete` (qualifying questions wait for M7).
- `GET /v1/graph/neighborhood/{note_id}`.
- Compose gains `llm-chat` (SmolLM3-3B Q4_K_M, CPU).
- `bench/`: synthetic 100k-note corpus generator with seeded graph.
- **Exit:** doc 04 Test Case 3 (A->B->C->A terminates at max_hops 5); p95 DB traversal <45 ms for 3 hops at 100k notes on this machine; TTFT measured and recorded per hardware profile.

### M4. Post-check governance gate and async reinforcement (Phase 3)
- Doc 05 §5 evaluator: `regex_deny` (inline, sentence-buffered during SSE), `structural_check` (`require_valid_citation_uuids`), `semantic_veto` (buffered checkpoint, sync-gated before `complete` when Tier 0/1 tags are active), Tier 0 veto + redraft with fallback prompt, Tier 1 flag-and-disclose.
- `governance_status` SSE event; `governance_audit_log` writes with hash chain.
- Reconsolidation queue publisher after first chunk; worker consumer applies doc 02 Query C (cited boost, ignored nudge); `friction_flag` events.
- **Exit:** a red-team fixture set where 100% of Tier 0-contradicting synthetic claims are blocked; secret regex masks GitHub/AWS/JWT/PEM samples; touch processing adds no measurable p95 to recall; audit chain verifies.

### M5. Sleep cycle V1 and governance audit API (Phase 4)
- Worker framework: watermark batching (`last_consolidated_at`), `sleep_max_batch_size`, `sleep_lag_minutes` metric, short atomic transactions, cron (`0 */4 * * *`) + `POST /v1/workers/sleep-cycle/trigger` with `dry_run`.
- Teacher client (external cross-family by default) with JSON-schema-validated verdicts only; any prose rewrite is rejected. ADR-0002 (Accepted at M5) makes the verdict seam the standard per-tenant ladder: teacher mode `none`/`api`/`agent`/`local`, consent before text leaves, `shadow` then `supervised`, Tier 0/1 always escalates. Operator steps in `docs/runbooks/sleep-cycle-tenant-onboarding.md`.
- Jobs: 1 dedupe (cos >= 0.92 + teacher verdict, `duplicate_of`, superseded), 2 noise (moved in from M7 for Test Case 4, ADR-0001 D17), 4 decay + edge pruning to `memory_edges_history`, 5 contradictions (T2 vs T2 auto-supersede, anything touching T1/T0 escalates with `requires_review`), quarantine lifecycle (14-day grace, pruned, 90-day archive move).
- `GET /v1/governance/audit`, `POST /v1/governance/audit/{id}/resolve`.
- **Exit:** doc 04 Test Case 2 second half (contradiction quarantined or low-confidence with full audit trace); 10,000 pending notes consolidate within one window while ingest stays up; Test Case 4 (500-note corpus, 10 cycles, 100% Tier 1 retention, F1 delta <1%).

### M6. MCP server and v0.1.0 release (V1 Lean MVP shipped)
- `packages/mcp`: `tool_memory_ingest`, `tool_memory_recall` (returns final text + citations, not SSE), `tool_graph_neighborhood`, `tool_sleep_cycle_trigger`, `tool_governance_list_audit`, `tool_governance_resolve_audit` (resolve is admin-scoped).
- Auth: API keys mapped to tenant + role; JWT path documented for Supabase/Kong (doc 04 §2.1).
- Dockerfiles, GHCR publish workflow on tag, `docker compose up` quick start with a model-download script.
- README quick start, API reference, governance runbook (doc 05 §6 procedures A to C as `zg` CLI commands).
- **Exit:** clean clone to working recall in one documented command sequence on a CPU box; MCP tools exercised from Claude Code against the local stack; `v0.1.0` tagged, images on GHCR.
- **As built (2026-12-14, ADR-0001 D18):** MCP SDK v2 (`@modelcontextprotocol/server`), plus `tool_sleep_cycle_status` and a `sleep-agent` profile; one `zgres` image instead of three, migrations run by a one-shot compose service; `zg` procedures live in SQL (migration 0013); Supabase hardening by revoke (migration 0014). Clean-clone recall passed (`docs/bench/M6.md`); the Claude Code exercise and the `v0.1.0` tag wait on Justin.

### M7. V2 topology
- Job 6 ring migration (exterior -> connective -> core promotion, stale core demotion, 20% core cap and 60% exterior alerts).
- Interactive decision-tree routing: `branch_ambiguity_margin`, `route_sessions` (15 min TTL, HTTP 410 on expiry), `qualifying_question` SSE event, `selected_branch_id` resume, `interactive=false` auto-pick.
- Two-tier online cascade: escalate when contradictions > 0, hops == 3, or ambiguity high; escalation model must be a different family from the teacher. Per Justin (2026-12-16) the escalation model is a per-tenant setting, not a fixed model: M7 needs only ESC-1 (plumbing, stub, env default); ESC-2 to ESC-5 (tenant policy, test and shadow, admin API, configuration page) are specced in ADR-0004.
- Job 3 tag hygiene (synonym canonicalisation at cos >= 0.88, hub tags over 15% flagged for split).
- 15% human ground-truth floor enforced per cluster (pauses inward promotion and contradiction verdicts, logs escalation; pruning continues, ADR-0001 D22).
- **Exit:** ring telemetry stable over a 10-cycle run; route-session tests incl. TTL expiry; floor breach pauses ring promotion and pending contradiction verdicts in a test cluster while pruning continues (amended by ADR-0001 D22, Justin, 2026-12-16).
- **Done (2026-12-16, on `m7-v2-topology`, awaiting merge to `main`):** all M7 items and exit gates verified (`docs/bench/M7.md`, `HANDOFF-2026-12-16-m7.md`): ground-truth floor (0015, D20; `zg note verify`, `zg floor status`), ring migration (0016, D21; 10-cycle stability exit check in `db/tests/rings.test.ts`), pruning under the floor (0017, D22; only promotion and pending contradiction verdicts pause, covered by `db/tests/floor.test.ts`), Job 3 tag hygiene (0018, D23; hubs flagged, split deferred), interactive route sessions + `qualifying_question` (0019, D24; REST + MCP pause/resume, 410 expiry, worker sweep in `db/tests/route_sessions.test.ts`), and two-tier online cascade plumbing (ESC-1, ADR-0004; `EscalationModel` seam with `openai_compatible` + `stub`, env config, all three triggers, timeout/error fallback, REST + MCP disclosure, `system_event_log` rows, covered by `db/tests/escalation.test.ts`). Gates on clean DB: 69/69 unit, 107/107 DB.

### M8. Evaluation, observability, hardening (Phase 5)
- Multi-hop benchmark vs flat RAG on a public multi-hop set (MuSiQue or 2WikiMultiHopQA subset) plus the synthetic corpus; report F1 and latency.
- 10-cycle drift suite in CI nightly.
- Audit dashboard (small web UI or TUI) over `/v1/governance/audit` and ring health.
- OpenTelemetry traces + Prometheus metrics (`sleep_lag_minutes`, ring ratios, gate verdicts, p95s).
- Merkle checkpoint over the audit chain; security review of RLS, roles and the override path.
- **Exit:** doc 04 Phase 5 gate (20%+ F1 over flat RAG on multi-hop, zero Tier 0/1 anchor loss across 10 cycles); `v1.0.0` release.
- **Done (2026-12-17, on `m8-eval-observability-hardening`, awaiting merge to `main`):** RFC 9162 Merkle audit checkpoints (`0030_m8_merkle_checkpoints.sql`, `zg audit checkpoint`, `zg audit verify`), Prometheus `/metrics` + W3C/OTLP tracing, `GET /v1/governance/health` + `zg dashboard show` / `zg rings status`, schema-wide RLS/role/override security hardening (`db/tests/m8_merkle_and_security.test.ts`, `docs/security/M8-security-review.md`), multi-hop vs flat RAG evaluator (`bench/multihop-eval.ts`), and 10-cycle nightly drift suite (`bench/drift-suite.ts`, `.github/workflows/nightly-drift.yml`). Evidence in `docs/bench/M8.md`; handoff in `docs/handoffs/HANDOFF-2026-12-17-m8.md`. Gates on clean DB: 146/146 unit, 136/136 DB.

## Risks to watch

- **CPU latency.** SmolLM3-3B on 12 CPU cores will not hit 250 ms TTFT. DB budgets stay hard; model budgets are reported honestly per profile.
- **Semantic checks on a small model.** `semantic_veto` needs a judge. Use deterministic layers first, the teacher or a small classifier second, and never the same model that wrote the answer.
- **Benchmark claim.** "20%+ F1 over flat RAG" is a hypothesis. If the result is negative, report it as negative.
- **Model licensing/downloads.** Weights stay out of git; a script fetches pinned GGUFs with checksums (`anchor:dependency_provenance`).

## Working agreement

- One milestone in flight; each closes with a `HANDOFF-YYYY-MM-DD-<milestone>.md` and an updated `BACKLOG.md`.
- Never `git add -A`; push with the inline token header pattern.
- Doc text in the repo avoids em dashes.
