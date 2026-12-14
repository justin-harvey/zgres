# ADR-0002: Interim sleep cycle run by an external agent on Supabase

- Status: Proposed (not scheduled; revisit at M5)
- Date: 2026-12-14
- Related: ADR-0001 D10 (teacher must be cross-family), D13; doc 03 (sleep cycle); BUILD-PLAN M5 and M6

## Context

The sleep cycle (doc 03) needs a large teacher model for its semantic jobs: dedupe verdicts, tag splits and contradiction resolution. The plan's long-term teacher is a local model. Until hardware for that exists, ADR-0001 D10 already defaults to an external, cross-family API teacher.

This ADR records an alternative interim setup:

- **Hosting:** the database runs on Supabase (managed Postgres with pgvector).
- **Teacher:** a coding agent such as Claude, on a schedule, connects to that database and does the teacher work itself, instead of our worker calling a model API.

## Is it tangible?

Yes, with conditions. Three things make it fit:

1. **The teacher is already verdict-only.** Doc 03 forbids the teacher from rewriting prose; it may only emit structured JSON verdicts. An agent that reads candidates and submits verdicts is the same contract with a different caller.
2. **The guardrails live in the database (M1).** Tier 0/1 protection, append-only content, the 14-day quarantine grace, no self-escalation and tenant RLS are enforced by triggers and policies, not by the caller. An agent with a restricted database role cannot break them, however it is prompted.
3. **Claude is a different model family** from the online models (SmolLM3 chat, Qwen3 embeddings), so it satisfies `anchor:prefer_cross_family_teacher`.

Supabase also fits: it is Postgres with pgvector and pg_cron, and the schema needs no Supabase-specific features. It must be a Postgres 16+ project (migration 0001 enforces this); new Supabase projects run Postgres 17.

## Proposed shape

```
 pg_cron (in Supabase)            scheduled agent (Claude Code task / Agent SDK in CI)
   deterministic jobs                 semantic jobs, verdicts only
   - Job 4 decay + edge pruning       - Job 1 dedupe:  is_duplicate, canonical_id
   - quarantine lifecycle             - Job 3 tags:    split / merge proposals
   - 90-day archive move              - Job 5 contradictions: which note prevails
   - candidate selection              - Job 2 noise:   quarantine proposals
        |                                   |
        |                     zg_sleep_candidates(job, n)   (read, masked)
        |                     zg_submit_verdicts(job, jsonb) (write)
        v                                   v
   ┌──────────────────────── Supabase Postgres ─────────────────────────┐
   │ sleep_verdicts (pending) ──► applier (runs as zg_worker) ──► graph │
   │ guardrail triggers + RLS (M1) apply to every write the applier does │
   └─────────────────────────────────────────────────────────────────────┘
```

### 1. The agent gets its own role with almost no rights

- Create login role `zg_sleep_agent`, a member of a new group role `zg_teacher`.
- `zg_teacher` has **no table privileges**. It can only EXECUTE two functions:
  - `zg_sleep_candidates(job, limit)`: returns candidate pairs or notes for one job and tenant. Content passes through the `axiom:no_secret_exfiltration` and `axiom:consent_privacy` masks before it leaves the database.
  - `zg_submit_verdicts(job, verdicts jsonb)`: validates each verdict against the doc 03 JSON schema and inserts it into `sleep_verdicts` with status `pending`, the teacher model id and the run id. Prose fields other than `reasoning` are rejected.
- A deterministic **applier**, running as `zg_worker` (pg_cron or the M5 worker), turns pending verdicts into graph changes: `duplicate_of` and `superseded_by` edges, status changes and quarantine. Every M1 guardrail applies to those writes. Anything that touches a Tier 0 or Tier 1 note becomes a `requires_review` audit row, never an automatic change.
- **Never hand the agent** any of the following:
  - the Supabase `service_role` key (it has BYPASSRLS);
  - the `postgres` role;
  - `zg_admin`;
  - a Supabase account or management API token. A Supabase CLI login or OAuth code grants project-wide control, including SQL as `postgres`.

  The agent needs one connection string for `zg_sleep_agent`, through the Supavisor pooler, stored as a secret in whatever runs the agent.

### 2. The agent reaches the database through tools, not free SQL

The preferred interface is the M6 MCP server with two extra tools, `tool_sleep_candidates` and `tool_sleep_submit_verdicts`, which wrap the functions above.

`psql` as `zg_sleep_agent` also works, because the role can only call those two functions anyway. The MCP route is preferred because it gives the agent a schema for its output and keeps a log of each run.

### 3. Run cadence and limits

- The agent runs on a schedule (for example every 4 hours, matching M5's cron) as a Claude Code scheduled task or an Agent SDK job in GitHub Actions.
- Per-run caps live in `system_config`: maximum verdicts per run, and maximum supersedes per tenant per run. The applier enforces them, not the agent.
- `dry_run` mode: verdicts are stored and reported but not applied. Use it for the first weeks, and compare the results with a human-verified sample.

## Risks and what handles each

| Risk | Mitigation |
|---|---|
| **Prompt injection.** Notes are untrusted user text and are read by an agent that can write. | The agent's role can only submit verdicts. The applier validates them, applies per-run caps, and cannot touch Tier 0/1. The worst case is a wrong Tier 2 supersede, which stays reversible: no content is deleted, and the 14-day grace still applies. |
| **Privacy.** Tenant memory leaves the local box for a third-party model, which cuts against the "local LLM" premise. | Agent mode is a per-tenant opt-in (default off). Content is masked before it leaves the database. The privacy and retention terms of the model provider must be accepted by the deployment owner. |
| **Supabase exposes the `public` schema through its REST API (PostgREST),** and grants `anon` and `authenticated` access to new objects by default. | Required before any Supabase deploy: move the schema out of `public` into a schema that is not exposed, revoke `anon` and `authenticated`, and revoke EXECUTE on internal functions from PUBLIC (see BACKLOG "M1 follow-up"). |
| **Non-determinism and drift** between runs. | Verdicts are stored with model id and run id. `dry_run` and sampled human review come first. The 15% human ground-truth floor (M5) still halts pruning. |
| **Cost and availability** of an external agent. | The deterministic jobs (decay, lifecycle, archive) run in pg_cron without the agent. If the agent is down, semantic jobs simply wait. |

## Nice-to-have alternative: home-hosted database (Option B)
Not part of this proposal's critical path. Instead of Supabase, the database stays home-hosted and the cloud agent reaches only the two sleep tools through a KEYflower PQ tunnel (`kf mcp` over the blind relay, deny-by-default MCP policy scoped to the agent's fingerprint). See BACKLOG "Nice to have (not critical): KEYflower integrations".

## Exit path to a local teacher

The verdict contract (`sleep_verdicts` plus the doc 03 JSON schemas) is the seam. A local teacher (for example a Qwen-class model, if it differs in family from the online models per D10) later calls the same two functions, or the M5 worker calls it and writes the same verdicts. Switching is a configuration change. Because every verdict records its model, the two teachers can be compared on the same candidates before cutting over.

## Plan impact if accepted

- **M5:**
  - Split the teacher from the jobs: add `sleep_verdicts`, `zg_teacher`, the two functions and the applier. These are useful whichever teacher is used.
  - The "teacher client" becomes one adapter among: external API, agent, local model.
- **M6:**
  - Add the two sleep MCP tools.
  - Add a Supabase deploy profile: non-public schema, pooler connection, pg_cron jobs, and a Supabase Auth JWT claim mapped to `app.current_tenant_id` for PostgREST access.
- **Open decision:** "default teacher provider" (BACKLOG) could be answered provisionally with "Claude as a scheduled agent" until a local teacher is ready.
