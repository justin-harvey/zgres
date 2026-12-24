# ADR-0003: Reconciling the Multi-Channel SME spec with Zettel-Gres

- Status: Accepted (2026-12-16, at SME-0). SME-1 proceeds in parallel with M7.
- Date: 2026-12-16
- Source spec: [docs/spec/06 - Zettel-Gres_ Multi-Channel SME Backend Architecture & Developer Handoff Spec.md](../spec/06%20-%20Zettel-Gres_%20Multi-Channel%20SME%20Backend%20Architecture%20%26%20Developer%20Handoff%20Spec.md) (docx archived alongside it)
- Related: ADR-0001 (spec reconciliation D1 to D19), ADR-0002 (sleep-cycle teacher ladder), BACKLOG `SME-0` to `SME-6`

## Context

Doc 06 specifies the Multi-Channel SME (Subject Matter Expert): a six-layer hub-and-spoke coworker runtime that ingests operational chatter passively from Slack, Discord, SMS/WhatsApp, Email, ClickUp and a simulator, answers employee questions from zgres memory, escalates gaps or contradictions to a founder's preferred channel with one-click approval cards, locks approved rulings into core memory, and compiles living SOP wikis during nightly "Beauty Sleep" compaction.

Doc 06 was written as a standalone handoff spec with its own starter migration (`001_init_zgres_sme.sql`). Meanwhile, Zettel-Gres (`zgres`) has already shipped M0 through M6 (`v0.1.0`) with migrations `0001` through `0014`, Tier 0/1 immutability guardrails, RLS, 1024-d Qwen3 embeddings, `runRecall`, the ADR-0002 sleep-cycle verdict seam, and the MCP server.

Building doc 06 as written would create a parallel memory graph (`memory_nodes` beside `atomic_notes`), add Redis as a required container, and weaken ADR-0001 D4's non-escalatable role model. This ADR reconciles the two specs so Multi-Channel SME builds directly on top of Zettel-Gres without breaking M0 to M8 invariants.

## Decisions

### D1. Unified memory store: extend `atomic_notes` and `memory_edges`, not parallel `memory_nodes`

We will not create a separate `memory_nodes` table. Multi-Channel SME reads and writes `atomic_notes`, `memory_edges`, `tags` and `note_tags` directly, with small additive migrations:

| Doc 06 concept | Zettel-Gres mapping | Notes |
|---|---|---|
| `memory_nodes` | `atomic_notes` | Keeps M1 triggers, RLS, FTS `search_tsv`, HNSW index and audit chain intact. |
| `ring_tier`: `perimeter` / `active` / `core` | `ring`: `exterior` / `connective` / `core` | Keep the existing `memory_ring` enum in SQL so M0 to M8 queries and benchmarks stay unchanged. Translate `exterior <-> perimeter` and `connective <-> active` at the SME API/serializer boundary. |
| `mutability = 'immutable'` | `ring = 'core'`, `human_verified = true`, `verified_by = 'founder:<id>'`, plus tenant-scoped Tier 0/1 tag (e.g. `sme:founder_rule`) | Reuses M1 `ERR-T0-IMMUTABLE`, `ERR-APPEND-ONLY`, and `ERR-LIFECYCLE-EXEMPT` triggers instead of adding a parallel trigger. |
| `embedding vector(1536)` | Keep `embedding vector(1024)` (Qwen3-Embedding-0.6B) | Preserves the local CPU stack and existing HNSW index. Changing embedding dimensions remains a separate model-migration path (BACKLOG M2). |
| `access_count` / `last_accessed_at` | `touch_count` / `last_touched_at` | Already updated by M4 reconsolidation; SME router reuses the same counters. |
| `decayed_at` | `status IN ('quarantined', 'pruned', 'superseded')` + `quarantine_expires_at` | Preserves the 14-day quarantine grace period (`axiom:quarantine_grace_period`) and 90-day cold archive. |
| `title`, `source_event_id`, `external_ref_id`, `content_hash`, `created_by_role` | Additive nullable columns on `atomic_notes` | `title` falls back to `summary` when null. Partial unique index on `(tenant_id, external_ref_id) WHERE external_ref_id IS NOT NULL AND status = 'active'`. |
| Chat prevalence and workflow priority | Additive `mention_count INT NOT NULL DEFAULT 1` and `explicit_priority SMALLINT` (nullable, normalized 1 to 4) on `atomic_notes` | Drives dynamic importance/relevance without mutating `content` (see D7). |
| `memory_edges.relation_type` (`supports`, `refines`, `contradicts`, `supersedes`) | Add `supports` and `refines` to existing `CHECK`; map `supersedes` -> `superseded_by`; `contradicts` already exists | Backward-compatible with all M1 to M6 edge queries. |

**ClickUp Doc in-place sync vs. `axiom:raw_note_immutability`:** Doc 06 §9.5 asks for heading updates to update the matching node without creating duplicate active nodes or severing edges. Because `atomic_notes.content` is strictly append-only (ADR-0001 D4), a Doc section change inserts a new active `atomic_notes` row with the same `external_ref_id` and new `content_hash`, marks the prior row `status = 'superseded'`, links them with a `superseded_by` edge, and carries forward active edges in the same transaction. Because the partial unique index filters `WHERE external_ref_id IS NOT NULL AND status = 'active'`, there is never more than one active node per Doc section and raw history stays tamper-evident.

**New SME-owned tables** (all tenant-scoped with `tenant_id UUID NOT NULL DEFAULT zg_current_tenant()` and RLS, except `tenants` which is the tenant registry):
- `tenants` (`id`, `name`, `founder_preferred_channel`, `settings`, `created_at`)
- `identities` (`id`, `tenant_id`, `internal_user_id`, `role`, `platform`, `platform_user_id`, `created_at`)
- `escalations` (`id`, `tenant_id`, `source_event`, `employee_question`, `detected_gap`, `candidate_node_ids`, `status`, `routed_platform`, `founder_response`, `locked_note_id`, `created_at`, `resolved_at`)
- `wiki_documents` (`id`, `tenant_id`, `slug`, `title`, `markdown_body`, `source_note_ids`, `version`, `updated_at`)
- `compaction_runs` (linked to `sleep_runs.id` via `sleep_run_id`, holding SME counts and `diff_summary`)
- `workflow_friction_events` (`id`, `tenant_id`, `platform`, `external_ref_id`, `friction_type`, `metadata`, `created_at`)

### D2. Postgres-first idempotency and async queue (no mandatory Redis)

Doc 06 specifies Redis (`idemp:{platform}:{event_id}`, 24h TTL) for webhook deduplication and an async queue for Flow A passive capture. Zettel-Gres is intentionally Postgres-only so self-hosted deployments stay small.

- Default to Postgres behind small `IdempotencyStore` and `EventQueue` interfaces in `packages/sme`:
  - `sme_event_idempotency`: `UNLOGGED` table keyed by `(tenant_id, platform, event_id)` with `expires_at` (default 24h), checked with `INSERT ... ON CONFLICT DO NOTHING RETURNING 1`, pruned periodically by `zettel-worker`.
  - `sme_ingest_queue`: durable Postgres queue table consumed with `FOR UPDATE SKIP LOCKED` by `zettel-worker` (same pattern as `reconsolidation_queue`).
- Keep Redis as an optional adapter behind the same interfaces for multi-region or high-volume deployments later. `deploy/docker-compose.yml` does not gain a mandatory Redis container.

### D3. Role and identity boundary (preserve ADR-0001 D4)

Doc 06 §10 uses `current_setting('app.current_user_role')` in a trigger to allow `founder`/`admin` writes to immutable rows. ADR-0001 D4 explicitly forbids trusting a session GUC alone (`zg_is_admin()` requires both `zettel.governance_override = 'human_admin'` and a `zg_admin` login that is not `zg_api` or `zg_worker`).

- Keep `zg_is_admin()` and all M1 triggers unchanged. `zg_api` never receives `zg_admin` and cannot bypass Tier 0 guardrails by setting a GUC.
- Platform users resolve through `identities` (`role IN ('founder', 'admin', 'employee', 'external')`).
- Prompt-injection gating runs in the Layer 2 gateway: `employee` and `external` events can only trigger read-only recall (Flow B) or create a `pending` escalation (Flow C); they can never write to `core` or `human_verified` notes.
- Resolving an escalation into a locked founder rule runs through a dedicated `SECURITY DEFINER` SQL function (`zg_sme_resolve_escalation`) granted to `zg_api` that verifies:
  1. the target `escalations` row belongs to `zg_current_tenant()` and is `pending`;
  2. the resolving `identity_id` belongs to the same tenant and has `role IN ('founder', 'admin')`;
  3. an audit row (`sme:escalation_resolved`) is written on the hash-chained `governance_audit_log` in the same transaction as the new `core` / `human_verified` note.

### D4. Package layout and API surface

- Add a new workspace package `packages/sme`:
  - canonical Zod schemas and TypeScript interfaces (`ChannelEvent`, `ChannelOutboundAction`, `IChannelAdapter`, `ArtifactContext`);
  - Layer 1 stateless channel adapters (`simulator`, `discord`, `slack`, `twilio`, `email`, `clickup`);
  - Layer 2 ingestion and normalization gateway (signature verification, identity lookup, idempotency, Flow A noise gate);
  - Layer 3 SME confidence router (wraps `runRecall` / ring-weighted search + 1 to 2 hop traversal + deterministic gate);
  - Layer 4 escalation state machine and outbound dispatch.
- Register the doc 06 Section 6 REST routes (`/api/v1/events/ingest`, `/api/v1/memory/graph`, `/api/v1/escalations`, `/api/v1/escalations/:id/resolve`, `/api/v1/wiki`, `/api/v1/wiki/:slug`, `/api/v1/compaction/latest`, `/api/v1/compaction/run`, `/api/v1/metrics/deflection`) as an opt-in Fastify plugin in `packages/api` (enabled by config, e.g. `ZG_SME_ENABLED=true`) so core `/v1/*` and MCP behavior stay untouched when SME is off.
- Extend `packages/worker` with Flow D SME tasks (living SOP wiki synthesis, ClickUp Doc diff poller, SOP drift detection, idempotency cleanup).

### D5. Online latency SLA and CPU hardware profile

Doc 06 §7 sets a `< 1500 ms` total query SLA (`< 1100 ms` LLM generation) with automatic fallback to async thread replies when exceeded. On the default local CPU stack (SmolLM3-3B on 12 cores), synthesis takes ~30 s (`docs/bench/M3.md`), and Discord/Slack require HTTP webhook acknowledgment within 3 seconds.

- Layer 1 webhook handlers always verify signature, check idempotency, enqueue work, and return HTTP 200/202 within `< 40 ms` (or Discord deferred interaction response), never blocking webhook HTTP responses on LLM generation.
- `POST /api/v1/events/ingest` (used by the simulator and synchronous callers) honors a configurable `ZG_SME_SYNC_BUDGET_MS` (default `1500`). If recall + synthesis completes within budget (e.g. GPU or fast API inference profile), it returns the `response_action` inline; if it exceeds budget (e.g. CPU profile), it returns `status: "accepted_async"` and dispatches the reply asynchronously via the adapter.

### D6. "Beauty Sleep" compaction built on ADR-0002

Doc 06 Flow D (33% likeness clustering, deduplication, contradiction edges, decay, living SOP wiki) overlaps heavily with M5 sleep cycle (`0012_sleep_cycle.sql`) and ADR-0002's teacher ladder (`none`/`api`/`agent`/`local`, per-tenant consent, shadow-first stage, JSON-only verdicts).

- Flow D reuses M5's deterministic jobs, watermark batching, and ADR-0002's teacher verdict seam (consent and shadow stage still apply before tenant text leaves the host).
- Living SOP synthesis (`wiki_documents`) and ClickUp SOP drift detection run as post-consolidation stages in `packages/worker`, recording SME summary counts and `diff_summary` in `compaction_runs` linked to `sleep_runs.id`.
- `POST /api/v1/compaction/run` triggers the existing sleep-cycle pipeline with SME post-stages; `GET /api/v1/compaction/latest` reads the latest `compaction_runs` row for the tenant.

### D7. Signal-driven importance: chat prevalence and workflow priority

Rather than assigning static importance weights or treating every operational rule as an immutable Tier 0 axiom, importance and relevance are derived from the signal native to each platform:

- **Chat platforms (Discord, Slack, SMS/WhatsApp, Email) use prevalence:** how often a subject is mentioned, queried, or corroborated indicates its scale of importance.
  - When Flow A (passive capture) or Flow D (33% likeness clustering) sees a recurring subject hit an existing note via the likeness gate, it increments `mention_count` (and reinforces `hebbian_weight` on related edges) rather than only counting direct recalls (`touch_count`).
  - Prevalence feeds three places: online recall ranking (a bounded log-scaled boost from `mention_count + touch_count` so one noisy thread cannot drown out a core rule), ring promotion (`exterior` -> `connective` -> `core` / Tier 1 promotion candidates in Procedure A), and "Beauty Sleep" wiki prioritization.
- **Workflow platforms (ClickUp, and future Linear/Jira/Notion) use explicit severity and priority:** ticket priority (`urgent`, `high`, `normal`, `low`) and severity custom fields are declared directly in `ChannelEvent.artifact_context` and normalized into `explicit_priority` (`4 = urgent/critical`, `3 = high`, `2 = normal`, `1 = low`).
  - High/urgent workflow items receive an immediate importance multiplier at ingest and during recall/escalation routing without waiting to accumulate chat mentions.
- **Tier mapping:** reserve **Tier 0** for hard safety/compliance axioms (immutable, `zg_admin` only). Founder-approved operational rulings (`sme:founder_rule`) default to **Tier 1** (`human_verified = true`, human approval required to supersede, zero decay). Day-to-day **Tier 2** notes scale dynamically in relevance and ring promotion via chat prevalence and explicit workflow priority, and surface as Tier 1 promotion candidates once corroborated.

### D8. Flow D folds perimeter notes into the established notes they repeat (2026-12-17, UX-27)

Flow D clustered perimeter (`exterior`) notes only, and compared them with established (`core`/`connective`) notes for contradictions only, so a new note restating a settled one was never merged. With real embeddings that also exposed two calibration faults in the established-note comparison: at the 0.33 clustering gate, unrelated notes of the same company were folded or falsely flagged (a negation-asymmetry "conflict" between password resets and two-factor resets at 0.288), and a changed number (a 30-day against a 14-day trial, 0.011) read as a duplicate.

- After clustering, each perimeter survivor is paired with its nearest established note within `establishedDistance` (default 0.20, calibrated on Qwen3-Embedding-0.6B: restatements <= 0.14, nearest different note >= 0.25). Clustering among perimeter notes keeps the spec's 0.33 gate.
- A pair is a conflict, never a fold, when the deterministic negation check or the new numeric check (`detectNumericConflict`: the new note states a number the established note does not) fires, or the teacher says `contradiction`; a note in any conflict is not folded, so the conflict stays visible for review.
- A fold supersedes the perimeter note with a `duplicate_of` edge (a folded cluster survivor takes its own losers along). The established note's ring, content and tier never change; Tier 2 unverified survivors gain the folded `mention_count` (D7 prevalence), and the folded note's tags carry over only onto non-core ones. Locked (human-verified) and Tier 0/1 notes are left untouched.
- With a teacher configured, its dedupe and contradiction verdicts decide the fold, as for clusters.

### D9. The confidence gate reads the top match's cosine (2026-12-21, migration 0040, BACKLOG P2 6)

Doc 06 Flow B passes a query when "the top score exceeds 0.85", and `zg_sme_match_memory` (0021) returned one score: `final_score` = cosine x ring multiplier (1.5 core, 1.2 connective) x the D7 importance multiplier (up to 1.30). That runs from 0 to 1.95, so the threshold meant cosine 0.57 for a core note and 0.85 for an exterior one, and on the demo corpus with Qwen3 the router answered 15 of 28 questions memory does not cover (`bench/sme-gate.ts`, `docs/bench/M8.md` 5).

- `final_score` stays the rank score (documented range [0, 1.95], `MAX_FINAL_SCORE`); the gate compares the top match's `cosine_similarity`, in [0, 1], with `sme_gate_min_cosine` (install value **0.70**, per-tenant override via ADR-0001 D27, bounds [0, 1]). The ring order, the `perimeter_only` rule and the contradiction rule are unchanged. The secondary cut for extra authoritative matches (0.8 x threshold) also reads the cosine.
- Evidence (Qwen3-Embedding-0.6B): cosine AUC 0.93 vs 0.76 for `final_score` (normalising by 1.95 keeps the order, same 0.76); at 0.70, 20 of 26 answerable questions answered (25 before) and 2 of 28 wrongly answered (15 before). Escalation is the safe failure, so the default sits at the balanced optimum.
- `topScore` in the router result and `sme_query_events.top_similarity` now carry the gate cosine. An explicit `confidenceThreshold` option (server or `RouterDeps`) still overrides the key; `routeDirectQuery` reads the key in the same transaction as the match (`readGateMinCosine`).
- **Open:** the graph-seed rule (`final_score >= 0.75`) still reads the rank score (resolved by D10); the ring order can put a broad core note above the right connective one (one of the two remaining false passes), which no threshold fixes; recalibrate on a real tenant's question log.

### D10. Graph seeds read the match's cosine (2026-12-22, migration 0043, BACKLOG P2 6 follow-up a)

D9 moved the answer gate to the cosine but left the walk's seed rule on the rank score: `routeDirectQuery` seeded its 1-2 hop `memory_edges` walk from the top match plus matches with `final_score >= 0.75`, so a core note seeded at cosine 0.50. The walk decides which `supports` / `refines` neighbours join the answer and whether a `contradicts` edge escalates the question, so a loosely related core note can pull an unrelated conflict into a clean answer.

- Seeds are now the top match plus every other match whose `cosine_similarity` reaches `sme_graph_seed_min_cosine` (install value **0.70**, per-tenant override via ADR-0001 D27, bounds [0, 1]), in rank order, at most 5 (`selectGraphSeeds`, `MAX_GRAPH_SEEDS`). `routeDirectQuery` reads the key in the match transaction (`readGraphSeedMinCosine`); `RouterDeps.graphSeedThreshold` still overrides it, now on the cosine scale. No threshold reads `final_score` any more; it only orders.
- Evidence (`bench:sme-gate --seed-sweep`, Qwen3, demo corpus with the trial conflict recorded, `docs/bench/M8.md` 5b): the old rule escalated 2 of 20 cleanly answerable questions on that conflict; cosine 0.70 escalates none, still escalates the trial question, and reaches the same labelled notes (33 / 35) with 1.42 seeds per question instead of 2.46. 0.75 and above lose labelled notes.
- **Open:** one corpus and one conflict; recalibrate with a real tenant's question log and clean-up conflicts. The demo corpus has no `supports` / `refines` links, so its walk never adds answer content; a bench corpus with extractor-written links would measure that side.

## Consequences

- **Positive:** One PostgreSQL database, one memory graph, one governance audit chain, and one sleep-cycle teacher ladder. Every M1 to M6 security guarantee (RLS, append-only content, Tier 0 immutability, cross-family teacher consent) automatically protects Multi-Channel SME.
- **Trade-offs:** API serializers translate ring names (`exterior`/`connective` <-> `perimeter`/`active`) and ClickUp Doc updates use append-only `superseded_by` revisions rather than mutating `content` in place. Local CPU deployments rely on async thread replies rather than sub-1.5 s synchronous LLM responses.
- **Resolved (2026-12-16):** D1 to D7 accepted by Justin; SME-1 proceeds in an isolated worktree (`sme-1-foundation`) in parallel with M7.
