# MCP server

`packages/mcp` exposes Zettel-Gress to MCP clients (Claude Code, Claude Desktop, any MCP host) with the official MCP TypeScript SDK v2. Every tool calls the same store functions and recall pipeline as the REST API, inside the same caller-scoped transactions. RLS, the guard triggers, the post-check gate and the audit chain therefore behave the same through either door.

## Profiles

| Profile | Who connects | Identity comes from | Tools |
|---|---|---|---|
| `memory` (default) | an application or a person's assistant | an API key (`pnpm api:key`), checked against `ZG_API_KEYS` | the six memory and governance tools below, plus resolve for admin keys |
| `sleep-agent` | the ADR-0002 `agent` rung teacher | the `zg_agent_*` database login (`pnpm sleep:tenant agent-provision`); tenant and model are pinned in SQL | candidates, verdicts, contract |

### `memory` tools

| Tool | REST equivalent | Notes |
|---|---|---|
| `tool_memory_ingest` | `POST /v1/memories/ingest` | Same schema. Capture-first: the raw note is stored before anything else |
| `tool_memory_recall` | `POST /v1/memories/recall` | Not a stream. Returns `answer`, `citation_ids`, `context_note_ids`, `finish_reason`, `governance` (the final `governance_status`), `governance_phases` (redraft or blocked notices), `traversal`, timings. A cancelled call aborts synthesis (`finish_reason: client_closed`) |
| `tool_graph_neighborhood` | `GET /v1/graph/neighborhood/{id}` | `note_id`, `depth`, `max_nodes` |
| `tool_sleep_cycle_trigger` | `POST /v1/workers/sleep-cycle/trigger` | Queues a run; the worker claims it |
| `tool_sleep_cycle_status` | `GET /v1/workers/sleep-cycle/{id}` | |
| `tool_governance_list_audit` | `GET /v1/governance/audit` | |
| `tool_governance_resolve_audit` | `POST /v1/governance/audit/{id}/resolve` | **Registered only for admin keys**, so a non-admin client never sees it |

Errors come back as tool results with `isError: true` and `structuredContent.error` set to the same codes as REST (`not_found`, `recall_unavailable`, `guardrail`, ...). Invalid arguments are refused by the SDK against the same zod schemas the REST API uses.

### `sleep-agent` tools

`tool_sleep_verdict_contract`, `tool_sleep_candidates` (`jobs`, `limit` up to 100) and `tool_sleep_submit_verdicts` (up to 100) wrap `zg_agent_verdict_contract`, `zg_agent_sleep_candidates` and `zg_agent_submit_verdicts`. Note text arrives masked. The agent prompt is `docs/runbooks/sleep-cycle-agent-prompt.md`. This profile is stdio only.

## Running it

### stdio (one user, local)

```sh
claude mcp add zettel-gress \
  -e DATABASE_URL=postgresql://zgres_api:<password>@127.0.0.1:5432/zettel_gress \
  -e ZG_API_KEYS=<entry from pnpm api:key> \
  -e ZG_MCP_TOKEN=<token from pnpm api:key> \
  -e ZG_EMBED_URL=http://127.0.0.1:8081 -e ZG_CHAT_URL=http://127.0.0.1:8082 \
  -- node /path/to/zgres/packages/mcp/src/main.ts
```

`ZG_MCP_TOKEN` is the caller's plain token; the process hashes it and looks it up in `ZG_API_KEYS`, so the identity rules are the same as REST.

### Streamable HTTP (the compose `zettel-mcp` service)

`docker compose --profile app up` (or `deploy/quickstart.sh`) runs `node packages/mcp/src/main.ts --http` on `127.0.0.1:8788/mcp`. Each request carries `Authorization: Bearer <token>` and gets a fresh server built for that caller. `Host` headers are checked: loopback only unless `ZG_MCP_ALLOWED_HOSTS` lists more hostnames. Put TLS in front before exposing it beyond loopback.

```sh
claude mcp add --transport http zettel-gress http://127.0.0.1:8788/mcp \
  --header "Authorization: Bearer $ZG_TOKEN"
```

### The agent rung

```sh
ZG_MCP_PROFILE=sleep-agent \
DATABASE_URL=postgresql://zg_agent_acme:<password>@db.example:5432/zettel_gress \
node packages/mcp/src/main.ts
```

## Tests

`db/tests/mcp.test.ts` drives both profiles with a real MCP client over an in-memory transport: the tool lists per profile, schema rejection, the full red-team set through `tool_memory_recall` (no forbidden text in the answer or the raw tool result), tenant isolation, and the agent's tenant pinned by its login.
