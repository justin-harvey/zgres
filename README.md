# zgres (Zettel-Gress)

Relational graph-memory engine for small local LLMs: a PostgreSQL + pgvector Zettelkasten with tiered governance, offline sleep-cycle consolidation, and REST + MCP interfaces.

Status: **M1 (schema and guardrails)**. See [BUILD-PLAN.md](BUILD-PLAN.md), [BACKLOG.md](BACKLOG.md), the specs in [docs/spec](docs/spec), and the decisions that override them in [docs/adr](docs/adr).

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

## Database at a glance

Migrations live in `db/migrations` and run in order, once each (`pnpm db:migrate`).

- **Roles.** The API connects as a member of `zg_api` and the sleep-cycle worker as a member of `zg_worker`. People who govern the constitution use `zg_admin` together with `SET LOCAL zettel.governance_override = 'human_admin'`.
- **Tenants.** Every session sets `app.current_tenant_id`. If it is unset, no rows are visible. The doc 05 constitution sits in tenant `00000000-0000-0000-0000-000000000000`, which every tenant can read.
- **Guardrails.** Triggers refuse a forbidden change with SQLSTATE `ZG000` and a message prefix such as `ERR-T0-IMMUTABLE` (the full list is `GUARDRAIL_CODES` in `@zgres/core`). The rules are in ADR-0001 D4 and D13.
- **Audit.** `governance_audit_log` is hash-chained and append-only; `SELECT zg_verify_audit_chain()` (admin only) returns the first broken row, or NULL if the chain is intact.
