# ADR-0002: The sleep-cycle teacher ladder (verdict seam, consent, shadow first)

- Status: Accepted (2026-12-14, at M5). Built in migration 0012.
- Date: proposed 2026-12-14, accepted 2026-12-14
- Related: ADR-0001 D10 (teacher must be cross-family), D13, D17; doc 03 (sleep cycle); BUILD-PLAN M5 and M6
- Operator steps: [docs/runbooks/sleep-cycle-tenant-onboarding.md](../runbooks/sleep-cycle-tenant-onboarding.md)

## Context

The sleep cycle (doc 03) needs a large teacher model for its semantic jobs: dedupe verdicts and contradiction resolution (tag hygiene follows in M7). The long-term teacher is a local model. Until hardware for that exists, ADR-0001 D10 defaults to an external, cross-family API teacher.

This ADR was first written for one interim setup: a database on Supabase, with a scheduled coding agent (such as Claude) doing the teacher work itself through a restricted role.

At M5 it was accepted in a broader form. The verdict seam it proposed is now the **standard path for every tenant**, whichever teacher a tenant uses. Each new tenant, person or organization climbs the same ladder, with the same escalation path.

## Decision

### 1. One seam for every teacher

Every teacher, whether an API model, a scheduled agent or a local model, goes through the same database functions:

```
 begin run ─► deterministic jobs ─► issue candidates ─► teacher judges ─► submit verdicts ─► apply ─► finish
 (zg_sleep_   (decay, noise,         (masked, capped,     (JSON only,        (validated,        (deterministic,
  begin_run)   lifecycle, friction    watermark order)      outside any DB     recorded with      caps, Tier 0/1
               triage)                                       transaction)       model id)          → review)
```

- **Candidates** (`zg_sleep_issue_candidates`): pairs come from friction flags, from nearest-neighbour search at cosine 0.92 or more (dedupe), and from the 0.70 to 0.92 neighbour band (contradictions). Every note passes through `zg_teacher_mask` before it leaves the database. The mask translates the Tier 0/1 output patterns to Postgres syntax and fails closed.
- **Verdicts** (`zg_sleep_submit_verdicts`): each verdict is checked against the doc 03 JSON shape. `reasoning` is the only prose field allowed; any other key is rejected. A verdict may only name the candidate's own notes, a candidate can be judged once, and the teacher model must be cross-family (D10: `ERR-CROSS-FAMILY`).
- **Applier** (`zg_sleep_apply_verdicts`): turns verdicts into `duplicate_of` and `superseded_by` edges, quarantine and confidence changes. It checks, in order:
  1. dry run;
  2. shadow stage;
  3. confidence floor;
  4. stale notes;
  5. Tier 0/1 escalation;
  6. demotion of a human-verified note;
  7. per-run caps.

  Every applied change writes an audit row `sleep:<job>:<action>` on the hash chain.

Switching teachers is a change to the tenant's policy, not a code change. Every verdict records its model, so two teachers can be compared on the same candidates before a cutover.

### 2. The per-tenant ladder

Each tenant has a row in `tenant_sleep_policy`. Only a human admin can write it, and the audit trigger records each change.

| Setting | Values | Default |
|---|---|---|
| `teacher_mode` | `none`, `api`, `agent`, `local` | `api` |
| `external_teacher_consent` | true or false, with who recorded it and when | false |
| `stage` | `shadow`, `supervised` | `shadow` |
| `max_verdicts_per_run`, `max_supersedes_per_run` | integers | 200, 25 |
| `enabled` | true or false | true |

The rules:

- **`api` and `agent` need consent.** Without it, no tenant text leaves the host. The deterministic jobs still run, and the run reports why semantic jobs were skipped.
- **`local` needs no consent.** The text stays on the host.
- **Every tenant starts in `shadow`.** Verdicts are recorded and never applied. An admin reviews them (`pnpm sleep:tenant shadow-report`) against a human-verified sample.
- **An admin promotes** to `supervised` with `zg_sleep_set_stage`. The promotion can replay the last N days of shadow verdicts through the applier. A worker cannot promote a tenant.
- **In `supervised`, only Tier 2 changes apply**, within the caps.
- **The escalation path is the same at every stage.** A change touching a Tier 0 or Tier 1 note, or demoting a human-verified note, becomes a `requires_review` audit row. A human resolves it with `POST /v1/governance/audit/{id}/resolve`, which needs an admin key. Resolving it approves or rejects the linked verdict; an approved Tier 2 demotion then applies on the next pass.

### 3. The agent rung

The agent rung is for a scheduled coding agent that connects to the database itself (the original proposal).

- **Provisioning:** an admin calls `zg_provision_teacher_agent` (CLI: `pnpm sleep:tenant agent-provision`). It creates a login role `zg_agent_<name>` in group `zg_teacher` and binds it to one tenant and one model in `teacher_agents`. The CLI computes a SCRAM-SHA-256 verifier locally, so the password never reaches the server, and prints the password once.
- **Rights:** `zg_teacher` has no table privileges. It can execute only three functions: `zg_agent_sleep_candidates`, `zg_agent_submit_verdicts` and `zg_agent_verdict_contract`. The first two check the login through `zg_agent_context` on every call.
- **Tenant pinning:** the tenant comes from the login (`session_user`), not from a session setting the agent could change. A spoofed `app.current_tenant_id` is ignored.
- **Model recorded:** a verdict carries the registered model, not whatever model the agent says it is.
- **Gating and limits:** the wrappers refuse to work unless the tenant is in `agent` mode with consent. A submission takes at most 100 verdicts per call.
- **Revocation:** `zg_revoke_teacher_agent` ends access at once.
- **Scheduling:** an admin runs `zg_sleep_cron_tick`, the pg_cron entry point. It enqueues due tenants and applies pending verdicts, so a deployment with only pg_cron and an agent behaves like one with the Node worker.
- **What the agent never gets:** the Supabase `service_role` key, the `postgres` role, `zg_admin`, or any account or management token. It gets one connection string for its own role, stored as a secret in whatever runs it.

### 4. Deferred to M6 (done at M6, ADR-0001 D18)

- the sleep MCP tools: the `sleep-agent` MCP profile serves `tool_sleep_verdict_contract`, `tool_sleep_candidates` and `tool_sleep_submit_verdicts` over the agent's own login (docs/mcp.md);
- the Supabase deploy profile (docs/runbooks/supabase.md): instead of moving the schema out of `public`, migration 0014 revokes every privilege from `anon`, `authenticated` and `service_role` and the migrator re-applies it after each run; pooler connections and the pg_cron tick are documented. Mapping a Supabase Auth JWT claim to the tenant is not built (BACKLOG).

## Risks and what handles each

| Risk | Mitigation |
|---|---|
| **Prompt injection.** Notes are untrusted text, read by a model whose output becomes writes. | The system prompt treats notes as data. Verdicts are JSON only, validated in the database, and limited to the candidate's own notes. Tier 0/1 changes always escalate. The worst case is a wrong Tier 2 supersede within the cap, which stays reversible: no content is deleted, and the 14-day grace still applies. |
| **Privacy.** Tenant memory leaves the host for a third-party model. | Consent per tenant, default off. Text is masked before it leaves, and masking fails closed. `local` keeps the text on the host. The deployment owner accepts the provider's terms. |
| **Supabase exposes `public` through PostgREST.** | Migration 0014 revokes the API roles' privileges after every migration (docs/runbooks/supabase.md). Not yet run on a live project. |
| **Drift between runs or teachers.** | Shadow comes first. Every verdict records its model and run. The confidence floor and caps apply in the database. The 15% ground-truth floor arrives in M7. |
| **Cost and availability of the teacher.** | Deterministic jobs run without it. If the teacher is down, semantic jobs wait and the watermark backlog shows up as `sleep_lag_minutes`. |

## Nice-to-have alternative: home-hosted database (Option B)

Not on the critical path. The database stays home-hosted, and the cloud agent reaches only the sleep tools through a KEYflower PQ tunnel: `kf mcp` over the blind relay, with a deny-by-default MCP policy scoped to the agent's fingerprint. See BACKLOG "Nice to have (not critical): KEYflower integrations".
