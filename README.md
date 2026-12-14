# zgres (Zettel-Gres)

Relational graph-memory engine for small local LLMs: a PostgreSQL + pgvector Zettelkasten with tiered governance, offline sleep-cycle consolidation, and REST + MCP interfaces.

Status: **M4 (post-check governance gate and async reinforcement)**. See [BUILD-PLAN.md](BUILD-PLAN.md), [BACKLOG.md](BACKLOG.md), the specs in [docs/spec](docs/spec), and the decisions that override them in [docs/adr](docs/adr).

## Quick start (development)

Requires Node 24+, pnpm (via `corepack enable`), Docker.

```sh
pnpm install
cp deploy/.env.example deploy/.env   # set POSTGRES_PASSWORD
docker compose -f deploy/docker-compose.yml up -d --wait
export DATABASE_URL=postgresql://postgres:<password>@127.0.0.1:5432/zettel_gress
pnpm db:migrate
pnpm lint && pnpm typecheck && pnpm test && pnpm test:db
```

Compose also starts `llm-embed` (llama.cpp, Qwen3-Embedding-0.6B, CPU; the first start downloads about 640 MB into the `models` volume) and `llm-chat` (llama.cpp, SmolLM3-3B Q4_K_M, CPU; about 1.9 GB). Without `ZG_EMBED_URL` and `ZG_CHAT_URL` every component falls back to deterministic stubs, which is what CI uses.

```sh
export ZG_EMBED_URL=http://127.0.0.1:8081
pnpm db:embed-seed                                  # embed the constitution (admin session)
pnpm api:key <tenant uuid> <actor>                  # prints a token and a ZG_API_KEYS entry
export ZG_CHAT_URL=http://127.0.0.1:8082
ZG_API_KEYS=<entry> ZG_DB_ROLE=zg_api pnpm api      # http://127.0.0.1:8787
ZG_DB_ROLE=zg_worker pnpm worker                    # retries failed ingests, applies recall touches, runs the sleep cycle

curl -s http://127.0.0.1:8787/v1/memories/ingest -H "authorization: Bearer <token>" \
  -H 'content-type: application/json' -d '{"content":"...","ring_hint":"core"}'
curl -N http://127.0.0.1:8787/v1/memories/recall -H "authorization: Bearer <token>" \
  -H 'content-type: application/json' -d '{"query":"...","max_hops":3,"token_budget":1200}'
curl -s "http://127.0.0.1:8787/v1/graph/neighborhood/<note id>?depth=2" -H "authorization: Bearer <token>"
```

`ZG_DB_ROLE` makes each transaction `SET LOCAL ROLE` so RLS applies when you connect as an admin in development; in production connect as login users that are members of `zg_api` and `zg_worker` and leave it unset.

## Ingest at a glance

`POST /v1/memories/ingest` saves the raw note first and commits, then embeds it, runs the 33% likeness gate, assigns a ring and adds provisional `topical_association` edges. If the model is down the answer is still 201 with `"enrichment": "queued"` and the worker finishes the job later. Details and the deviations from the specs are in ADR-0001 D14.

## Recall at a glance

`POST /v1/memories/recall` embeds the question, finds anchor notes with hybrid search (vector plus full text, fused by RRF), walks the graph from them (`max_hops`, `max_forks`, cycle guard, weight floor), packs the best notes into `token_budget`, and streams the answer as Server-Sent Events: `traversal_trace`, then `delta` tokens, then `complete` with the cited note ids. If the embedder is down recall runs on full text only; if the chat model fails the stream ends with an `error` event and still lists the context notes. `GET /v1/graph/neighborhood/{note_id}` returns the local graph for inspection. Details are in ADR-0001 D15.

## Governance gate at a glance

Every recall answer passes the post-check gate before it reaches the client (doc 05 §5). Model text is released a sentence at a time; Tier 0 regex rules mask secrets and personal data inline (`[REDACTED_SECRET_TOKEN]`, `[REDACTED_PII]`), citations that do not point into the context become `[UNVERIFIED_CITATION]`, and a harmful-instruction match stops the draft and redrafts once under a strict prompt, falling back to a refusal. Tier 1 rules that fire append a `> [Governance Disclosure]` line and queue a `friction_flag`. A `governance_status` event before `complete` reports the outcome, and anything the gate did is written to the hash-chained audit log. After the first chunk the API queues a touch event; the worker applies doc 02 Query C (cited edges strengthen, ignored ones weaken). Details are in ADR-0001 D16.

Sleep cycle (M5): every tenant starts with the API teacher, no consent and `shadow` stage, so nothing leaves the host and nothing changes until an admin climbs the ladder in `docs/runbooks/sleep-cycle-tenant-onboarding.md` with `pnpm sleep:tenant` (ADR-0002). Set `ZG_TEACHER_API=anthropic` (or `stub`) on the worker for the API teacher, `ZG_TEACHER_LOCAL_URL` for a local one. Escalations are listed at `GET /v1/governance/audit` and resolved with an admin key (`pnpm api:key <tenant> <actor> --admin`).

Benchmarks (`docs/bench/M3.md`, `docs/bench/M4.md`, `docs/bench/M5.md`): `pnpm bench:corpus` builds a 100k-note synthetic corpus in a separate `zg_bench` database, `pnpm bench:recall` measures traversal and search latency against it, `ZG_CHAT_URL=... pnpm bench:ttft` measures the chat model's time to first token, `pnpm bench:touch` measures what touch publishing and processing cost recall, `ZG_CHAT_URL=... pnpm bench:citations` measures the chat model's citation rate and whether the gate holds when the model repeats secrets from its context, and `pnpm bench:sleep` measures a 10,000-note consolidation under ingest load and doc 04 Test Case 4 in its own `zg_sleep_bench` database.

## Database at a glance

Migrations live in `db/migrations` and run in order, once each (`pnpm db:migrate`).

- **Roles.** The API connects as a member of `zg_api` and the sleep-cycle worker as a member of `zg_worker`. People who govern the constitution use `zg_admin` together with `SET LOCAL zettel.governance_override = 'human_admin'`.
- **Tenants.** Every session sets `app.current_tenant_id`. If it is unset, no rows are visible. The doc 05 constitution sits in tenant `00000000-0000-0000-0000-000000000000`, which every tenant can read.
- **Guardrails.** Triggers refuse a forbidden change with SQLSTATE `ZG000` and a message prefix such as `ERR-T0-IMMUTABLE` (the full list is `GUARDRAIL_CODES` in `@zgres/core`). The rules are in ADR-0001 D4 and D13.
- **Audit.** `governance_audit_log` is hash-chained and append-only; `SELECT zg_verify_audit_chain()` (admin only) returns the first broken row, or NULL if the chain is intact.
