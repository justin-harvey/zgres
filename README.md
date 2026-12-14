# zgres (Zettel-Gress)

Relational graph-memory engine for small local LLMs: a PostgreSQL + pgvector Zettelkasten with tiered governance, offline sleep-cycle consolidation, and REST + MCP interfaces.

Status: **M0 (bootstrap)**. See [BUILD-PLAN.md](BUILD-PLAN.md), [BACKLOG.md](BACKLOG.md), the specs in [docs/spec](docs/spec), and the decisions that override them in [docs/adr](docs/adr).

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
