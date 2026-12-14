# zgres (Zettel-Gress)

Relational graph-memory engine for small local LLMs: a PostgreSQL + pgvector Zettelkasten with tiered governance, offline sleep-cycle consolidation, and REST + MCP interfaces.

Status: **M2 (embeddings and capture-first ingest)**. See [BUILD-PLAN.md](BUILD-PLAN.md), [BACKLOG.md](BACKLOG.md), the specs in [docs/spec](docs/spec), and the decisions that override them in [docs/adr](docs/adr).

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

Compose also starts `llm-embed` (llama.cpp, Qwen3-Embedding-0.6B, CPU; the first start downloads about 640 MB into the `models` volume). Without `ZG_EMBED_URL` every component falls back to a deterministic stub embedder, which is what CI uses.

```sh
export ZG_EMBED_URL=http://127.0.0.1:8081
pnpm db:embed-seed                                  # embed the constitution (admin session)
pnpm api:key <tenant uuid> <actor>                  # prints a token and a ZG_API_KEYS entry
ZG_API_KEYS=<entry> ZG_DB_ROLE=zg_api pnpm api      # http://127.0.0.1:8787
ZG_DB_ROLE=zg_worker pnpm worker                    # retries ingests whose embedding failed

curl -s http://127.0.0.1:8787/v1/memories/ingest -H "authorization: Bearer <token>" \
  -H 'content-type: application/json' -d '{"content":"...","ring_hint":"core"}'
```

`ZG_DB_ROLE` makes each transaction `SET LOCAL ROLE` so RLS applies when you connect as an admin in development; in production connect as login users that are members of `zg_api` and `zg_worker` and leave it unset.

## Ingest at a glance

`POST /v1/memories/ingest` saves the raw note first and commits, then embeds it, runs the 33% likeness gate, assigns a ring and adds provisional `topical_association` edges. If the model is down the answer is still 201 with `"enrichment": "queued"` and the worker finishes the job later. Details and the deviations from the specs are in ADR-0001 D14.

## Database at a glance

Migrations live in `db/migrations` and run in order, once each (`pnpm db:migrate`).

- **Roles.** The API connects as a member of `zg_api` and the sleep-cycle worker as a member of `zg_worker`. People who govern the constitution use `zg_admin` together with `SET LOCAL zettel.governance_override = 'human_admin'`.
- **Tenants.** Every session sets `app.current_tenant_id`. If it is unset, no rows are visible. The doc 05 constitution sits in tenant `00000000-0000-0000-0000-000000000000`, which every tenant can read.
- **Guardrails.** Triggers refuse a forbidden change with SQLSTATE `ZG000` and a message prefix such as `ERR-T0-IMMUTABLE` (the full list is `GUARDRAIL_CODES` in `@zgres/core`). The rules are in ADR-0001 D4 and D13.
- **Audit.** `governance_audit_log` is hash-chained and append-only; `SELECT zg_verify_audit_chain()` (admin only) returns the first broken row, or NULL if the chain is intact.
