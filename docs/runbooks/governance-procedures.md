# Governance procedures (doc 05 §6) with the `zg` CLI

Doc 05 §6 describes three human procedures as raw SQL and HTTP. The `zg` admin CLI runs each one as a single audited admin transaction over the migration 0013 functions, which hold the rules. Use the CLI rather than hand-written SQL: it validates rules before they reach the database and cannot forget the override, the actor or the audit row.

## Setup

```sh
export ZG_ADMIN_DATABASE_URL=postgresql://<admin login>@<host>:5432/zettel_gress
# The login is a superuser, or a member of zg_admin that is not in zg_api or zg_worker.
# With a superuser login, also: export ZG_ADMIN_ROLE=zg_admin
pnpm zg help
```

In the container image the same CLI is `docker run --rm -e ZG_ADMIN_DATABASE_URL=... zgres packages/cli/src/main.ts <command>`.

Every write needs `--actor <your name>` (recorded on the hash chain) and `--yes`. Read commands need neither.

## Procedure C: escalations (most common)

Escalations come from the sleep cycle (a verdict that touches a Tier 0/1 note, or would demote a human-verified one) and from the post-check gate (Tier 0 vetoes).

```sh
pnpm zg audit list <tenant>                     # open escalations, newest first
pnpm zg audit resolve <tenant> <audit_id> --action reject_mutation \
  --reason "Upholding anchor:rls_default_deny" --actor alice --yes
```

`approve_mutation`, `reject_mutation` or `acknowledge`. Tenant admins can do the same over REST or MCP with an admin-scoped API key. Doc 05's `supersede_anchor` action is Procedure A or B below, not a resolve action.

## Applying an approved Tier 0/1 sleep verdict

Approving a sleep escalation marks the verdict `approved`. If the change touches a Tier 0/1 note, the automatic applier still never applies it (ADR-0002: never automatic). A human applies it:

```sh
pnpm zg verdicts list <tenant>                  # approved verdicts, with min_tier
pnpm zg verdicts apply <tenant> <verdict_id> --reason "Reviewed, same fact" --actor alice --yes
```

The audit row is `admin:sleep:<job>:<action>` under your name. A losing note that is Tier 0 is refused (`ERR-VERDICT`); retiring an axiom is Procedure B.

## Procedure A: promote a Tier 2 fact to a Tier 1 anchor

Criteria (checked in SQL): at least 3 inbound `extends` or `exemplifies` edges, 30 days old, no `contradicts` edge touching the note.

```sh
pnpm zg anchor promote <tenant> <note_id> --tag anchor:postgres_index_concurrency \
  --rule-file rule.json --reason "3 corroborations, stable 40 days" --actor alice --yes
```

`--rule-file` is optional (an anchor can be a tag without a rule). `--force` overrides unmet criteria; the audit row lists exactly which ones. The note becomes `human_verified` by you.

## Procedure B: add or amend a Tier 0 axiom

Pre-flight (doc 05): read the current axioms and check the new one does not contradict them.

```sh
pnpm zg axiom list
pnpm zg axiom upsert axiom:enforce_egress_allowlist --rule-file egress.json \
  --reason "Restrict outbound URLs to the approved domains" --actor alice --yes
```

The CLI refuses semantic checks (`semantic_veto` is prohibited in Tier 0), friction severity, a regex that does not compile as a JavaScript `RegExp` (output rules run in JavaScript), and unknown structural predicates. Axioms live in the system tenant and apply to every tenant. An identical rule is a no-op. Each change writes `insert_tier_0_axiom` or `amend_tier_0_axiom` with the old and new expressions, plus the guard trigger's own `governance_override:*` row.

Example `egress.json`:

```json
{
  "version": 1,
  "description": "Outbound URLs must be on the approved allowlist.",
  "check_type": "regex_deny",
  "scope": "output",
  "pattern": "(?i)https?://(?!(?:[a-z0-9-]+\\.)*example\\.org)[^\\s\"')]+",
  "severity": "veto",
  "on_match": "mask",
  "mask": "[REDACTED_URL]",
  "fallback_instruction": "[REDACTED_URL]"
}
```

## Other admin commands

```sh
pnpm zg audit verify                            # the global hash chain; exit 1 if broken
pnpm zg ingest parked <tenant>                  # ingest jobs that exhausted their retries
pnpm zg ingest requeue <tenant> [--note <id>] --actor alice --yes
```

The sleep-cycle ladder (consent, stage, agents) stays in `pnpm sleep:tenant`, see `sleep-cycle-tenant-onboarding.md`.
