# ADR-0004: Per-tenant escalation model configuration (two-tier online cascade)

- Status: Proposed (2026-12-16). Justin chose option D (build the cascade plumbing, let each SME tenant pick its own escalation model). Needs Justin's review of the open questions below before ESC-2 code starts; ESC-1 can start now.
- Date: 2026-12-16
- Related: ADR-0001 D10 (cross-family rule), D17 (teacher seam); ADR-0002 (shadow then supervised ladder, consent); ADR-0003 (Multi-Channel SME, Control Center SME-6); BUILD-PLAN M7 "Two-tier online cascade"; docs 01 and 04 (cascade triggers)

## Context

Docs 01 and 04 specify a two-tier online cascade: SmolLM3-3B answers by default, and synthesis escalates to a stronger 7B to 14B model (or local Qwen3-30B-A3B) when the retrieved subgraph has contradictions, reaches 3 hops, or routing stays ambiguous. ADR-0001 D10 forbids the escalation model from sharing a family with the sleep-cycle teacher, and the default teacher is Claude.

There is no single right escalation model. It depends on the tenant: an SME handling regulated data needs a local model and no egress; a small team on a laptop may prefer a hosted model for speed; a GPU host can run Qwen3-30B-A3B. So the escalation model is a per-tenant configuration chosen by the tenant's operator, not a global env var, with a guided workflow and a configuration page.

## Decisions

### D1. Escalation is a seam, like the teacher
A new `EscalationModel` interface in `packages/llm` (same shape as `ChatModel`, plus `family` and `endpointKind`). Adapters:
- `openai_compatible`: one adapter for llama.cpp, vLLM, Ollama, OpenAI, Mistral, Gemini's compatible endpoint and OpenRouter (`/v1/chat/completions`, streaming).
- `anthropic`: native SDK, only allowed when the tenant's teacher is not Claude (D3).
- `stub`: deterministic, for tests and benches.
`none` (the default) means no cascade: recall behaves exactly as today.

### D2. Per-tenant policy in the database, secrets never in the database
New table `tenant_escalation_policy` (one row per tenant, RLS like `tenant_sleep_policy`, admin-write, audited on the hash chain by trigger):

| Column | Meaning |
|---|---|
| `mode` | `none` / `shadow` / `live` |
| `endpoint_kind` | `openai_compatible` / `anthropic` / `stub` |
| `endpoint_url` | Base URL (checked against the host allow-list, D5) |
| `model_id` | Model name sent to the endpoint |
| `model_family` | Declared family (`qwen`, `mistral`, `gemma`, `llama`, `gpt`, `gemini`, `claude`, ...), checked against the model id too |
| `credential_ref` | Name of a secret held outside the database (env var on the API/MCP host, or a Supabase Vault secret name). Never the key itself. |
| `triggers` | jsonb: `on_contradictions` (bool), `on_max_hops` (bool), `on_ambiguity` (bool), `ambiguity_margin` (number) |
| `timeout_ms`, `max_output_tokens` | Per-call limits |
| `max_escalations_per_hour`, `monthly_token_cap` | Cost and load caps; over the cap, recall answers with the fast model and says so |
| `external_egress_consent`, `consent_recorded_by`, `consent_recorded_at` | Required when the endpoint is not local (D4) |
| `last_test_at`, `last_test_result` | From the connection test (D6) |

The UI and API show whether `credential_ref` resolves ("key found" / "key missing"), never the value.

### D3. Cross-family rule becomes per tenant and two-way
Today `online_model_families` is a global list (`smollm,qwen`) and only the teacher is checked. With per-tenant escalation:
- Saving an escalation policy fails with `ERR-CROSS-FAMILY` if `model_family` equals the family of any teacher configured or recorded for that tenant.
- Submitting a teacher verdict fails if the teacher's family equals the tenant's escalation family (extends the existing check).
- Consequence: with the default Claude teacher, Claude cannot be the escalation model. A tenant that wants Claude for escalation must move its teacher to another family first.

### D4. Egress consent and disclosure
Same pattern as `external_teacher_consent` (ADR-0002): a hosted endpoint sends retrieved notes off the box, so `live` or `shadow` with a non-local endpoint requires recorded consent. Every escalated answer carries `escalated: {reason, model_id, family, latency_ms}` in the SSE `complete` event and the MCP result, and a row in `system_event_log`.

### D5. Endpoint safety
User-entered URLs are an SSRF risk. Endpoints must match `ZG_ESCALATION_ALLOWED_HOSTS` (server env, default: loopback and the compose service names). Hosted providers are added to that list by the server operator, not from the page. Redirects are not followed.

### D6. Workflow: configure, test, shadow, go live
1. **Choose** a preset (local Qwen3-30B-A3B, local llama.cpp/Ollama, OpenAI-compatible hosted, Anthropic) or custom.
2. **Connect**: URL, model id, family, credential reference.
3. **Test**: one canary prompt; checks reachability, auth, streaming, family consistency, cross-family rule, and measures time to first token and tokens per second.
4. **Consent** (hosted only).
5. **Shadow**: recalls that would escalate also run on the escalation model in the background; the fast answer is served, both are stored for comparison. Report: trigger counts, latency, citation coverage, token use.
6. **Go live**, with caps. Rollback is one switch back to `none` or `shadow`, audited.

### D7. Failure is never fatal to recall
Timeout, cap, error or missing key: the fast-model answer is served with `escalation_skipped: {reason}`. A failed escalation never blocks or delays the answer past `timeout_ms`.

## Milestones

### ESC-1. Cascade plumbing (closes BUILD-PLAN M7 "two-tier cascade"; after route sessions)
- `EscalationModel` interface + `openai_compatible` and `stub` adapters in `packages/llm`.
- Trigger evaluation in `runRecall` (contradictions > 0, hops == 3, ambiguity from the route-session `branch_ambiguity_margin`), timeout and fallback (D7), `escalated` / `escalation_skipped` disclosure in REST SSE and MCP.
- Config from env only at this stage (`ZG_ESCALATION_URL`, `_MODEL`, `_FAMILY`), unset = `none`.
- Tests: each trigger, timeout fallback, no escalation when unset, post-check gate still runs on escalated text.
- **Exit:** with the stub, a contradiction recall escalates and discloses it; an unreachable endpoint falls back within the timeout.

### ESC-2. Per-tenant policy and safety (migration)
- `tenant_escalation_policy` (D2), audit trigger, two-way cross-family checks (D3), consent (D4), host allow-list (D5), caps.
- Recall reads the tenant row; env config becomes the server default.
- CLI: `zg escalation show|set|consent|enable|disable <tenant>` (audited admin session, like `sleep:tenant`).
- **Exit:** db tests for RLS, cross-family refusal both ways, consent required for hosted, allow-list refusal, caps.

### ESC-3. Connection test, shadow mode and report
- `zg escalation test <tenant>` (D6 step 3), stores `last_test_*`.
- Shadow execution off the request path (worker queue), `escalation_shadow_results` table, `zg escalation shadow-report`.
- **Exit:** shadow run on a seeded tenant produces a report; serving latency unchanged in shadow.

### ESC-4. Admin API and MCP
- Admin-scoped routes: `GET/PUT /v1/admin/tenants/{id}/escalation`, `POST .../escalation/test`, `GET .../escalation/shadow-report`, `POST .../escalation/consent`.
- Needs an admin key scope (today API keys are tenant-scoped); MCP admin tools only on a separate profile.
- **Exit:** API tests mirror the CLI tests; tenant keys get 403.

### ESC-5. Configuration page (first Control Center view)
- Small static page served by `zettel-api` under `/admin` (no new framework required; same headless-API rule as SME-6).
- Screens: status card (mode, model, family, key found/missing, last test, caps used this month); setup wizard following D6 (preset, connect, test with live result, consent text, shadow, go live); shadow report table; change history from the audit chain.
- **Exit:** an operator can take a tenant from `none` to `live` on the page alone, and every step shows up in the audit log.

## Open questions for Justin
1. Who configures this: the platform operator only (admin key), or each SME's own founder/admin? The second needs per-tenant admin roles, which zgres does not have yet (ADR-0003 D3 identities would cover it).
2. Secrets: env-var references only to start (simplest, works self-hosted), or Supabase Vault from day one?
3. Should the page live in zgres (`/admin`) or wait for the SME-6 Control Center frontend?
4. Default triggers: all three on, or start with contradictions only (cheapest, clearest benefit)?
