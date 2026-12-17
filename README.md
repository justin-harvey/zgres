# zgres (Zettel-Gres)

**A relational graph-memory engine for small local LLMs.** zgres stores what a model knows in PostgreSQL + pgvector as a governed Zettelkasten of atomic notes and weighted links, instead of in the model's weights. A small 1B to 4B model handles reasoning in RAM. The database holds the facts, and a deterministic governance layer checks every answer before it leaves.

| | |
|---|---|
| **Status** | Core M0 to M7 merged to `main` (`v0.1.0` on GHCR), plus Multi-Channel SME (`packages/sme`) and Control Center UI (`packages/control-center`) |
| **Live demo** | [z-gres.netlify.app](https://z-gres.netlify.app) (landing page at `/`, read-only Control Center at `/app`) |
| **Stack** | TypeScript on Node 24 (pnpm workspaces), Fastify + zod, PostgreSQL 16 + pgvector, llama.cpp (CPU by default) |
| **Interfaces** | REST `/v1/...` with Server-Sent Events, and an MCP server (stdio or Streamable HTTP) with a tool per endpoint ([docs/mcp.md](docs/mcp.md)) |
| **Specs** | [docs/spec](docs/spec) (docs 00 to 05), with the decisions that override them in [docs/adr](docs/adr) |
| **Plan** | [BUILD-PLAN.md](BUILD-PLAN.md) (milestones), [BACKLOG.md](BACKLOG.md) (everything still open) |

---

## Contents

1. [Why zgres exists](#why-zgres-exists)
2. [Core ideas](#core-ideas)
3. [Architecture](#architecture)
4. [The memory lifecycle](#the-memory-lifecycle)
5. [Governance model](#governance-model)
6. [The sleep cycle and the teacher ladder](#the-sleep-cycle-and-the-teacher-ladder)
7. [Quick start](#quick-start)
8. [API reference](#api-reference)
9. [Configuration](#configuration)
10. [Operator tooling](#operator-tooling)
11. [Database design](#database-design)
12. [Testing and CI](#testing-and-ci)
13. [Benchmarks](#benchmarks)
14. [Repository layout](#repository-layout)
15. [Roadmap](#roadmap)
16. [Known limitations](#known-limitations)
17. [Documentation index](#documentation-index)
18. [Contributing and license](#contributing-and-license)

---

## Why zgres exists

Large models keep static facts in their parameters. That has costs:

- Expensive GPU memory and compute act as a lossy, non-deterministic database for facts that sit unused in almost every interaction.
- Fixing or removing a wrong fact means fine-tuning, LoRA, or weight surgery, all of which risk damaging unrelated knowledge.
- Longer context windows do not solve this. Attention cost grows with context length, time to first token rises, and retrieval in the middle of a long context degrades.

zgres separates the two jobs:

- **Fluid compute (in RAM):** a small model (SmolLM3-3B by default) breaks the question down, follows paths through the graph, and writes an answer from a bounded context.
- **Declarative storage (in Postgres):** an explicit, auditable knowledge base. You can inspect a fact, correct it, link it, decay it, or retire it with SQL, in a transaction, without retraining anything.

The design builds on agentic memory work such as A-MEM. It adds three things for production use: ACID relational guarantees, deterministic tiered governance in place of rules hidden in prompts, and asynchronous hygiene that keeps cleanup off the request path.

## Core ideas

**Capture first, prune later.** Ingest never mutes, censors, or merges an observation before it is stored. A small model cannot reliably judge at capture time whether a note will matter later, and a weak signal today is often the link between two domains tomorrow. Every observation is written as an immutable atomic note first. Deduplication, noise removal, contradiction handling and decay happen afterwards, offline, in the sleep cycle.

**Bounded concentric rings.** Notes live in one of three rings, so the graph fills in rather than spreading outward without limit:

| Ring | Holds | Guarded by |
|---|---|---|
| `core` | High-signal operational facts, fast to reach | The **33% likeness gate**: a new note that overlaps an existing core note reinforces that note instead of duplicating it |
| `connective` | Bridges and threads linking core facts to outer concepts | Sleep-cycle consolidation |
| `exterior` | Speculation, anomalies, unverified edge cases, and any note ingested without a `ring_hint` | Never dropped at ingest; they mark the outer edge of the map |

New experience fills in the connective ring between the exterior and the core. This "inward densification" makes routing more precise over time.

**Tag criticality tiers.** Each tag carries a tier, and a note's `effective_tier` is the lowest tier among its tags (kept up to date by a trigger):

| Tier | Meaning | Logic weight | Decay per day | Who can change it |
|---|---|---|---|---|
| 0 | Constitution: axioms such as tenant isolation, raw-note immutability, no self-escalation, no harm | 1.00 | 0 | Only a human admin, through `zg_admin` and an explicit override |
| 1 | Anchors: citation discipline, API contract stability, dependency provenance, and others | 0.80 | 0.0005 (edges touching Tier 0/1 skip decay) | Escalated to human review; never changed automatically |
| 2 | Ordinary working memory | 0.40 | 0.0150 (about half weight after 45 days) | The sleep cycle, within per-run caps |

All tier numbers are data in `tag_rulesets` and `system_config`, so you can tune them without a migration (ADR-0001 D7).

**Hebbian edges.** Links between notes have weights. Citing a note in an answer strengthens the edges that led to it. Walking an edge without citing it weakens that edge slightly. Unused edges decay. Edges below the floor are pruned into `memory_edges_history`, never silently deleted.

**Determinism where it counts.** Safety and schema rules are enforced by database triggers, row-level security, regex and structural checks, and JSON-schema-validated verdicts. A language model never gets to rewrite memory text. The teacher model returns verdicts only, and a deterministic applier carries them out.

## Architecture

<p align="center">
  <img src="docs/spec/00%20-%20Zettel-Gres%20Architecture%20Diagram%20%28v2%29.jpg" alt="Zettel-Gres architecture diagram" width="760">
</p>

The system runs at two speeds:

```
                  ONLINE PATH (per request)                         OFFLINE PATH (scheduled)
 client ──► zettel-api (Fastify)                                     zettel-worker
             │ ingest: store raw note ─► embed ─► likeness gate      │ ingest retries (embedder outages)
             │         ─► ring ─► provisional edges                  │ touch queue ─► Hebbian Query C
             │ recall: hybrid search (HNSW + FTS, RRF)               │ sleep cycle, per tenant:
             │         ─► multi-hop walk ─► context pack             │   decay, noise, lifecycle, friction triage
             │         ─► small chat model ─► post-check gate        │   dedupe + contradiction candidates
             │         ─► SSE stream ─► touch event ────────────────►│   ─► teacher verdicts (JSON only)
             ▼                                                       │   ─► deterministic applier (capped)
 PostgreSQL 16 + pgvector  ◄─────────────────────────────────────────┘
   atomic_notes · memory_edges · tags · note_tags · governance_audit_log (hash chained)
   RLS per tenant · Tier 0 triggers · sleep_runs · candidates · verdicts

 llama.cpp: llm-embed (Qwen3-Embedding-0.6B, 1024-d)   llm-chat (SmolLM3-3B Q4_K_M)
 Teacher (offline only, cross-family): Claude API | an external agent | a local llama.cpp model | none
```

Packages:

| Package | Role |
|---|---|
| `@zgres/core` | Shared types, governance rule evaluator, recall bounds, likeness math, red-team fixtures |
| `@zgres/store` | All database access: transaction runner, ingest pipeline, recall, governance, sleep cycle, SCRAM helper |
| `@zgres/llm` | llama.cpp embedding and chat clients, teacher clients (Anthropic, local, stub), deterministic stubs for CI |
| `@zgres/api` | Fastify `zettel-api`: REST + SSE, bearer-key auth, tenant and actor set per request |
| `@zgres/worker` | Background loop: ingest retries, touch application, scheduled and triggered sleep runs |

## The memory lifecycle

### 1. Ingest (`POST /v1/memories/ingest`)

1. The raw note is inserted and **committed first**, before any model call. If anything after this fails, the note is still saved.
2. The note is embedded. If the embedder is down, the API still answers `201` with `"enrichment": "queued"`, and the worker retries with backoff.
3. A ring is assigned. With no `ring_hint` the note goes to `exterior` (perimeter first); `connective` and `exterior` hints are taken as given.
4. Only a `core` hint is gated. The **33% likeness gate** (doc 02 Query D) compares the note with existing core notes; above the threshold the note goes to `connective`, the matched core note is reinforced, and a suspected duplicate is queued for the sleep cycle. Provisional `topical_association` edges are then added from nearest neighbours.
5. Ingest-scope Tier 0 rules can quarantine or flag a note. They never drop it.

Details and deviations from the spec: ADR-0001 D14.

### 2. Recall (`POST /v1/memories/recall`)

1. The question is embedded. Anchor notes are found by **hybrid search**: an HNSW vector search plus Postgres full-text search, fused by reciprocal rank fusion.
2. A **multi-hop walk** starts from the anchors (`max_hops` and `max_forks`, both 1 to 6, default 3), with a cycle guard and an edge-weight floor of 0.05. Weights are scaled by tier.
3. The best notes are packed into `token_budget` (128 to 16,000, default 1,200), each carrying its citation id.
4. The small chat model writes the answer, which streams as SSE events: `traversal_trace`, then `delta` tokens, then `governance_status`, then `complete` with the cited note ids.
5. If the embedder is down, recall runs on full text only. If the chat model fails, the stream ends with an `error` event that still lists the context notes.

Details: ADR-0001 D15.

### 3. Post-check governance gate

Every answer passes the gate before the client sees it (doc 05 §5):

- Text is released **a sentence at a time**. Tier 0 regex rules mask secrets and personal data inline (`[REDACTED_SECRET_TOKEN]`, `[REDACTED_PII]`). The masks cover GitHub, AWS, JWT and PEM samples.
- Citations that do not point into the supplied context become `[UNVERIFIED_CITATION]`.
- A harmful-instruction match stops the draft. The answer is redrafted once under a strict prompt, and a refusal is returned if that fails too.
- A Tier 1 rule that fires appends a `> [Governance Disclosure]` line and queues a `friction_flag` for the sleep cycle.
- Everything the gate does is written to the hash-chained audit log, and a `governance_status` event reports the outcome before `complete`.

Details: ADR-0001 D16.

### 4. Reinforcement

After the first released chunk, the API queues a touch event. The worker applies doc 02 Query C: edges to cited notes get stronger, and edges that were walked but not cited are nudged weaker (×0.985).

### 5. Consolidation (the sleep cycle)

Every four hours by default, or on demand, the worker consolidates each tenant's unconsolidated notes. See the next two sections.

## Governance model

Governance is layered so that no single component, and no model, can weaken it:

| Layer | What it enforces | Where |
|---|---|---|
| Roles | The API runs as `zg_api` and the worker as `zg_worker`. Neither can set the governance override (`axiom:no_self_escalation`) | `db/migrations/0002`, `0006` |
| Row-level security | Every table is scoped by `app.current_tenant_id`, deny by default. The constitution tenant (`00000000-...`) is readable by all tenants | `0006` |
| Guardrail triggers | `atomic_notes.content` is append-only. Tier 0 notes and tags cannot be updated or deleted. The quarantine grace period is enforced. Violations raise SQLSTATE `ZG000` with codes such as `ERR-T0-IMMUTABLE` | `0005`, `GUARDRAIL_CODES` in `@zgres/core` |
| Execute lockdown | Internal functions are not callable by application roles | `0008` |
| Post-check gate | Regex, structural and redraft rules on every answer | `0011`, `@zgres/core` governance |
| Audit chain | `governance_audit_log` is append-only and hash-chained. `SELECT zg_verify_audit_chain()` (admin) returns the first broken row, or NULL | `0004` |
| Human escalation | Anything touching Tier 0 or Tier 1 becomes `requires_review` and waits for an admin through the audit API | `0012`, `/v1/governance/audit` |

The seed constitution (doc 05 §4) holds 10 Tier 0 axioms and 9 Tier 1 anchors, stored both as tag rule expressions and as human-verified notes.

## The sleep cycle and the teacher ladder

### What a sleep run does

Every teacher goes through one SQL seam, so the same guarantees hold for all of them:

1. **Begin run** and run the deterministic jobs: decay (Job 4), noise (Job 2), the quarantine lifecycle (14-day grace, then `pruned`, then moved to the archive after 90 days), and friction triage.
2. **Issue masked candidates:** possible duplicates (cosine ≥ 0.92) and possible contradictions (Tier 2 neighbour pairs). Text is masked by the Tier 0 rules before any teacher sees it.
3. **Collect verdicts.** Each verdict is validated against a JSON schema. Any prose rewrite is rejected. The cross-family check refuses verdicts from the online model's family (`smollm`, `qwen`).
4. **Apply deterministically** within per-run caps on verdicts and supersedes. Tier 2 vs Tier 2 duplicates and contradictions are resolved automatically (`duplicate_of`, superseded). Anything touching Tier 0 or Tier 1 becomes `requires_review`.

Within a run, the worker repeats issue → judge → submit in rounds until the backlog is empty, the verdict cap is hit, no progress is made, or the time budget (30 minutes by default) runs out. It applies once, at the end.

### The per-tenant ladder (ADR-0002)

This is the standard onboarding and escalation path for every tenant and organization:

| Setting | Values | Default |
|---|---|---|
| `teacher_mode` | `none` (deterministic jobs only), `api` (Claude, `claude-opus-5-5`), `agent` (an external agent logs in to Postgres), `local` (a llama.cpp model on your own hardware) | `api` |
| Consent | Required before any note text leaves the host for `api` or `agent` | Not granted |
| Stage | `shadow` (verdicts are recorded, nothing changes) → `supervised` (verdicts apply within caps) | `shadow` |

A new tenant therefore sends nothing anywhere and changes nothing until an admin climbs the ladder:

1. Choose the teacher mode.
2. Grant consent (for `api` or `agent`).
3. Run in shadow and read the shadow report.
4. Promote to `supervised`, optionally replaying the earlier shadow verdicts.
5. Resolve Tier 0/1 escalations through the audit API.

The **agent** rung gives an external agent (for example Claude Code) a SCRAM-authenticated `zg_agent_*` Postgres login pinned to one tenant by `session_user`. It can call exactly three functions: `zg_agent_sleep_candidates`, `zg_agent_submit_verdicts` and `zg_agent_verdict_contract`. `zg_sleep_cron_tick` is the entry point for `pg_cron`.

Step-by-step instructions, including how to reproduce the whole flow for another organization, are in [docs/runbooks/sleep-cycle-tenant-onboarding.md](docs/runbooks/sleep-cycle-tenant-onboarding.md). The agent's prompt is in [docs/runbooks/sleep-cycle-agent-prompt.md](docs/runbooks/sleep-cycle-agent-prompt.md).

## Quick start

### Run it (Docker only)

```sh
git clone https://github.com/justin-harvey/zgres && cd zgres
deploy/quickstart.sh
```

The script needs Docker with Compose v2, `curl` and `openssl`. It writes `deploy/.env` (random database passwords and an API key hash), builds the image, starts the database, both models, the API, the MCP server and the worker, then ingests two notes and answers a question from them. The first run downloads about 2.6 GB of models; later runs start in seconds. It prints the REST and MCP URLs and a `claude mcp add` line. The demo tenant and its admin token are in `deploy/.quickstart.env`. Set `ZG_IMAGE=ghcr.io/justin-harvey/zgres:<version>` to use a published image instead of building. A stack started from v0.1.0 used the database name `zettel_gress`; rename it once with the step in ADR-0001 D19 before upgrading.

### Develop

Requires Node 24+, pnpm (via `corepack enable`), and Docker.

```sh
pnpm install
cp deploy/.env.example deploy/.env   # set POSTGRES_PASSWORD (and ZG_DB_PORT if 5432 is taken)
docker compose -f deploy/docker-compose.yml up -d --wait
export DATABASE_URL=postgresql://postgres:<password>@127.0.0.1:5432/zettel_gres
pnpm db:migrate
pnpm lint && pnpm typecheck && pnpm test && pnpm test:db
```

Compose starts three services, all on CPU and all bound to `127.0.0.1`:

| Service | Port | What it is |
|---|---|---|
| `zettel-db` | `ZG_DB_PORT` (5432) | PostgreSQL 16 + pgvector, `shm_size: 1g` for parallel HNSW builds |
| `llm-embed` | 8081 | llama.cpp with Qwen3-Embedding-0.6B. The first start downloads about 640 MB into the `models` volume |
| `llm-chat` | 8082 | llama.cpp with SmolLM3-3B Q4_K_M, about 1.9 GB |

Without `ZG_EMBED_URL` and `ZG_CHAT_URL`, every component falls back to deterministic stubs. CI runs this way.

Run the full stack against the real models:

```sh
export ZG_EMBED_URL=http://127.0.0.1:8081
pnpm db:embed-seed                                  # embed the constitution (admin session)
pnpm api:key <tenant uuid> <actor>                  # prints a token and a ZG_API_KEYS entry (add --admin for audit resolution)
export ZG_CHAT_URL=http://127.0.0.1:8082
ZG_API_KEYS=<entry> ZG_DB_ROLE=zg_api pnpm api      # http://127.0.0.1:8787
ZG_DB_ROLE=zg_worker pnpm worker                    # ingest retries, recall touches, the sleep cycle
```

Then try it:

```sh
curl -s http://127.0.0.1:8787/v1/memories/ingest -H "authorization: Bearer <token>" \
  -H 'content-type: application/json' -d '{"content":"...","ring_hint":"core"}'
curl -N http://127.0.0.1:8787/v1/memories/recall -H "authorization: Bearer <token>" \
  -H 'content-type: application/json' -d '{"query":"...","max_hops":3,"token_budget":1200}'
curl -s "http://127.0.0.1:8787/v1/graph/neighborhood/<note id>?depth=2" -H "authorization: Bearer <token>"
```

`ZG_DB_ROLE` makes each transaction run `SET LOCAL ROLE`, so RLS applies even when you connect as an admin in development. In production, connect as the `zgres_api` and `zgres_worker` logins that `pnpm db:logins` creates, and leave `ZG_DB_ROLE` unset. The compose `app` profile does this for you.

MCP over stdio from a checkout: see [docs/mcp.md](docs/mcp.md).

## API reference

All endpoints take `authorization: Bearer <token>`. The key decides the tenant and the actor, and `--admin` keys add admin scope. Errors come back as `{"error": "<code>"}` with `400`, `401`, `403`, `404`, `409` or `503`.

| Method and path | Purpose | Body or query | Success |
|---|---|---|---|
| `GET /healthz` | Liveness | | `200` |
| `POST /v1/memories/ingest` | Capture a note | `content` (≤ 100,000 chars, required), `source_uri`, `initial_tags` (≤ 32), `tier_hint` (0, 1 or 2), `ring_hint` (`core`, `connective` or `exterior`) | `201` with `note_id`, `action_taken`, `assigned_ring`, `max_core_likeness`, `edges_created`, tag results, `governance` and `enrichment` (`complete` or `queued`) |
| `POST /v1/memories/recall` | Answer from memory | `query` (≤ 4,000 chars), `max_hops`, `max_forks`, `token_budget`, `include_governance_trace` | SSE: `traversal_trace`, `delta`, `governance_status`, `complete` (or `error`) |
| `GET /v1/graph/neighborhood/{note_id}` | Inspect the local graph | `depth` (1 to 3, default 1), `max_nodes` (≤ 200) | `200` with nodes and edges |
| `POST /v1/workers/sleep-cycle/trigger` | Queue a sleep run for the caller's tenant | `jobs` (default `dedupe`, `prune`, `decay`, `contradictions`), `dry_run`, `batch_limit` (≤ 10,000), `confidence_threshold` | `202` with the run id and status `queued` |
| `GET /v1/workers/sleep-cycle/{id}` | Read a run's status and report | | `200` |
| `GET /v1/governance/audit` | List escalations and audit rows | `status` (`open`, `resolved` or `all`; default `open`), `limit` (≤ 200), `before` (cursor) | `200` |
| `POST /v1/governance/audit/{id}/resolve` | Resolve an escalation (**admin key**) | `action` (`approve_mutation`, `reject_mutation` or `acknowledge`), `reason` | `201` with the reviewer |

Every endpoint is also an MCP tool (`tool_memory_ingest`, `tool_memory_recall`, `tool_graph_neighborhood`, `tool_sleep_cycle_trigger`, `tool_sleep_cycle_status`, `tool_governance_list_audit`, and `tool_governance_resolve_audit` for admin keys), with the same schemas and the same pipeline. See [docs/mcp.md](docs/mcp.md).

`interactive`, `route_session_id` and `selected_branch_id` are accepted on recall but take effect only with interactive routing in M7. Since M7 the sleep cycle also runs `tag_hygiene` (doc 03 Job 3: synonym tags aliased to a canonical tag, hub tags flagged, ADR-0001 D23) and `rings` (doc 03 Job 6, ring migration, D21) by default.

## Configuration

| Variable | Used by | Meaning | Default |
|---|---|---|---|
| `DATABASE_URL` | all | Postgres connection | required |
| `ZG_DB_ROLE` | api, worker | `SET LOCAL ROLE` per transaction (development) | unset |
| `ZG_API_KEYS` | api | Hashed key entries from `pnpm api:key` | required for the API |
| `HOST`, `PORT` | api | Listen address | `127.0.0.1`, `8787` |
| `ZG_EMBED_URL`, `ZG_EMBED_TIMEOUT_MS` | api, worker | llama.cpp embedding server | stub embedder |
| `ZG_CHAT_URL` | api | llama.cpp chat server | stub chat |
| `ZG_CHAT_MAX_TOKENS` | api | Answer length cap | 512 |
| `ZG_SME_ENABLED` | api, compose | `true` serves the SME routes (`/api/v1/*`) the Control Center uses | `false` |
| `ZG_CORS_ORIGINS` | api, compose | Comma-separated browser origins allowed to call the API, e.g. `https://z-gres.netlify.app` so the hosted Control Center can set up your own server | unset (same-origin only) |
| `ZG_CHAT_CONNECT_TIMEOUT_MS`, `ZG_CHAT_IDLE_TIMEOUT_MS` | api | Chat stream timeouts | built-in |
| `ZG_WORKER_INTERVAL_MS` | worker | Main loop interval | 5000 |
| `ZG_SLEEP_INTERVAL_MIN` | worker | Scheduled sleep run per tenant; `0` disables it | 240 |
| `ZG_TEACHER_API` | worker | `anthropic` for the Claude teacher, `stub` for tests | no API teacher |
| `ZG_TEACHER_MODEL`, `ZG_TEACHER_EFFORT` | worker | API teacher model and effort | `claude-opus-5-5`, `high` |
| `ZG_TEACHER_LOCAL_URL`, `ZG_TEACHER_LOCAL_MODEL` | worker | Local llama.cpp teacher (both required together) | unset |
| `ZG_MCP_TOKEN` | mcp (stdio) | The caller's plain API token | required for stdio |
| `ZG_MCP_PROFILE` | mcp | `memory` or `sleep-agent` | `memory` |
| `ZG_MCP_ALLOWED_HOSTS` | mcp (HTTP) | Extra `Host` names accepted | loopback only |
| `ZG_ADMIN_DATABASE_URL`, `ZG_ADMIN_ROLE` | `zg`, `sleep:tenant` | Admin connection for the operator CLIs, and an optional `SET LOCAL ROLE` | `DATABASE_URL`, unset |
| `ZG_API_DB_PASSWORD`, `ZG_WORKER_DB_PASSWORD` | `db:logins`, compose | Passwords of the service logins | required |
| `ZG_IMAGE`, `ZG_API_PORT`, `ZG_MCP_PORT` | compose | App image and host ports | `zgres:local`, 8787, 8788 |
| `ZG_DB_PORT`, `ZG_EMBED_PORT`, `ZG_CHAT_PORT`, `ZG_EMBED_THREADS` | compose | Host ports and embedder threads | 5432, 8081, 8082, 6 |

The Claude teacher authenticates the way the Anthropic SDK does: run `ant auth login` on the worker host, or set `ANTHROPIC_API_KEY`.

## Operator tooling

| Command | What it does |
|---|---|
| `pnpm db:migrate` | Applies `db/migrations` in order, once each. Migrations are checksummed, so editing an applied one is refused |
| `pnpm db:embed-seed` | Embeds the constitution notes (admin session) |
| `pnpm db:logins` | Creates or rotates the `zgres_api` and `zgres_worker` service logins |
| `pnpm mcp` | MCP server on stdio (`--http` for Streamable HTTP) |
| `pnpm zg audit list/resolve/verify` | Doc 05 Procedure C: escalations, and the hash-chain check |
| `pnpm zg verdicts list/apply` | Applies an approved sleep verdict that touches a Tier 0/1 note (never automatic) |
| `pnpm zg axiom list/upsert` | Doc 05 Procedure B: add or amend a Tier 0 axiom |
| `pnpm zg anchor promote` | Doc 05 Procedure A: promote a corroborated Tier 2 note to a Tier 1 anchor |
| `pnpm zg ingest parked/requeue` | Lists and re-queues ingest jobs that exhausted their retries |
| `pnpm api:key <tenant> <actor> [--admin]` | Mints an API key and prints the token once, with its `ZG_API_KEYS` entry |
| `pnpm sleep:tenant status <tenant>` | Shows the tenant's teacher mode, consent, stage, pending count and recent runs |
| `pnpm sleep:tenant policy <tenant> --mode none/api/agent/local [--max-verdicts N] [--max-supersedes N] [--enable/--disable]` | Sets teacher mode, caps, and whether the cycle runs |
| `pnpm sleep:tenant consent <tenant> --grant/--revoke` | Records consent for text to leave the host |
| `pnpm sleep:tenant shadow-report <tenant> [--days 14]` | Summarises what shadow verdicts would have done |
| `pnpm sleep:tenant stage <tenant> shadow/supervised [--replay-days N]` | Moves the tenant along the ladder |
| `pnpm sleep:tenant agent-provision <tenant> <name> --model M` | Creates a `zg_agent_*` login. The password is printed once; only its SCRAM verifier is sent to Postgres |
| `pnpm sleep:tenant agent-revoke <name>` | Removes an agent login |

Every command that writes requires `--actor`, and each change is recorded in the audit log. `zg` writes also need `--yes`. See [the governance procedures runbook](docs/runbooks/governance-procedures.md).

## Database design

Migrations live in `db/migrations`:

| Migration | Adds |
|---|---|
| `0001_extensions` | `vector` and `pgcrypto`; Postgres 16 and pgvector version gate |
| `0002_roles_and_helpers` | `zg_api`, `zg_worker`, `zg_admin`; tenant and actor helpers |
| `0003_schema` | `atomic_notes`, `memory_edges`, `tags`, `note_tags`, `tag_rulesets`, `system_config`, `reconsolidation_queue`, `route_sessions`, the archive, history and event tables |
| `0004_audit_chain` | Hash-chained `governance_audit_log` and `zg_verify_audit_chain()` |
| `0005_guardrails` | Tier 0, append-only, quarantine and self-escalation triggers |
| `0006_rls_and_grants` | Row-level security on every table, grants per role |
| `0007_seed_constitution` | Doc 05 Tier 0 axioms and Tier 1 anchors |
| `0008_lockdown_internal_execute` | Revokes direct execute on internal functions |
| `0009_ingest` | Ingest pipeline functions, likeness gate, `ingest_jobs` retry queue |
| `0010_recall` | Hybrid search, the frontier-loop traversal, neighbourhood |
| `0011_post_check` | Amended Tier 0 secret, PII and harm rules (audited), touch-queue index and worker function |
| `0012_sleep_cycle` | Sleep runs, candidates, verdicts, the applier, tenant policy, the agent rung, the audit API functions |

Key rules:

- **Tenants:** every session sets `app.current_tenant_id`. If it is unset, no rows are visible.
- **Admins:** people who govern the constitution use `zg_admin` with `SET LOCAL zettel.governance_override = 'human_admin'`.
- **Notes are never edited in place.** Changes are new revisions or status moves (`active`, `quarantined`, `superseded`, `pruned`), and archived rows move to a partitioned archive.

## Testing and CI

| Suite | Command | What it covers |
|---|---|---|
| Unit | `pnpm test` | Core governance evaluator and red-team replay under many token splits, likeness math, recall bounds, chat and teacher clients, API routes |
| Database | `pnpm test:db` | Real Postgres with real roles, each case in a rolled-back transaction: guardrails, RLS isolation, execute lockdown, seed idempotence, audit chain, ingest, recall, the governance gate and the sleep cycle end to end |
| Types and lint | `pnpm typecheck`, `pnpm lint` | `tsc -b` and Biome |

GitHub Actions runs all of these on every push to `main` and every pull request, against a pinned `pgvector/pgvector:pg16` service container with the stub models.

Spec test cases covered so far:

- **Test Case 1:** updating or deleting a Tier 0 note raises `ERR-T0-IMMUTABLE` and rolls back.
- **Test Case 2:** a contradiction is accepted at ingest (201), then quarantined by the sleep cycle with a full audit trail.
- **Test Case 3:** an A→B→C→A loop terminates at `max_hops` 5.
- **Test Case 4:** 500 notes over 10 cycles keep 100% of Tier 1 anchors with an F1 change under 1%.

## Benchmarks

Measured on a laptop CPU profile (i7-1255U, 32 GB, no GPU). Full method and caveats are in [docs/bench](docs/bench).

| Measure | Result | Gate |
|---|---|---|
| Traversal, 3 anchors × 3 hops × 3 forks, 100k notes | p95 **4.8 ms** | < 45 ms |
| Hybrid search (Query A), 100k notes | p95 41.8 ms | |
| Test Case 3 loop | p95 1.6 ms | < 100 ms |
| Post-check gate over a 512-token answer | p95 1.0 to 1.3 ms | |
| Red-team Tier 0 fixtures blocked | 16 / 16 | 100% |
| 10,000 pending notes consolidated under ingest load | 225 s, 0 ingest errors | within one 4 h window |
| Test Case 4 F1 change (back-to-back cycles) | 0.00% in 5 of 5 runs | < 1% |
| Time to first token, SmolLM3-3B on CPU, full 1,200-token context | about 30 s | reported, not gated (ADR-0001 D11) |

| Command | Measures |
|---|---|
| `pnpm bench:corpus` | Builds a 100k-note synthetic corpus in a separate `zg_bench` database |
| `pnpm bench:recall` | Traversal and search latency against that corpus |
| `ZG_EMBED_URL=... ZG_CHAT_URL=... pnpm bench:recall-live` | Recall quality on a multi-hop corpus through the real routes: retrieval, answers, walk depth, constitution share ([docs/bench/recall-live.md](docs/bench/recall-live.md)) |
| `ZG_CHAT_URL=... pnpm bench:ttft` | Chat model time to first token |
| `pnpm bench:touch` | What touch publishing and processing cost recall |
| `ZG_CHAT_URL=... pnpm bench:citations` | Citation rate, and whether the gate holds when the model repeats secrets |
| `pnpm bench:sleep` | 10k-note consolidation under load, and Test Case 4, in its own `zg_sleep_bench` database |

The sleep bench runs on stub embeddings and a stub teacher, so it measures orchestration cost, not model quality.

## Repository layout

```
zgres/
  db/migrations/      0001 to 0014, plain SQL, forward-only, checksummed
  db/tests/           node:test database suites
  packages/core/      shared types, governance evaluator, red-team fixtures
  packages/store/     database access: ingest, recall, governance, sleep
  packages/llm/       llama.cpp, Anthropic, local and stub clients
  packages/api/       Fastify zettel-api and the shared recall pipeline
  packages/mcp/       MCP server (memory and sleep-agent profiles)
  packages/cli/       zg admin CLI (doc 05 procedures)
  packages/worker/    background worker
  packages/sme/       multi-channel SME adapters, gateway, router, escalation, living wiki
  packages/control-center/  static Control Center UI and /api/v1 proxy
  scripts/            migrate, db-logins, embed-seed, api-key, sleep-tenant
  bench/              corpus generator and benchmarks
  deploy/             Dockerfile, docker-compose.yml, quickstart.sh, .env.example
  docs/spec/          the source specs and architecture diagrams
  docs/adr/           ADR-0001 to ADR-0006 (reconciliation, teacher ladder, SME, escalation, Control Center, low-fidelity context)
  docs/runbooks/      tenant onboarding, agent prompt, governance procedures, Supabase
  docs/handoffs/      milestone close-out notes
  docs/mcp.md         MCP tools and client setup
  docs/bench/         measured results per milestone
  BUILD-PLAN.md  BACKLOG.md
```

## Roadmap

| Milestone | Scope | State |
|---|---|---|
| M0 | Repo bootstrap, CI, spec reconciliation (ADR-0001) | Done |
| M1 | Schema, Tier 0 guardrails, RLS, constitution seed | Done |
| M2 | Embeddings and capture-first ingest | Done |
| M3 | Hybrid recall, multi-hop traversal, SSE synthesis | Done |
| M4 | Post-check governance gate, hash-chained audit, async reinforcement | Done |
| M5 | Sleep cycle V1, teacher ladder (ADR-0002), governance audit API | Done |
| M6 | MCP server (memory and sleep-agent profiles), `zg` admin CLI (doc 05 procedures), container image and GHCR workflow, quick start, Supabase hardening, `v0.1.0` | Done, `v0.1.0` |
| M7 | V2 topology: ring migration, interactive decision-tree routing, two-tier online cascade, tag hygiene, the 15% human ground-truth floor | Done |
| M8 | Multi-hop benchmark against flat RAG, nightly drift suite, audit dashboard, OpenTelemetry and Prometheus, Merkle checkpoints, security review, `v1.0.0` | Planned |

## Known limitations

These are tracked in [BACKLOG.md](BACKLOG.md) and stated here so nobody over-reads the results:

- **CPU latency.** SmolLM3-3B on a laptop CPU takes about 30 s to the first token on a full context. The database budgets are hard gates; model latency is reported per hardware profile. A GPU profile is planned.
- **`axiom:no_harm` is a four-phrase regex.** The "16 of 16 blocked" result covers the fixture set only. A semantic classifier or a Tier 1 semantic rule is the next step.
- **No semantic verifier yet** for `anchor:api_contract_stability`. Every recall reports it as skipped.
- **The live Claude teacher has only been exercised against a fake client.** End-to-end runs so far used the stub teacher. Run one shadow cycle with real credentials before promoting a tenant.
- **Likeness and similarity thresholds** rest on small checks with Qwen3. A labelled calibration set is planned for M8.
- **"20%+ F1 over flat RAG" is a hypothesis** until M8 measures it. A negative result will be reported as negative.
- **API keys live in an environment variable,** so rotation means a restart. A keys table with revocation is planned. Supabase Auth JWTs are not accepted yet.
- **The Supabase profile has not been run against a live project.** It is tested against a simulated Supabase role setup only.

## Documentation index

| Document | Read it for |
|---|---|
| [docs/spec/01 Architecture Overview & Core Philosophy](docs/spec) | The thesis, rings, and the request lifecycle |
| [docs/spec/02 PostgreSQL Schema & Relational Memory Graph](docs/spec) | Tables, Queries A to D, Hebbian rules |
| [docs/spec/03 Tag Criticality, Post-Process Pruning & Sleep Cycle](docs/spec) | Tiers and the six sleep jobs |
| [docs/spec/04 Developer Implementation Roadmap, API & Local Stack](docs/spec) | API contract, compose stack, test cases |
| [docs/spec/05 Seed Tier 0 & Tier 1 Ruleset & Governance Playbook](docs/spec) | The constitution and procedures A to C |
| [ADR-0001](docs/adr/0001-spec-reconciliation.md) | Every place the code deliberately differs from the specs, D1 to D18 |
| [ADR-0002](docs/adr/0002-interim-agent-sleep-cycle.md) | The per-tenant teacher ladder |
| [Tenant onboarding runbook](docs/runbooks/sleep-cycle-tenant-onboarding.md) | Reproducing the sleep-cycle setup for a new organization |
| [MCP server](docs/mcp.md) | Tools, profiles, Claude Code setup |
| [Governance procedures runbook](docs/runbooks/governance-procedures.md) | Doc 05 Procedures A to C with the `zg` CLI |
| [Supabase runbook](docs/runbooks/supabase.md) | Running on Supabase as managed Postgres |
| [Benchmarks](docs/bench) | Methods and raw results for M3, M4 and M5 |

## Contributing and license

Work proceeds one milestone at a time. Each milestone closes with a handoff note in `docs/handoffs/` and an updated `BACKLOG.md`, and its exit gate is tested, not asserted. Repository docs avoid em dashes.

Released under the [MIT License](LICENSE).
