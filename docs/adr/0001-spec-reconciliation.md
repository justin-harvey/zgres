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
