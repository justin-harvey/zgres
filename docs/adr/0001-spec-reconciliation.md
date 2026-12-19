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
- **Provisional kNN edges.** Up to `ingest_knn_k` (5) nearest active notes in the tenant with raw cosine at least `ingest_edge_min_similarity` (0.60; 0.48 since D26) get a `topical_association` edge, weight half the raw cosine, kept within [0.05, 0.5], so a fresh edge never outranks a default-weight curated edge.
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

## D16. M4 post-check gate and reinforcement refinements (added at M4)

Decisions made while building the post-check governance gate and the touch queue, where the specs and D1 to D15 left a gap.

- **Which rules are active.** Doc 03 §3 takes the tags of the retrieved notes. Secret masking cannot depend on what was retrieved, so every Tier 0 and Tier 1 rule with `scope: output` applies to every answer, and a Tier 2 output rule applies when a retrieved note carries its tag. Rules are loaded in the recall read transaction.
- **Patterns run as JavaScript regular expressions** with flags `g`, plus `i` when the pattern starts with PCRE `(?i)` (JavaScript rejects inline flags). Never `m`: the PEM alternative needs `$` to mean end of text. Ingest rules still run with Postgres regex semantics (D14).
- **Sentence-buffered release.** Model text is released at sentence ends (`.`, `!` or `?` before whitespace, or a newline), at least 48 characters behind the newest text, and never at a boundary that a rule match crosses or inside an open `[`. A secret split across tokens, or a PEM block still being written, is therefore masked before any of it leaves. Unit tests replay every red-team case under many token splits and require identical output.
- **Tier 0 output rules amended (migration 0011, doc 05 Procedure B, audited).** The M1 patterns matched only the start of some secrets, so masking left the rest in the answer: the JWT rule matched 8 characters of the header, the PEM rule only the armour line (and missed RSA, EC, OPENSSH and encrypted keys), the bearer rule masked prose such as "bearer token" and could span a line. The amended patterns mask the whole JWT, the whole PEM block (an unclosed block matches to the end of the text), GitHub `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_` tokens, AWS `AKIA` and `ASIA` key ids, bearer values of 16 characters or more, and card numbers written with spaces or dashes. Two optional keys join the rule expression: `on_match` (`mask`, the default, or `block`) and `mask` (the replacement text).
- **Veto handling.** A `mask` veto replaces the match inline (`[REDACTED_SECRET_TOKEN]`, `[REDACTED_PII]`) and the answer continues: the outcome is `remediated`. A `block` veto (`axiom:no_harm`) stops the draft before the offending sentence leaves, then redrafts once with the rule injected into the system prompt (doc 03 §3 step 3). If the redraft is blocked too, the client gets the rule's `fallback_instruction` and `finish_reason: "governance_blocked"`. Unresolved citations (`require_valid_citation_uuids`) become `[UNVERIFIED_CITATION]` inline, as doc 05 says, without a redraft: a 30 s CPU redraft for a stray ref is not worth it.
- **Tier 0 fails closed.** A Tier 0 output rule the gate cannot evaluate (a pattern that does not compile, an unknown structural predicate, an `sql_invariant` on output) blocks the answer with no redraft. Tier 1 and Tier 2 rules in that state are reported as `rule_error` and skipped.
- **Friction (Tier 1) discloses.** Friction rules that fire append `> [Governance Disclosure] <fallback_instruction>` lines after the answer, once per rule, and queue a `friction_flag` event (doc 03 §3 step 4).
- **Deterministic semantic predicates first.** `require_rls_enabled_on_schema` checks for `CREATE TABLE` without `ENABLE ROW LEVEL SECURITY`. `forbid_silent_contradiction_drop` checks that when a context note was reached through a `contradicts` edge, the answer cites it and the note it contradicts. `require_inline_citations` flags an answer that cites no context note. Every other `semantic_veto` (today `prohibit_silent_breaking_change`) goes to a pluggable `SemanticVerifier`, which must not be the answering model. None is configured yet, so those rules are reported as skipped (`no_verifier`). A verifier that exceeds `semanticBudgetMs` (250 ms default) is bypassed under `anchor:online_latency_budget`, which is disclosed.
- **SSE contract.** `governance_status` comes after the deltas and before `complete`, with `phase: "final"`, `post_check` (`passed`, `flagged`, `remediated`, `redrafted`, `blocked`), `tier_0_conflicts`, `tier_1_flags`, `violations` (rule, tier, check type, severity, action, count) and `audit_id`. `include_governance_trace` adds violation details, the rules evaluated, the semantic layer's checked and skipped lists and the recall id. Before a redraft or a blocked fallback, a `governance_status` with `phase: "redraft"` or `"blocked"` and `discard_streamed` tells the client to drop what it showed. Doc 04's `quarantine_detected` is dropped: recall reads only active notes. `complete` adds `model_ttft_ms` (first model token); `ttft_ms` is now the first released delta, which sentence buffering delays.
- **Audit.** One `governance_audit_log` row per recall where the gate recorded anything, action `post_check:<outcome>`, `target_table` `recall`, `target_id` the recall id, `requires_review` when any veto fired. The row holds rule names, actions and counts, never the matched text.
- **Touch events.** After the first released chunk the API inserts one `touch_reinforce` row (payload `state: "open"`, the doc 03 §3 fields) off the streaming path, and finalises it at the end with the cited ids (`state: "final"`). Cited edges are the best-path edges into context notes the answer cites; the rest of the context's edges are uncited. Touch writes commit with `synchronous_commit = off`: a crash may lose a touch, which is harmless, and audit rows always commit synchronously.
- **Touch consumer.** The worker finds tenants with pending touches through `zg_tenants_with_pending_touches` (worker and admin only) and applies doc 02 Query C coalesced per batch: each edge and note gets one new row version per pass, with c boosts and u nudges in closed form (`1 - (1 - w) * 0.95^c`, then `max(0.05, w * 0.985^u)`), which equals Query C for one event. Every retrieved note gets a touch per event (doc 03 §3); constitution notes are skipped by RLS. Rows are locked in id order with `FOR NO KEY UPDATE`. `FOR UPDATE` would block the `FOR KEY SHARE` that inserts take for their foreign-key checks, and the bench showed one-second stalls. An open row older than 10 minutes (a crashed request) is applied as touches only. If the set-based pass fails, events are applied one at a time and a failing one is logged (`touch_apply_error`) and marked processed.

## D17. M5 sleep-cycle refinements (added at M5)

Decisions made while building the sleep cycle and the governance audit API, where the specs, D1 to D16 and ADR-0002 left a gap.

- **ADR-0002 accepted as the standard ladder.** Every tenant gets `teacher_mode = api`, no consent and `stage = shadow` until an admin changes them. A pass with no consent runs the deterministic jobs only, and its report says why the teacher was skipped. See ADR-0002 and `docs/runbooks/sleep-cycle-tenant-onboarding.md`.
- **Default teacher.** The `api` rung uses Claude (`claude-opus-5-5`, effort `high`) through the official SDK, with JSON-schema structured output and the server-side refusal fallback (`fallbacks: "default"`). The `local` rung calls a llama.cpp server with a JSON-schema response format. `StubTeacher` is deterministic and is used by tests and benches. Online families are listed in `online_model_families` (`smollm,qwen`), and a teacher whose model id names one is refused (`ERR-CROSS-FAMILY`).
- **Masking before text leaves.** `zg_teacher_mask` applies every Tier 0/1 output rule with Postgres regex semantics. It strips PCRE `(?i)` in favour of the `i` flag and rewrites `\b` as `\y`. A rule that cannot be evaluated fails the run, so no unmasked text leaves. Postgres prefers the longest match, so an unclosed PEM block masks to the end of the note. That over-masks, which is the safe direction.
- **Contradiction candidates come from the neighbour band.** Doc 04 Test Case 2 pairs (for example "multi-process disk-based" vs "single-threaded in-memory") sit well below the 0.92 dedupe line, so nearest neighbours between 0.70 and 0.92 become `contradictions` candidates, alongside friction flags. A note's single nearest neighbour is used; a wider fan-out joins the M8 calibration work.
- **Friction triage stays deterministic.** A friction flag between a Tier 2 claim and a Tier 0/1 note is escalated without a teacher (`sleep:contradiction_escalated`). It targets the Tier 2 claim, and `new_state.authoritative_note_id` names the rule it conflicts with.
- **Job 2 (noise) moved into M5** from M7, because Test Case 4 needs it. A note is noise when it is Tier 2, older than `noise_min_age_days` (30), never touched, has no edges, and its density (distinct lexemes per word) is at or below the `noise_density_percentile` (5%) of the tenant. The cut uses `percentile_disc`: `percentile_cont` rounds in double precision and missed the very notes at the cut. Noise goes to quarantine, then follows the normal 14-day lifecycle. Job 3 (tag hygiene) stays in M7.
- **Decay.** Tier 2 edges decay by `e^(-0.015 d)` per day since the last decay, and prune to `memory_edges_history` (reason `decay_prune`) below 0.05. Provenance edges (`duplicate_of`, `superseded_by`) and Tier 0/1 edges never decay.
- **Lifecycle and archive.** A quarantined note past its grace that something still references is released; otherwise it is pruned. A note pruned for 90 days or more moves to a yearly `atomic_notes_archive` partition, and its edges go to history (reason `note_archived`). `status_changed_at` is stamped by trigger; only an admin can backdate it.
- **Rounds within a run.** One run repeats issue, judge and submit until the watermark backlog is empty, the verdict cap is reached, no progress is made, or the time budget (30 minutes) runs out. Verdicts are applied once at the end, so `max_supersedes_per_run` stays a per-run cap. A job that hits its candidate cap stops the batch, so the rest of the notes keep their watermark order.
- **Trigger returns `queued`.** `POST /v1/workers/sleep-cycle/trigger` returns 202 with `status: "queued"` and the run id. The worker claims queued runs. `GET /v1/workers/sleep-cycle/{id}` reports stats and verdict counts by status. `incremental` must be `true`, since full re-scans are not offered.
- **Admin key scope.** API keys may carry an `:admin` suffix (`pnpm api:key <tenant> <actor> --admin`). Only admin keys may resolve audit rows (403 otherwise). Resolving needs no database admin role: `zg_resolve_audit` is a definer function that checks the row is open and in the caller's tenant, inserts the resolving row, and approves or rejects the linked verdict. A second resolve is a 409.
- **Still open.** An approved verdict that touches a Tier 0/1 note is recorded as approved but not applied: changing a Tier 0/1 note follows doc 05 Procedure B, which arrives as the `zg` admin CLI in M6 (done, see D18). The 15% ground-truth floor is M7.

## D18. M6 interfaces, admin procedures and packaging (added at M6)

- **MCP SDK.** The official MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.5.0, the stable line implementing the 2026-07-28 spec), not the v1 `@modelcontextprotocol/sdk` package BUILD-PLAN named. Stateless serving: one server instance per HTTP request, built for the caller, and one per stdio connection.
- **One pipeline, two doors.** The recall route's body moved into `runRecall` (`packages/api/src/recall-run.ts`). The SSE route and `tool_memory_recall` both call it, so the gate, redraft, friction flags, touches and audit rows cannot drift apart. The MCP tool returns the final answer and the `governance_status` events instead of a stream.
- **Tool names** follow doc 04 (`tool_*`), with one addition, `tool_sleep_cycle_status`, mirroring the M5 `GET /v1/workers/sleep-cycle/{id}` route. `tool_governance_resolve_audit` is registered only for admin keys: least privilege by absence, not by a 403.
- **Two MCP profiles.** `memory` (API keys, as REST) and `sleep-agent` (ADR-0002 agent rung). The agent profile carries no tenant of its own: the `zg_agent_*` login pins tenant and model in SQL (`zg_agent_context`), so this closes the BACKLOG M6 item "sleep MCP tools" without a second identity system. stdio only.
- **HTTP transport security.** Bearer key checked before the SDK sees the request (401 with `WWW-Authenticate`), `Host` header allowlist (loopback by default, `ZG_MCP_ALLOWED_HOSTS` to widen). No OAuth in v0.1.0.
- **Admin procedures in SQL (migration 0013).** Doc 05 Procedures A and B, applying approved Tier 0/1 verdicts, and re-queueing parked ingest jobs are `zg_admin_*` functions: SECURITY INVOKER (RLS and guard triggers apply), `zg_is_admin()` required, EXECUTE for `zg_admin` only, each writing its own procedure audit row besides the triggers' override rows. The CLI only validates what SQL cannot (JavaScript regex syntax, structural predicate names) and needs `--actor` and `--yes` on writes.
- **Procedure A criteria** are doc 05's (3 inbound `extends`/`exemplifies`, 30 days) plus "no contradiction flags" read as no `contradicts` edge touching the note. `--force` exists because doc 05 also allows SME sign-off; it never skips the admin check and the audit row lists the unmet criteria.
- **Procedure B** keeps Tier 0 in the system tenant, refuses `semantic_veto` and friction severity, and refuses to retire a Tier 0 note through a sleep verdict (`ERR-VERDICT`): amend the axiom instead.
- **Doc 05's `supersede_anchor`** resolve action is not a resolve action here: superseding an anchor is Procedure A or B.
- **One image, not three.** BUILD-PLAN named `zgres-api`, `zgres-worker` and `zgres-db` images. One `zgres` image runs every entry point from the TypeScript sources (Node 24 type stripping, no build step), and migrations run from it as the one-shot `zettel-migrate` service instead of being baked into a database image. The database stays the pinned upstream pgvector image.
- **GHCR on tags only** (`v*.*.*`, multi-arch, after the full gates). Publishing every `main` push stays an open decision for Justin.
- **Service logins.** `pnpm db:logins` creates `zgres_api` and `zgres_worker` (NOINHERIT logins with an INHERIT grant of the app role, SCRAM verifiers only), so compose no longer needs `ZG_DB_ROLE`.
- **Supabase: revoke rather than move the schema.** ADR-0002 suggested moving zgres out of `public`. Every function pins `search_path = public, pg_temp` across 13 migrations, so instead migration 0014 `zg_harden_api_roles()` revokes all privileges and default privileges from `anon`, `authenticated` and `service_role`, and the migrator re-runs it after every migration. Invoker functions stay executable through `PUBLIC` (the Postgres default) but run with the caller's rights, and those roles hold none; definer functions were already closed to `PUBLIC` (M1). Supabase Auth JWTs are not accepted in v0.1.0.


## D19. Project name spelling (added after v0.1.0)

- **The name is Zettel-Gres** (single s, matching `zgres`), decided by Justin on 2026-12-15. Prose, spec file names and contents (Markdown and `.docx`), the architecture diagrams, the MCP server name (`zettel-gres`, also the bearer realm), the compose and CI database (`zettel_gres`) and every example command now use it.
- **Two identifiers keep the old spelling on purpose.** Migrations 0001 to 0014 are checksummed by `scripts/migrate.ts`, so their comments are not edited. The seeded constitution notes carry `source_uri = 'urn:zettel-gress:seed:05:<rule>'`, and `source_uri` is append-only under the Tier 0 raw-note immutability rule, so that URN prefix is a frozen identifier, not a typo to fix. New identifiers use `zettel-gres`.
- **Upgrading a v0.1.0 deployment.** The compose stack now expects a database called `zettel_gres`. With the apps stopped, run `docker compose exec zettel-db psql -U postgres -d postgres -c "ALTER DATABASE zettel_gress RENAME TO zettel_gres"`, then `docker compose up -d` (the database container is recreated with the new healthcheck; the volume is kept). An MCP client registered as `zettel-gress` keeps working; re-add it as `zettel-gres` to match.

## D20. M7 ground-truth floor (added at M7)

Doc 03 and doc 05 (`axiom:human_ground_truth_floor`) pause automated pruning "within any regional cluster" whose human-verified share of active notes falls below 15%, and require a human review before pruning resumes. Migration 0015.

- **Cluster, which the specs never define.** A tag cluster is the active notes carrying a Tier 2 tag (resolved to its canonical tag, ready for Job 3), when there are at least `ground_truth_min_cluster_size` (10) of them. Every other active note of the tenant forms one residual cluster, keyed by the tenant id. A note in several tag clusters is paused when any of them is. Tags, not graph components or embedding clusters, because ingest tags are the regions doc 03 reasons about (hub tags, Job 3), they are cheap and stable, and a connected component would usually be the whole tenant. Small tags fold into the residual so that a two-note tag cannot pause anything alone.
- **Ratio** is `human_verified` active notes over active notes, all tiers, recomputed into `ground_truth_clusters` (a derived snapshot) at the start of every run and again by the applier.
- **What "pause" covers.** Noise quarantine (Job 2) and pruning of expired quarantine skip paused notes. Releasing quarantine and the archive move of already-pruned notes go on, since neither drops knowledge. Job 4 keeps decaying a paused edge's weight but does not delete it, so recall sees honest weights and nothing is lost; when the pause lifts, an edge below 0.05 is pruned on the next pass. The applier leaves *pending* dedupe and contradiction verdicts on paused notes pending (`floor_paused`). Verdicts a human approved apply, because the approval is the human review. Candidate issuing is not paused: in shadow the verdicts are the evidence an admin needs, and a pending verdict applies once the pause lifts.
- **Escalation.** One `requires_review` audit row (`sleep:ground_truth_floor_breach`, `target_table = ground_truth_clusters`) per paused cluster, not repeated while it is open or within `ground_truth_reescalate_days` (7). Dry runs and `zg floor status` evaluate but never escalate.
- **Ways out.** Approving the escalation (`approve_mutation`) waives the floor for that cluster for `ground_truth_waiver_days` (7). Rejecting or acknowledging it keeps the pause. Or raise the ratio: `zg_admin_verify_note` (`zg note verify`, with `--undo`) is the first way to mark a Tier 2 note human-verified without promoting it to Tier 1. Like the 0013 procedures it is SECURITY INVOKER, `zg_is_admin()` only, and audited (`verify_note` / `unverify_note`).
- **Consequence.** A new tenant has no verified notes, so every cluster starts paused and the sleep cycle consolidates nothing until a human verifies about 15% or approves a waiver. That is the axiom as written. The M5 tests set the floor to 0 (`floorOff`) because they test other jobs, and `bench/sleep-cycle.ts` has not been re-run under the floor.

## D21. M7 ring migration (added at M7)

Doc 03 Job 6 moves Tier 2 notes between the exterior, connective and core rings. Migration 0016, sleep job `rings` (in the cron and default job lists), stats under `sleep_runs.stats.rings`.

- **Two citation counts.** `memory_edges.cited_count` stays path utility: an edge that led to a cited note, read by traversal ranking and edge pruning. The new `atomic_notes.cited_count` is node utility: every citation of the note in a final answer, including 0-hop entry hits that no edge reached, so a standalone fact can still reach core. The touch worker counts a cited id only if that event also retrieved it. Notes start from a backfill of the touch events still in the queue.
- **Stale clock.** `atomic_notes.last_cited_at` is written only by the touch worker, never `updated_at` or any housekeeping write, so tag hygiene or re-embedding cannot reset the 45-day clock. `ring_changed_at` is stamped by a trigger (like `status_changed_at`, it cannot be backdated outside an admin session). A Tier 2 core note is demoted when `greatest(coalesce(last_cited_at, created_at), ring_changed_at)` is more than `ring_core_stale_days` (45) ago, so a new note or a fresh promotion always gets the full window. Partial index `idx_atomic_notes_core_stale`.
- **Promotion reads node signals, not edge weights.** Doc 03's exterior to connective rule needs two `extends`/`exemplifies` edges at 0.60. Ingest only ever writes `topical_association` edges, so it could never fire, and gating on weights starves new notes (low weights lose the utility-weighted walk, so they never get the citations that would raise them) and lets one hub edge pull in weak neighbours. Built instead: exterior to connective needs `touch_count >= 3` plus a structural floor of `ring_connective_min_edges` (1) linking edge (any type but `contradicts`, `superseded_by`, `duplicate_of`, other end active) with `hebbian_weight >= ring_edge_floor_weight` (0.40). Connective to core uses no edges at all: node `cited_count >= 5`, `novelty_delta >= 1 - core_likeness_threshold`, cited within the stale window (so it is not demoted at once), no unprocessed friction flag on either side of the note and no open `sleep:` escalation. Weights stay bounded in [0.05, 1] by Query C's closed form and are used for traversal only. This also defuses the M5 decay/uncited-nudge compounding for rings.
- **Capacity.** Core may hold at most `core_capacity_alert_pct` (20%) of the tenant's active notes, counted after this run's demotions; candidates are ranked by `cited_count`, then recency, and the rest wait (`promotion_capacity_held`).
- **Floor, asymmetric.** Inward promotion skips notes in a paused ground-truth cluster (`promotion_floor_held`): automated signals must not pull unverified notes into core while human ground truth is thin. Two exceptions: a `human_verified` note is ground truth itself and may move, and a paused residual cluster smaller than `ground_truth_min_cluster_size` does not hold promotion (a new tenant would otherwise never promote). Demotion never pauses. `zg_admin_verify_note` now re-evaluates the floor at once (without escalating), so a verification that lifts a cluster above 15% takes effect immediately.
- **Not changed: the hygiene pause.** Advice reviewed at M7 suggests keeping dedupe, quarantine, decay pruning and archival running under the floor. Doc 03 says pruning and consolidation pause, and D20 built that; changing it is Justin's call (BACKLOG).
- **Telemetry.** `ring_migration` info event per run that moved notes (ids capped at 100 per direction); `ring_health_alert` warn event when core is above 20% of active notes or exterior above `ring_exterior_alert_pct` (60%) in a run that promoted nothing out of exterior. Dry runs report but move and log nothing.
- **Not built.** "Redundant parallel paths are simultaneously compressed into unified relational edges" needs a definition of a redundant path and a teacher or a rule to merge relation types; deferred (BACKLOG). Archive rows do not carry the new columns yet.

## D22. Pruning runs under the ground-truth floor (added at M7, amends D20)

Justin's decision, 2026-12-16. Migration 0017. Doc 03 pauses "automated noise pruning and edge consolidation" in a cluster below the 15% floor. Under that rule a breached cluster cannot shed noise while it waits for human review, so it fills with junk exactly when nobody is checking it, and a new tenant consolidates nothing.

- **No longer paused:** noise quarantine (Job 2), pruning of expired quarantine, cold archival, Job 4 edge deletion, and applying dedupe verdicts. The stats keys `noise_paused`, `prune_paused` and `edges_prune_paused` are gone.
- **Still paused in a breached cluster:** inward ring promotion (D21) and *pending* contradiction verdicts, where a teacher decides which fact wins. That is the self-reinforcing drift the axiom guards against. A verdict a human approved still applies.
- **Unchanged:** evaluation, the `sleep:ground_truth_floor_breach` escalation (its text now says what pauses), the waiver, and `zg note verify`, which re-evaluates at once (D21).
- The archive move now also copies `cited_count`, `last_cited_at` and `ring_changed_at`.

## D23. M7 tag hygiene and drift correction (added at M7)

Doc 03 Job 3. Migration 0018, sleep job `tag_hygiene` (now in the cron and default job lists), stats under `sleep_runs.stats.tag_hygiene`.

- **Tag embeddings.** `tags.embedding` and `tags.embedding_model`. The database cannot embed, so the Node worker embeds missing or stale-model tag names before the run (`embedTags`, name separators become spaces: `topic:build_cache` becomes `topic build cache`). Only tags embedded by the same model are compared. A pg_cron-only deployment has no embedder: its runs report `tags_unembedded` and alias nothing.
- **Synonyms.** Cosine >= `tag_synonym_similarity` (0.88, doc 03's number). Checked against Qwen3-Embedding-0.6B: auth~authentication 0.92, payments~payment 0.94, db~database 0.95, k8s~kubernetes 0.97 merge; auth~author 0.71, payments~refunds 0.74, billing~invoicing 0.83, system~system/telemetry 0.68 do not. Conservative; tune with the M8 labelled set.
- **Canonical mapping as stars.** The most-used tag (by active notes) of a group is canonical; a tag joins only if it is itself similar enough to that canonical tag and used no more, so similarity cannot chain (a~b, b~c does not alias c to a). A tag that is already canonical for others is not aliased. `note_tags` rows stay as they are: anything that groups by tag reads `coalesce(canonical_tag_id, id)`, as the floor clusters already did, so aliasing is cheap and reversible.
- **Undo.** `zg_admin_unalias_tag` (`zg tag unalias`, human admin, audited `unalias_tag`) clears the alias and sets `alias_blocked`, so the next run does not alias it again. `zg tag list` shows aliases and hubs.
- **Hub tags.** "Non-root" is read as Tier 2: Tier 0/1 and rule tags are governance roots and never touched. A tag (counted through its aliases) on more than `tag_hub_pct` (15%) of active notes is flagged (`hub_flagged_at`, `tag_hub_flagged` warn event) once the tenant has `tag_hub_min_active` (50) active notes, so a small tenant does not flag every tag. The flag clears when the tag falls back under. The teacher's hierarchical split is not built (BACKLOG).
- **Order.** Tag hygiene runs first in a run, before the floor evaluation, so floor clusters see this run's aliases. Like all hygiene it runs under the floor (D22). Aliasing a Tier 2 tag is a `system_event_log` event (`tag_synonym_alias`), per the conflict matrix for Tier 2 automation.

## D24. M7 interactive decision-tree routing and route sessions (added at M7)

Doc 04 §1.2, doc 02 Table 9. Migration 0019 (`resolved_branch_id`, `resolved_at`, `zg_expire_route_sessions`).

- **Opt-in by default.** `interactive` defaults to `false` so existing headless callers and M3 to M6 integrations keep running straight through to synthesis. Passing `interactive: true` checks tenant anchors (in RRF order) for an ambiguous hub before walking. System-tenant constitution notes are never hubs (consistent with the composite FK `(hub_note_id, tenant_id)` on `route_sessions`).
- **Ambiguity rule.** Candidate branches are the hub's outgoing active edges (excluding `superseded_by` and edges below `TRAVERSAL_WEIGHT_FLOOR`), ordered by `hebbian_weight` descending (matching `traverse()` fork ordering) and capped at `max(2, max_forks)`. Each branch's `branch_id` is its `target_note_id` UUID and its `score` is its `hebbian_weight`. A hub is ambiguous when it has at least two branches and `top1.score - top2.score < branch_ambiguity_margin` (default `0.120` in `system_config`; setting `0` disables pausing).
- **Deterministic qualifying question (no CPU model call).** Uses `atomic_notes.routing_prompt` on the hub when authored; otherwise synthesizes a concise question listing each branch's label (`summary`, or first sentence / 80-char prefix of `content`). Pausing emits `traversal_trace` (`interactive: "paused"`), `qualifying_question`, and `complete` (`finish_reason: "awaiting_clarification"`, `route_session_id`), skipping synthesis, post-check and touches.
- **Resume and status codes.** Both REST (`POST /v1/memories/recall`) and MCP (`tool_memory_recall`) resume when `route_session_id` and `selected_branch_id` are provided together (providing only one is a 400). On resume, the session row is locked `FOR UPDATE` under tenant RLS: missing or another tenant's session returns 404 (`route_session_not_found`), expired returns 410 (`route_session_expired`, persisting `status = 'expired'` before failing), already resolved returns 409 (`route_session_already_resolved`), and a branch not in `candidate_branches` returns 400 (`invalid_branch_id`). Valid resumes mark the session `resolved`, walk only the hub, the chosen branch and its descendants up to `max_hops` (excluding unselected sibling branches), and run the normal synthesis, post-check and touch pipeline (`interactive: "resumed"`).
- **Expiry sweep.** `zg_expire_route_sessions(p_retain_hours DEFAULT 24)` runs in the worker loop to mark overdue pending sessions `expired` and prune terminal rows older than 24 hours, keeping recently expired sessions around long enough to answer HTTP 410 rather than 404.

## D25. Walk seeds: only strong anchors expand (added at M8, 2026-12-18)

Doc 02 Query B walks from every anchor Query A returns. On Qwen3-Embedding that was the main precision leak: the third anchor is often a note only one retriever found (RRF about 1/61 against about 2/61 for a note both found, so about 0.5 of the top score). Walking from it pulled whole unrelated chains into context. Graph recall was already 100%, so the extra notes only cost F1 (multi-hop -4.7% against flat RAG, docs/bench/M8.md 1b).

- **Rule.** An anchor seeds the walk only when its RRF score is at least `TRAVERSAL_SEED_MIN_RATIO` (0.7, `packages/core/src/recall.ts`) times the top anchor's. Weaker anchors stay in the result at depth 0; they are just not expanded. `walkSeeds()` in `packages/store/src/recall.ts`; `traverse()` takes `expandIds`.
- **Why a ratio, not a similarity floor on walked notes.** Bridge notes are often far from the question in embedding space (the terminal notes of the 3-hop chains sit at cosine 0.40 to 0.45), so a query-similarity floor would cut exactly the notes the walk exists to find. The ratio only bites when strong (two-retriever) and weak (one-retriever) anchors are mixed; when no anchor is found by both, ratios sit at 0.95+ and every anchor expands as before. Any value between about 0.55 and 0.9 gives the same results on the M8 bench; 0.7 sits in the middle.
- **Effect.** Qwen3 multi-hop F1 lift over flat RAG -4.74% -> +5.27%, 3-hop +29.6% -> +33.2%, recall unchanged at 100%; stub multi-hop +5.54% -> +12.2%. Token bench (stub): reduction 92.4% -> 93.0%, Tier 1 accuracy 1.0, evidence 23/23, hint rate 0.96 -> 0.92.
- **Behaviour change.** Fewer walks reach depth 3, so the LFC-2 `max_hops` external hint fires less often. `db/tests/lfc3_projection.test.ts` now expects `hydrate_local_notes` for its non-procedural index query (it had relied on `max_hops` firing). Interactive route sessions and `resumeRecall` are unchanged. `RecallParams.seedMinRatio` overrides the ratio per call (0 = off) for benches and tuning.

## D26. Provisional ingest edges at cosine >= 0.48 (added at M8, 2026-12-18)

Justin's decision. Migration 0034 sets `ingest_edge_min_similarity` to 0.48 (only where it still holds the shipped 0.60, so a tuned value stays) and the `packages/store/src/ingest.ts` fallback matches.

- **Why.** On Qwen3-Embedding-0.6B the true links between single-fact notes sit at cosine 0.48 to 0.69 (docs/bench/M8.md 2b), so 0.60 made 1 edge for 26 notes: the walk rarely ran and the D21 ring floor could not be met. 0.48 keeps all five chain links of the recall-live corpus, plus 16 other pairs of 325.
- **Not changed.** Provisional weight stays cosine / 2 (max 0.5), so a new ingest edge still starts below `ring_edge_floor_weight` (0.40) and can only reach it through reinforcement. Measured after the change (M8.md 2c): 20 edges, still 0 ring moves in 8 cycles, recall-live 7/10 against 8/10 at 0.60 on the same code (within noise, no gain yet). Making ingest edges count toward the ring floor is a separate open decision (BACKLOG).

## D27. Per-tenant config overrides, bounded and audited (added at M8, 2026-12-18)

Justin's decision. `system_config` holds one value per install, so before this a tenant owner could change the ring floor only with direct SQL, for every tenant at once, with no bounds and no audit row. Migration 0035 adds per-tenant overrides.

- **Allow-list with bounds.** `tenant_config_keys` names the keys a tenant may override: `ring_edge_floor_weight` [0.05, 0.95], `ring_connective_min_edges` [0, 10], `ring_connective_min_touches` [1, 100], `ring_core_min_citations` [2, 100] and `ring_core_stale_days` [7, 365], whole numbers for all but the weight. A value outside the bounds is refused (`ERR-CONFIG`), so a typo such as 4.0 cannot silently stop promotion. `ring_core_min_citations` stops at 2 because values under 5 let a mis-cited distractor into core on SmolLM3 (M8.md 2b). Adding a key is one row.
- **Reads.** `zg_config_num` takes the session tenant's override, then `system_config`, then the caller's default. Only allow-listed keys can have an override, so every other caller reads what it read before. With no session tenant (cron enqueue) the install value applies.
- **Writes.** Only in a human admin session (`zg_is_admin()`), only for the session tenant, never for the system tenant (its values are the install's). `zg_admin_set_config` and `zg_admin_reset_config` require a reason; a trigger on `tenant_config_overrides` applies the same checks to direct DML and writes a `governance_audit_log` row (`tenant_config:insert|update|delete`, previous and new value, reason) for every change, so it is on the hash chain. A delete needs its reason in `zettel.config_reason`, which the reset function sets.
- **Operator surface.** `pnpm zg config show|set|reset <tenant> ...` (`--reason`, `--actor`, `--yes` for writes). A change takes effect at the tenant's next sleep run.
- **Provenance.** Each run records the ring values it used and which were overrides in `sleep_runs.stats.rings.config` (`values`, `overridden`), so a later audit can tell why a note moved.
- **Not built here.** The adaptive floor (a percentile of the tenant's own edge weights, clamped by owner bounds) came next, in D28. The install-wide `system_config` values are still changed by SQL and are not audited.

## D28. Adaptive ring edge floor (added at M8, 2026-12-18)

Justin's decision. Migration 0036, on by default since 0037. The exterior to connective edge floor (D21) was one absolute number, so on real models the rings froze (new ingest edges start at 0.24 to 0.34 against 0.40, M8.md 2b and 2c), while a lower number for everyone would admit weak edges on a large, dense graph.

- **Signal.** The tenant's own graph, not weekly ingest volume. Volume is a noisy proxy (one bulk import swings it) and says nothing about how well connected the notes are. A bigger graph needs a higher floor, not a looser one, because more edges bring more weak, off-topic ones.
- **Rule.** With `ring_floor_adaptive` = 1 the target is the `ring_floor_percentile` (0.75) of the hebbian weights of the tenant's active linking edges (both ends active; not `contradicts`, `superseded_by` or `duplicate_of`, matching the promotion query), clamped to [`ring_floor_min`, `ring_floor_max`] (0.20, 0.50). The floor moves toward it by at most `ring_floor_max_step` (0.05) per run, starting from the floor the tenant's last non-dry rings run used (`ring_edge_floor_weight` on the first). Under `ring_floor_min_sample` (20) linking edges the fixed floor applies (`too_few_edges`), and inverted install bounds fall back to it too (`bounds_inverted`).
- **Owner control.** All six keys are on the D27 per-tenant allow-list with bounds. A tenant's `ring_floor_min` above its `ring_floor_max` is refused before the audit row is written.
- **Provenance.** `stats.rings.floor` records `mode`, `reason` (`adaptive_off`, `too_few_edges`, `bounds_inverted`, `stepping`, `at_target`), `effective`, `target`, `percentile_value`, `sample` and `previous`; the next run reads `effective` back as its start. `pnpm zg rings floor <tenant>` previews the floor the next run would use.
- **On by default (0037, Justin's decision).** 0036 shipped it off; 0037 sets `ring_floor_adaptive` to 1 where it still holds the shipped 0, so a deployment that set it keeps its value. An owner turns it off for one tenant with `pnpm zg config set <tenant> ring_floor_adaptive 0`. `ring_floor_min_sample` stays 20, overridable per tenant the same way. The fallback to the fixed floor under the sample size is not rate-limited.

## D29. Citation routes into the inner rings (added at M8, 2026-12-19)

Migration 0038, BACKLOG P1 3. Core stayed empty under SmolLM3 in every bench run (M8.md 2b to 2e). Two routes, both off by default, so at the shipped values the rings job is exactly the D28 job.

- **Walk-path citations (signal recorded always, weight off).** Recall puts `path_node_ids` on the final touch payload: the context notes on the walk path from an anchor to each cited note (`walkPathIds`: follow `parent_id` from the cited note, the anchor included, cited and system notes excluded). The touch worker adds one `atomic_notes.path_cited_count` per event and stamps `last_path_cited_at`; like `cited_count`, only the worker writes them. With `ring_core_path_citation_weight` w in (0, 1], the core gate reads `cited_count + w * path_cited_count` against `ring_core_min_citations`, and the cited-in-window check and the stale demotion clock also read `last_path_cited_at`. Edge reinforcement is unchanged: Query C still boosts only the edge that reached a cited note.
- **Cited bypass (off).** With `ring_connective_cited_bypass` n > 0, an exterior note with `cited_count >= n` (direct citations only) and the usual `ring_connective_min_touches` reaches connective without a linking edge at the ring floor. This restores the D21 intent that node utility can carry a standalone fact to core; the D21 edge requirement had made that impossible for a note with no edges.
- **Evidence (M8.md 2e).** On Qwen3 + SmolLM3 the walk-path signal never fired (every citation was a depth-0 anchor; 6 walks, 0 walked notes cited), so the weight changes nothing there. The bypass at 3 or 5 put b1 and g1 (or b1 alone) in core at precision 1.0; the distractor x12 reached connective at 3, never core.
- **Owner control.** Both keys are on the D27 per-tenant allow-list: weight [0, 1], bypass [0, 100] whole numbers. Each run records them in `stats.rings.config`.
- **Open (Justin).** Turning the bypass on by default, and at what value: 5 (equal to `ring_core_min_citations`, so only a note that would already qualify for core skips the edge) or 3 (core one cycle sooner, lets a 3-times mis-cited distractor into connective). Archive rows do not carry the path columns.
