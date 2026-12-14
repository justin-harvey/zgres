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

## D14. M2 ingest refinements (added at M2)

Decisions made while building capture-first ingest, where the specs and D1 to D13 left a gap.

- **Persist, then enrich.** One transaction inserts the raw note and an `ingest_jobs` row and commits before any model call. Initial tags and ingest-scope rules run after the insert in savepoints, so they can flag or quarantine but never undo it. Any failure after that commit (model down, timeout, bad vector, database error) still returns 201 with `enrichment: "queued"`, because a client that retries on an error would duplicate the note.
- **Retry queue is `ingest_jobs`.** Backoff starts at 30 s, doubles, caps at 1 h, and parks the job (`next_attempt_at = 'infinity'`, `ingest_embed_parked` event) after `ingest_max_embed_attempts` (8). The API leases its own job for 60 s while it embeds inline so the worker does not race it; both paths lock the job row and the loser does nothing. The worker finds tenants with due jobs through `zg_tenants_with_due_ingest_jobs()` (zg_worker and zg_admin only; returns tenant ids only), then works each tenant under RLS.
- **Ring assignment.** No `ring_hint` places the note in `exterior` (doc 03 perimeter-first). `connective` and `exterior` hints are honoured as given. Only a `core` hint is gated: above the threshold the note goes to `connective`, the matched card is reinforced, and a `suspected_duplicate` event is queued for the sleep cycle. A core candidate waits in `connective` until its embedding exists. A quarantined note keeps its provisional ring and gets no edges.
- **Gate scope.** Query D runs against the tenant's own active core notes only. The constitution is governance, not memory, so it is never a dedupe target.
- **Lexical term.** Query D's `ts_rank_cd(search_tsv, plainto_tsquery(candidate))` ANDs every candidate lexeme, so any candidate longer than a few words scores about 0. It is replaced by lexical coverage: the share of the candidate's lexemes found in the existing note (`zg_lexical_coverage`). The 70/30 blend and the 0.50 cosine floor are kept (`zg_calibrated_likeness`, mirrored by `calibratedLikeness` in `@zgres/core` and checked for parity in the DB tests). The gate is strict: likeness equal to the threshold passes into core.
- **Reinforcement on a gate match.** There is no note-level Hebbian weight, so "reinforce the matched card" means: create or strengthen the `topical_association` edge from the new note to the card (provisional weight, then one `reinforceCited` step) and add one to the card's `touch_count`.
- **Provisional kNN edges.** Up to `ingest_knn_k` (5) nearest active notes in the tenant with raw cosine at least `ingest_edge_min_similarity` (0.60) get a `topical_association` edge, weight half the raw cosine, kept within [0.05, 0.5], so a fresh edge never outranks a default-weight curated edge.
- **Ingest-scope rules.** `regex_deny` rules with `scope: ingest` on any visible tag run with Postgres regex semantics after the insert. `veto` quarantines (14-day grace from the database), `friction` queues a `friction_flag`, and both write an audit row with `requires_review`. A pattern that fails to compile is logged (`ingest_rule_error`) and reported as a flag; it never blocks capture. `unfiltered_raw_ingest` and `enforce_core_likeness_ceiling` are enforced by construction.
- **Authentication.** Bearer tokens map to a tenant and actor through `ZG_API_KEYS` (SHA-256 hashes only, never the tokens). The tenant always comes from the key, never from the request.
- **Embedding input** is capped at 16,000 characters. The stored note is never truncated, and its metadata records `embedding_input_truncated`. Documents are embedded without Qwen3's query instruction (that belongs to recall, M3).
- **Calibration with the real model (Qwen3-Embedding-0.6B Q8_0, `bench/likeness-calibration.ts`).** Near-duplicate cosine 0.999 (likeness 0.998), paraphrase 0.67 (0.357), same topic but a new fact 0.72 (0.362), contradiction 0.73 (0.357), same domain 0.44 (0), unrelated 0.27 (0). So with the doc 02 floor, a same-topic note that adds a new fact, or contradicts the card, is diverted from core. Nothing is lost (it lands in connective and is queued as a suspected duplicate), but the floor and threshold need calibrating on a labelled set (M8).

## D15. M3 recall refinements (added at M3)

Decisions made while building hybrid recall, the walk and the synthesis stream, where the specs and D1 to D14 left a gap.

- **Lexical side ORs the query.** Query A's `plainto_tsquery` ANDs every lexeme, so a natural question matches almost no note (the same problem D14 found in Query D). Recall uses `zg_recall_tsquery`, which ORs the query's lexemes, and `ts_rank_cd` rewards notes that cover more of them. A stopword-only query has no lexical side.
- **Semantic side has a floor.** Nearest-neighbour search always returns neighbours, so without a floor every query "finds" notes and the model answers from unrelated memory. A vector hit counts only at raw cosine 0.45 or more (`RECALL_MIN_SIMILARITY`). With Qwen3-Embedding and its query instruction, relevant question/note pairs scored 0.66 to 0.72 and unrelated ones at most 0.36. This is a four-pair check, not a calibration; it joins the M8 calibration work.
- **Query embedding.** Queries are embedded with Qwen3's asymmetric form (`Instruct: <task>\nQuery:<query>`); documents stay bare (D14). If the embedder is down, recall runs lexically only and the trace says `semantic: "unavailable"`; it does not fail.
- **Anchors and the walk.** The top 3 RRF results (k = 60) are the anchors, walked together in one statement (D8). `max_hops` counts edges from an anchor (anchor depth 0), 1 to 6, default 3. `max_forks` is 1 to 6, default 3, applied per frontier note by composite weight. A child below the 0.05 floor is not emitted (doc 02 tested the parent, which let below-floor children through). `superseded_by` edges are never followed; every other type is, including `contradicts`, so contradictions reach the context. A note reached by several paths keeps its best path. Recall sees the tenant's active notes and the constitution.
- **Context builder.** Notes are packed in order (anchors by RRF, then walked notes by composite weight) until `token_budget` (128 to 16,000, default 1,200) is spent. Tokens are estimated at four characters each, rounded up; there is no tokenizer call. The note that overflows is cut at a word boundary if at least 48 tokens remain, and everything after it is omitted. Each block is headed `[n] (<ring> ring, tier <t>, anchor | hop <d> via <relation>)`.
- **Citations are short refs.** The model cites `[n]`, not UUIDs: a 3B model copies a two-digit number reliably and a 36-character UUID poorly, and UUIDs cost about 20 tokens each. The API maps refs back to note ids. `complete.citation_ids` lists the context notes the answer cited, in first-cited order (full UUIDs in the answer are also accepted); `context_note_ids` lists every note the model saw. Refs that point outside the context are dropped here and become M4's `require_valid_citation_uuids` check.
- **SSE contract additions.** `traversal_trace` adds `embed_ms`, `semantic`, `context_notes`, `context_tokens` and `omitted_notes`. `complete` adds `context_note_ids`, `finish_reason` (`stop`, `no_context`, `client_closed`, `synthesis_error`), `model`, `ttft_ms` (from request start, so it includes retrieval) and `total_ms`; `queue_touch_id` is null until M4 publishes touches. A model failure sends an `error` event and then `complete` with the context ids, so the client still gets the notes. With no context the model is not called and the answer says memory does not cover the question. Validation and database failures happen before the stream opens and return 400 or 503 JSON.
- **Deferred fields.** `include_governance_trace` (M4), `interactive`, `route_session_id` and `selected_branch_id` (M7) are accepted so doc 04 clients do not break; `interactive: true` runs a normal recall and the trace says `interactive: "unavailable"`.
- **Connections.** The query is embedded before a connection is taken, and the read transaction ends before synthesis, so a slow model never holds a database connection.
- **Neighbourhood.** `GET /v1/graph/neighborhood/{note_id}?depth=1..3&max_nodes=1..200` expands edges in both directions, includes every status (it is an inspector), reports `tier`, `ring`, `status` and the tier's `decay_rate` in place of doc 04's undefined `decay_factor`, and sets `truncated` when the node cap cut it short. A note the caller cannot see is a 404.
- **Chat model.** `llm-chat` runs SmolLM3-3B Q4_K_M from `ggml-org/SmolLM3-3B-GGUF` on the pinned llama.cpp image with `--jinja --reasoning-budget 0`, so the stream starts with answer text rather than a reasoning block. Answers are capped at 512 tokens (`ZG_CHAT_MAX_TOKENS`). The doc 04 cascade to a larger model is M7.
