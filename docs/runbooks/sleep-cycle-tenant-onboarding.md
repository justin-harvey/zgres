# Runbook: onboarding a tenant to the sleep cycle

This is the standard sequence for bringing a tenant (a person, team or organization) onto the sleep cycle. It follows ADR-0002 as accepted:

1. Pick a teacher.
2. Record consent if text will leave the host.
3. Watch in shadow.
4. Promote to supervised.
5. Keep Tier 0/1 changes with humans.

Run the steps in order. Every write goes through `pnpm sleep:tenant` (`scripts/sleep-tenant.ts`) or the API, so each one lands in the audit chain with the name you pass as `--actor`.

## Before you start

- **Database:** Postgres 16 or later with pgvector, migrated to 0012 or later (`pnpm db:migrate`).
- **Admin connection:** export `ZG_ADMIN_DATABASE_URL`. It can point at a superuser, or at a login in `zg_admin` that is **not** in `zg_api` or `zg_worker` (`zg_is_admin()` refuses mixed roles). The CLI falls back to `DATABASE_URL`.
- **Tenant id:** a UUID. Tenants need no registration row; RLS scopes everything by it.
- **Services:** the API (`ZG_DB_ROLE=zg_api pnpm api`) and the worker (`ZG_DB_ROLE=zg_worker pnpm worker`) are running, or pg_cron is set up (step 7).

Check where a tenant stands at any time:

```bash
pnpm sleep:tenant status <tenant>
```

The output shows the effective policy, the last five runs, verdict counts by status, open escalations, teacher agents, and `lag_minutes` (the age of the oldest note still waiting for consolidation).

## Step 0 (Supabase only): close the default exposure

Supabase exposes the `public` schema through PostgREST and grants `anon`, `authenticated` and `service_role` on new objects. Since M6, `pnpm db:migrate` revokes all of it after every run (migration 0014, `zg_harden_api_roles()`). Follow `docs/runbooks/supabase.md` once per project: `vector` in the `public` schema, `public` removed from the exposed schemas, the service logins from `pnpm db:logins`, and the pooler for the API, worker and agents, each with its own login.

Never hand a teacher the `service_role` key, the `postgres` role, `zg_admin`, or any Supabase account or management token.

## Step 1: choose the teacher mode

| Mode | Who judges | Text leaves the host? | Needs |
|---|---|---|---|
| `none` | nobody; deterministic jobs only | no | nothing |
| `api` (default) | the worker calls a cross-family model API (Claude by default) | yes, masked | consent, `ZG_TEACHER_API` and credentials on the worker |
| `agent` | a scheduled agent connects with its own login | yes, masked | consent, a provisioned agent (step 6) |
| `local` | the worker calls a llama.cpp server you host | no | `ZG_TEACHER_LOCAL_URL` on the worker |

```bash
pnpm sleep:tenant policy <tenant> --actor <you> --mode api
# optional caps (defaults: 200 verdicts and 25 supersedes per run)
pnpm sleep:tenant policy <tenant> --actor <you> --max-verdicts 100 --max-supersedes 10
```

The teacher's model must not belong to an online model family (`system_config.online_model_families`, default `smollm,qwen`). Otherwise every verdict is rejected with `ERR-CROSS-FAMILY`.

### Worker settings for `api` and `local`

| Variable | Meaning | Default |
|---|---|---|
| `ZG_TEACHER_API` | `anthropic` or `stub`; unset disables the API teacher | unset |
| `ZG_TEACHER_MODEL` | model id for the API teacher | `claude-opus-5-5` |
| `ZG_TEACHER_EFFORT` | `low` to `max` | `high` |
| `ZG_TEACHER_LOCAL_URL`, `ZG_TEACHER_LOCAL_MODEL` | llama.cpp server for `local` | unset |
| `ZG_SLEEP_INTERVAL_MIN` | minutes between scheduled runs per tenant; `0` turns the schedule off | 240 |

For Anthropic credentials on the worker host, export `ANTHROPIC_API_KEY`, or sign in once with `ant auth login`, which the SDK picks up. The worker logs the teachers it loaded at startup.

## Step 2: record consent (`api` and `agent` only)

The deployment owner accepts the model provider's privacy and retention terms. Then the tenant owner agrees that masked memory text may leave the host for judging. Record it:

```bash
pnpm sleep:tenant consent <tenant> --actor <you> --grant
```

Until consent is recorded, runs do the deterministic jobs only, and the run stats say `skipped: tenant has not consented to an external teacher`. To withdraw consent, use `--revoke`; it takes effect on the next run.

Before any text leaves the database, it passes every Tier 0/1 output mask: secrets, tokens, keys and card numbers are replaced. If a mask cannot be evaluated, the run fails and nothing is sent.

## Step 3: run in shadow (the default)

Every tenant starts in `shadow`. The teacher judges, and verdicts are stored with status `shadow`; nothing changes in the graph. Let it run through several scheduled cycles. You can also trigger a run through the API:

```bash
curl -X POST http://127.0.0.1:8787/v1/workers/sleep-cycle/trigger \
  -H "authorization: Bearer <tenant key>" -H 'content-type: application/json' \
  -d '{"jobs": ["dedupe", "contradictions", "decay", "prune"]}'
# 202 {"job_id": "...", "status": "queued", ...}
curl http://127.0.0.1:8787/v1/workers/sleep-cycle/<job_id> -H "authorization: Bearer <tenant key>"
```

`"dry_run": true` on a trigger goes further than shadow. Candidates are judged and recorded, but the deterministic jobs change nothing either, and watermarks do not move.

## Step 4: review the shadow verdicts

```bash
pnpm sleep:tenant shadow-report <tenant> --days 14
```

The report shows what the teacher would have done, by job and by model, with mean confidence and the count above the 0.85 floor. It also gives a random sample of 10 verdicts with both notes in full. Check the sample against your own judgement, and against a human-verified sample if the tenant keeps one.

Go on only if the verdicts you would have rejected are rare and below the floor. If the teacher is wrong in a consistent way, stay in shadow and change the mode or model instead.

## Step 5: promote to supervised

```bash
pnpm sleep:tenant stage <tenant> supervised --actor <you> --replay-days 7
```

The promotion is audited. `--replay-days` sends the last N days of shadow verdicts through the applier now. Without it, only new verdicts apply. In `supervised`:

- Tier 2 duplicates are superseded with a `duplicate_of` edge. A Tier 2 contradiction is superseded, quarantined or lowered in confidence, as the verdict says. Each change is capped per run, and each writes `sleep:<job>:<action>` to the audit chain.
- Anything that would touch a Tier 0 or Tier 1 note, or demote a human-verified note, becomes an escalation instead (step 8).
- A verdict below the confidence floor, or on a note that changed since it was judged, is skipped.

To step back, run `pnpm sleep:tenant stage <tenant> shadow --actor <you>`.

## Step 6 (`agent` mode): provision the agent's login

```bash
pnpm sleep:tenant policy <tenant> --actor <you> --mode agent
pnpm sleep:tenant consent <tenant> --actor <you> --grant
pnpm sleep:tenant agent-provision <tenant> <name> --actor <you> --model claude-opus-5-5
```

The CLI creates login `zg_agent_<name>`, bound to that tenant and model, and prints its password once. Only a SCRAM verifier goes to the server.

Store the connection string as a secret in whatever runs the agent: a Claude Code scheduled task, an Agent SDK job in CI, or similar. Use the pooler URL on Supabase. Give the agent [sleep-cycle-agent-prompt.md](sleep-cycle-agent-prompt.md) as its task.

The login can call three functions and nothing else. The tenant comes from the login, so the agent cannot reach another tenant. Its verdicts wait as `pending` until the worker or pg_cron applies them.

To end access immediately:

```bash
pnpm sleep:tenant agent-revoke <name> --actor <you>
```

## Step 7 (optional): pg_cron instead of, or beside, the worker

On a database with pg_cron, as an admin:

```sql
SELECT cron.schedule('zg-sleep', '0 */4 * * *', 'SELECT zg_sleep_cron_tick()');
```

The tick enqueues due tenants, runs the deterministic jobs, and applies pending verdicts, including an agent's. It never calls a model. With pg_cron and an agent, you need no Node worker. With the worker running too, both claim runs from the same queue and never run the same one twice.

## Step 8: handle escalations

Escalations are audit rows with `requires_review`. List them with a tenant key:

```bash
curl "http://127.0.0.1:8787/v1/governance/audit?status=open" -H "authorization: Bearer <tenant key>"
```

Each escalation names its target note. When one comes from a contradiction, it also gives `conflicted_note_id`.

Resolve one with an **admin** key (`pnpm api:key <tenant> <you> --admin`):

```bash
curl -X POST http://127.0.0.1:8787/v1/governance/audit/<id>/resolve \
  -H "authorization: Bearer <admin key>" -H 'content-type: application/json' \
  -d '{"action": "approve_mutation", "reason": "checked against the vendor docs"}'
```

`approve_mutation` or `reject_mutation` records a resolving audit row and marks the linked verdict approved or rejected; `acknowledge` closes the row without deciding a verdict. An approved Tier 2 change, such as the demotion of a human-verified note, applies on the next pass. An approved change to a Tier 0/1 note is recorded but never applied automatically: a human admin applies it with `pnpm zg verdicts apply <tenant> <verdict_id> --reason ... --actor <you> --yes` (see `governance-procedures.md`).

The API answers 403 for a non-admin key, 404 for a row in another tenant or one that does not exist, and 409 if the row is already resolved.

## Step 9: keep the ground-truth floor (M7)

`axiom:human_ground_truth_floor` holds back automated *promotion and conflict resolution* wherever too little of the memory is human-verified. Every run checks each cluster's ratio of human-verified active notes against `human_ground_truth_floor` (0.15). A cluster is a Tier 2 tag with at least `ground_truth_min_cluster_size` (10) active notes; everything else is one residual cluster for the tenant.

In a cluster below the floor (ADR-0001 D22):

- notes are not promoted inward (exterior to connective, connective to core); a human-verified note still may, and a residual cluster under 10 notes does not hold promotion;
- pending contradiction verdicts stay pending (`floor_paused` in the run's verdict stats). A verdict a human approved still applies.

Pruning keeps running everywhere, so a paused cluster can still shed noise: noise quarantine, pruning of expired quarantine, cold archival, decay edge pruning, stale-core demotion and dedupe verdicts.

**A new tenant starts below the floor.** It has no verified notes, so once it has 10 or more notes its clusters are paused for promotion and contradictions. Plan the first verification pass before promoting to supervised.

See the clusters, paused first:

```bash
pnpm zg floor status <tenant>
```

Each paused cluster raises one escalation, `sleep:ground_truth_floor_breach`, targeting the tag (or, for the residual cluster, the tenant id). It is not raised again while it is open, or within `ground_truth_reescalate_days` (7). There are two ways out:

1. **Verify notes** until the ratio is over the floor. The verify call re-evaluates the floor, so the pause lifts at once:

   ```bash
   pnpm zg note verify <tenant> <note_id> --reason "checked against the runbook" --actor <you> --yes
   pnpm zg note verify <tenant> <note_id> --undo --reason "was wrong" --actor <you> --yes
   ```

2. **Approve the escalation** (`approve_mutation`, step 8). Promotion and contradiction verdicts then proceed in that cluster for `ground_truth_waiver_days` (7), and the next breach escalates again. `reject_mutation` or `acknowledge` keep the pause.

## Step 10: watch tag hygiene (M7)

Every run aliases synonym Tier 2 tags to the most-used one (tag-name cosine >= 0.88, needs the worker's embedder) and flags hub tags on more than 15% of active notes once the tenant has 50 (ADR-0001 D23). Review what it did:

```bash
pnpm zg tag list <tenant>
```

If an alias is wrong (two tags that only look alike), undo it. The tag is then never aliased again:

```bash
pnpm zg tag unalias <tenant> <tag_id> --reason "author is not auth" --actor <you> --yes
```

## Step 11 (optional): tune this tenant's ring thresholds (M8)

The ring thresholds (`ring_edge_floor_weight` and the other `ring_*` promotion keys) default to the install's `system_config` values. If `zg rings status` shows a tenant whose exterior never moves, for example a small knowledge base whose edges sit under the 0.40 floor, override them for that tenant only (ADR-0001 D27). Values are bounded, need a human admin session and a reason, and every change is audited:

```bash
pnpm zg config show  <tenant>                        # install value, override and bounds per key
pnpm zg config set   <tenant> ring_edge_floor_weight 0.25 --reason "edges start at 0.24-0.34" --actor <you> --yes
pnpm zg config reset <tenant> ring_edge_floor_weight --reason "back to install default" --actor <you> --yes
```

The change applies from the tenant's next sleep run. Each run records the values it used, and which were overrides, in `sleep_runs.stats.rings.config`.

By default the floor follows the tenant's own graph (ADR-0001 D28): the 75th percentile of its linking-edge weights, kept within `ring_floor_min` and `ring_floor_max` (0.20 and 0.50), moving at most 0.05 per run, and only once the tenant has 20 linking edges (below that the fixed `ring_edge_floor_weight` applies). Preview it, or turn it off for a tenant that should use a fixed number:

```bash
pnpm zg rings floor <tenant>                         # the floor the next run would use, and why
pnpm zg config set <tenant> ring_floor_adaptive 0 --reason "use the fixed floor here" --actor <you> --yes
pnpm zg config set <tenant> ring_floor_max 0.45 --reason "cap for this tenant" --actor <you> --yes   # optional
```

Each run records how it chose the floor in `sleep_runs.stats.rings.floor`.

## Reproducing this for a new deployment

The same sequence, start to finish, for a new organization on a fresh database:

```bash
pnpm db:migrate
pnpm db:embed-seed                                   # with ZG_EMBED_URL set
T=<new tenant uuid>
pnpm api:key $T <service actor>                      # tenant key for the API
pnpm api:key $T <you> --admin                        # admin key for resolving escalations
pnpm sleep:tenant policy  $T --actor <you> --mode api
pnpm sleep:tenant consent $T --actor <you> --grant   # only after the tenant owner agrees
# run the worker with ZG_TEACHER_API=anthropic; wait for several cycles
pnpm sleep:tenant shadow-report $T --days 14
pnpm sleep:tenant stage   $T supervised --actor <you> --replay-days 7
pnpm sleep:tenant status  $T
```

Each command is audited and can be repeated safely: `policy` and `consent` update the existing row, and `stage` records each change.
