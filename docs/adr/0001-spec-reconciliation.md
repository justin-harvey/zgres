# ADR-0001: Spec reconciliation

- Status: Accepted (M0)
- Date: 2026-12-13
- Sources: `docs/spec/01` to `05`

The five spec documents were written separately and disagree in places. This record fixes one answer for each conflict so the code has a single source of truth. Where this ADR and a spec disagree, this ADR wins; the specs are not edited.

## D1. Canonical names

Use doc 02 names everywhere: `atomic_notes`, `memory_edges`, `tags`, `note_tags`, `tag_rulesets`, `reconsolidation_queue`, `governance_audit_log`, `system_config`, `route_sessions`. `note_edges` (doc 04) and `raw_notes` (doc 03) are aliases in prose only.

## D2. Edge types

`memory_edges.relation_type` allows doc 02's set plus `topical_association`, the provisional type the ingest path creates from kNN neighbours (doc 04 §1.1). The sleep cycle may retype or remove `topical_association` edges; it may never invent other types.

## D3. Where tier lives

Tier is defined on tags (doc 02). `atomic_notes.effective_tier SMALLINT NOT NULL DEFAULT 2` is a denormalised copy equal to the minimum `criticality_tier` of the note's tags, maintained by trigger on `note_tags`. Lowering a note to tier 0 follows the same rule as Tier 0 tags: only `zg_admin` with the override set. Doc 04 Test Case 1 is implemented against `effective_tier = 0`.

## D4. Guardrail coverage

Doc 02 protects only `tags`. The full set of triggers is:

| Trigger | Table | Rule |
|---|---|---|
| Tier 0 tag protection | `tags` | doc 02, unchanged in intent |
| Content append-only | `atomic_notes` | `content`, `source_uri`, `created_at`, `tenant_id` never change for any note (`axiom:raw_note_immutability`) |
| Tier 0 note protection | `atomic_notes` | no UPDATE of any column and no DELETE when `effective_tier = 0` |
| Quarantine grace | `atomic_notes` | `status` may move to `pruned` only after `quarantine_expires_at` (`axiom:quarantine_grace_period`) |
| Tier 0/1 lifecycle exemption | `atomic_notes` | tier 0/1 notes can never be quarantined or pruned by automation |

All raise `SQLSTATE 'ZG000'` with message prefix `ERR-T0-IMMUTABLE` (or `ERR-GRACE`, etc.), so tests and the API can match on it.

**Override.** The session GUC `zettel.governance_override = 'human_admin'` is honoured **only** when `current_user` is a member of role `zg_admin`. The worker role `zg_worker` and API role `zg_api` cannot be granted `zg_admin` (`axiom:no_self_escalation`). Doc 02's GUC-only check would let any session elevate itself.

## D5. Missing schema pieces (added in M1)

- `tenant_id UUID NOT NULL` on every tenant-owned table, RLS default-deny keyed on `current_setting('app.current_tenant_id')` (`axiom:tenant_isolation`).
- `atomic_notes.human_verified BOOLEAN`, `verified_by TEXT`, `verified_at` (15% ground-truth floor).
- `atomic_notes.quarantine_expires_at TIMESTAMPTZ`.
- `atomic_notes.confidence NUMERIC(3,2)` (used by defeasible priority and the contradictions job).
- `atomic_notes_archive` (range-partitioned by `created_at`), `memory_edges_history`, `system_event_log`.
- Revisions: a correction is a new note plus a `superseded_by` edge from old to new. There is no revisions table.

## D6. Grace period and status names

Quarantine grace is 14 days (docs 03, 05), stored as `system_config.quarantine_grace_days`. Doc 04's "30-day grace" example is illustrative only. Doc 05's `status = 'archived'` maps to `pruned`; physical archival is a move into `atomic_notes_archive` after `cold_archive_days`.

## D7. Tier numbers

Defaults (all in `tag_rulesets` / `system_config`, tunable without migrations):

| Tier | logic_weight | decay_rate (per day) |
|---|---|---|
| 0 | 1.00 | 0 |
| 1 | 0.80 | 0.0005 (decay is bypassed for edges touching tier 0/1 anyway, doc 03 Job 4) |
| 2 | 0.40 | 0.0150 (about 0.5 weight after 45 days, matching doc 03's 45-day window) |

## D8. Traversal query (doc 02 Query B), spiked on PG16.16 + pgvector 1.0.0

Findings:
1. PostgreSQL **accepts** the recursive reference inside the ranked FROM-subquery with `ROW_NUMBER()`. No rewrite needed for that.
2. The anchor member joins `memory_edges` on `target_note_id = seed`. A seed with **no inbound edges returns zero rows** (confirmed), and a seed with N inbound edges is emitted N times, multiplying the walk.
3. Cycle guard via `NOT (target.id = ANY(path))` works; A->B->C->A terminates.

Decision: the anchor selects the seed note alone (`FROM atomic_notes n WHERE n.id = ANY($seeds)`), with `relation_type`/`edge_id` NULL at depth 1. Multiple RRF seeds are walked in one query. Depth cap is a parameter, not the literal `3`. The final select deduplicates notes reached by several paths, keeping the highest composite weight.

## D9. Version check

Doc 02 compares `extversion >= '0.8.0'` as text, which is false for `0.10.0` (confirmed). Compare `string_to_array(extversion, '.')::int[] >= '{0,8,0}'`. Current image ships pgvector 1.0.0; we pin the `pgvector/pgvector:pg16` digest in compose and CI.

## D10. Models and hardware profiles

- llama.cpp runs **one model per server process**. Doc 04's `LLAMA_ARG_MODEL_EMBED` does not exist; compose runs `llm-chat` and `llm-embed` as separate services. Image is `ghcr.io/ggml-org/llama.cpp` (the `ggerganov` path is the old org).
- Default compose profile is CPU; `gpu` is an opt-in profile.
- **Cross-family rule.** Online models: SmolLM3 (chat), Qwen3-Embedding (embeddings). Teacher must be a different family from the online chat model **and** from the escalation model. Default teacher is an external API provider (configurable); a local teacher is allowed if its family differs. The online escalation model (M7) must not be the teacher model. This replaces docs 01/04, which name Qwen3-30B-A3B for both roles.

## D11. Latency budgets

Hard gates (any hardware): p95 DB traversal < 45 ms at 3 hops on the 100k synthetic corpus; post-check deterministic layer < 5 ms per sentence buffer. Model latency (TTFT, 250 ms) is measured and reported per profile, not gated, because CPU inference cannot meet it.

## D12. Audit log integrity

`governance_audit_log` gains `prev_hash BYTEA`, `row_hash BYTEA` (SHA-256 over canonical JSON of the row plus `prev_hash`), written by trigger, with UPDATE/DELETE revoked from all app roles. A Merkle checkpoint (RFC 9162 style) is added in M8, because a plain hash chain cannot detect a truncate-and-rechain.

## D13. M1 refinements (added at M1)

Decisions made while building the schema, where the specs and D1 to D12 left a gap.

- **System tenant.** The constitution lives in reserved tenant `00000000-0000-0000-0000-000000000000`. Every tenant can read it, and only `zg_admin` can write it. Edges and tag links stay inside one tenant (composite foreign keys on `(note_id, tenant_id)`), but any tenant's notes may carry constitution tags.
- **Tenant identity is asserted, not verified.** RLS keys on `app.current_tenant_id`, which any session can set. The API and worker set it from the authenticated caller, and app roles must never be reachable any other way. If tenants ever get direct database access, they need one database role per tenant.
- **Tier 0 freeze has a telemetry carve-out.** D4 said "no UPDATE of any column". That would make doc 02 Query C abort whenever an answer cites a constitution note, and it would stop M2 from embedding the seed. Tier 0 notes may still change `touch_count`, `last_touched_at` and `last_consolidated_at`, may have a NULL `embedding` filled once, and may have `effective_tier` re-derived. Every other column is frozen. `content`, `source_uri`, `created_at` and `tenant_id` are frozen for every note, admin included.
- **Escalation covers Tier 1 and ground truth.** Without the admin override, a session cannot create, promote, change or delete a Tier 0 or Tier 1 tag. It also cannot link or unlink one (that changes the note's tier), set `effective_tier` directly, or set `human_verified`. Tier 1 notes are exempt from automated status changes and deletion (doc 03).
- **Override check.** `zg_is_admin()` needs the GUC and a role that is a superuser, or a member of `zg_admin` that is not also a member of `zg_api` or `zg_worker`. A mistaken `GRANT zg_admin TO zg_worker` therefore does not elevate the worker. Every mutation that succeeds only because of the override writes a `governance_override:*` audit row.
- **Quarantine expiry is set by the database.** Entering quarantine sets `quarantine_expires_at` to now plus `quarantine_grace_days`, or later if the caller asks. Leaving quarantine clears it. Only an admin can edit it. Pruning requires `quarantined` status with the expiry passed, and only `pruned` Tier 2 notes may be deleted (the M5 archive move).
- **Audit resolution is a new row.** Doc 02's mutable `resolved_at` is replaced by `resolves_audit_id`, so the hash chain stays append-only. The chain is global, serialised by an advisory lock, and the id is re-drawn under the lock so that id order is chain order. `created_at` is set by the trigger.
- **Rule expressions are JSONB**, checked for doc 05 §5 shape. Tier 0 rules cannot be `semantic_veto` (doc 05 Procedure B).
- **Seed fix.** The AWS key prefix in `axiom:no_secret_exfiltration` is `akia`; doc 05 had `akias`, which never matches a real key. Doc 05 seeded notes for 3 rules; M1 seeds all 19, keeping doc 05's three ids and texts.
- **Avoid `ON CONFLICT` with guarded tables.** BEFORE INSERT triggers, and the audit rows they write, fire even when `ON CONFLICT DO NOTHING` then skips the row. Seeds and idempotent writes use `NOT EXISTS`.
- **DB tests use `node:test`, not pgTAP.** The pinned pgvector image does not ship pgTAP. Tests drive real role, tenant and override combinations through `pg` inside transactions that are always rolled back.
