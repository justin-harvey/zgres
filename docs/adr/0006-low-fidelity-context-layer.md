# ADR-0006: Low-Fidelity Context Layer & Progressive Hydration (Token-Reduction Front-End)

- Status: Accepted (2026-12-17). LFC-1, LFC-2 and LFC-3 merged to `main`; LFC-4 built on branch `lfc-4-external-hydration` (see the implementation decisions at the end).
- Date: 2026-12-16
- Related: ADR-0001 D15 (recall & context builder), D21 (ring migration), D24 (interactive route sessions); ADR-0003 D1 (`external_ref_id`, `content_hash`, append-only `superseded_by`); ADR-0004 (two-tier escalation cascade); ADR-0005 D5 (untrusted input validation); BACKLOG `LFC-1` to `LFC-5`

## Context

High-fidelity enterprise context graphs (such as operational process-map platforms or large Notion/Confluence SOP wikis) capture rich step-by-step workflows, rework loops, exceptions, and cross-system provenance. Serving those high-fidelity artifacts directly into frontier LLMs over MCP on every turn consumes thousands to tens of thousands of input tokens per query, increases latency, and degrades attention over intermediate steps.

Zettel-Gres (`zgres`) optimizes the opposite end of the problem: bounded, low-token runtime recall via atomic notes (`summary` + `content`), concentric rings (`core` capped at 20% / `connective` / `exterior`), the 33% likeness gate, Hebbian edge weights, offline sleep-cycle compaction, deterministic zero-token disambiguation (`qualifying_question`), and a hard `token_budget` (default 1,200 tokens).

Positioning `zgres` as a **low-fidelity context index, rule layer, and progressive-hydration router** in front of high-fidelity context graphs lets agents resolve routine lookups inside a tiny token budget (or locally at 0 frontier tokens) and fetch full note text or upstream process maps only when procedural execution or unresolved contradictions actually require them.

## Decisions

### D1. Three recall fidelity modes + on-demand hydration
Extend `POST /v1/memories/recall` and `tool_memory_recall` with an optional `fidelity` parameter (`"index" | "summary" | "full"`, default `"full"` for backward compatibility):
- **`index`**: runs hybrid search (Query A) and multi-hop traversal (Query B) but skips chat synthesis. Returns ranked node stubs (`note_id`, `summary` with deterministic fallback to first-sentence/80-char label when null, `ring`, `effective_tier`, `external_ref_id`, `source_uri`, traversed edges, and `hydration_hint`).
- **`summary`**: packs `summary` strings (rather than full `content`) into `token_budget` for ultra-compact synthesis.
- **`full`**: preserves existing M3–M7 behavior.

Add `POST /v1/memories/hydrate` and `tool_memory_hydrate` accepting `note_ids[]` and `token_budget` to fetch full `content` only for caller-selected nodes, inside the same caller-scoped RLS transaction and Tier 0 secret/PII masking barrier. Every recall and hydrate response reports `estimated_tokens` and `tokens_saved_vs_full`.

### D2. Zero-token disambiguation before hydration
Allow `fidelity: "index"` to combine with M7's `interactive: true` route sessions (`route_sessions` + deterministic `qualifying_question`, ADR-0001 D24). When a query hits an ambiguous hub, the caller receives a concise qualifying question and `route_session_id` at **0 chat-LLM tokens** before hydrating any full notes or querying an upstream MCP server.

Every index/recall response includes a deterministic `hydration_hint`:
- `sufficient_at_index`: high-confidence `core` hit with no contradictions or ambiguity.
- `hydrate_local_notes`: answer requires full `atomic_notes.content` stored in zgres.
- `hydrate_external_source`: matched node carries `external_ref_id` / `source_uri` pointing to a high-fidelity upstream process map, or traversal triggered `contradictions`, `max_hops == 3`, or `procedural_detail_required`.

### D3. External context-graph projection via ADR-0003 D1 provenance
Do not duplicate high-fidelity process maps or raw transcripts into `atomic_notes`. Instead, project upstream graphs (e.g., external process maps over MCP/JSON export, or structured SOP repositories) into compact low-fidelity atomic cards:
- One summary/rule card per process, policy threshold, or decision boundary.
- Upstream relationships preserved as typed `memory_edges` (`depends_on`, `extends`, `contradicts`).
- Exact upstream node reference stored in `external_ref_id` and `source_uri`, with `content_hash` for diffing.
- Re-syncs follow ADR-0003 D1: unchanged `content_hash` rows are skipped; changed nodes insert a new active `atomic_notes` row, mark the prior row `superseded`, link via `superseded_by`, and carry forward active edges in one transaction.
- All projected payloads are treated as untrusted input (ADR-0005 D5): strict JSON schema validation only, never allowing upstream text to self-promote to Tier 0/1 or bypass the 15% human ground-truth floor.

### D4. Pointer handoff by default, optional governed MCP federation
When `hydration_hint` is `hydrate_external_source`, zgres supports two modes:
1. **Pointer handoff (default, zero coupling):** returns targeted `external_ref_ids` and `source_uris` so the host agent (Claude, ChatGPT, Claude Code, Codex) fetches only those 1–2 specific upstream nodes from its own configured MCP server.
2. **Optional MCP federation proxy:** zgres calls a configured upstream MCP tool on the caller's behalf, passes the hydrated payload through the Tier 0 `OutputGate` (secret/PII masking), and writes a `lfc:external_hydration` entry to the hash-chained `governance_audit_log`. Upstream endpoints obey the same host allow-list and egress-consent rules as ADR-0004 D4–D5.

### D5. Do not over-compress procedural execution
Low-fidelity atomic notes are suited for routing, policy checks, disambiguation, and Q&A, not as a lossy substitute for exact multi-step procedural execution. Any projected card representing a multi-step procedure must carry `external_ref_id` and a procedural tag/flag so `hydration_hint` routes execution queries to the high-fidelity source.

## Milestones (LFC-1 to LFC-5)

### LFC-1. Summary-first recall and on-demand hydration
- `fidelity` (`index` | `summary` | `full`) on `POST /v1/memories/recall` and `tool_memory_recall`.
- `POST /v1/memories/hydrate` and `tool_memory_hydrate` with RLS, `token_budget`, and Tier 0 masking.
- `estimated_tokens` and `tokens_saved_vs_full` reporting.
- **Exit:** unit, DB, and MCP tests confirm `fidelity: "index"` makes 0 chat-model calls, enforces RLS and Tier 0 masking on hydrate, and respects `token_budget`.

### LFC-2. Zero-token disambiguation and hydration hints
- Combine `fidelity: "index"` with M7 `interactive: true` route sessions (`qualifying_question`, `route_session_id`, `selected_branch_id`).
- Deterministic `hydration_hint` (`sufficient_at_index` | `hydrate_local_notes` | `hydrate_external_source`).
- **Exit:** MCP test runs a 2-step disambiguation (`index` -> `awaiting_clarification` -> resume) using 0 chat tokens and asserts expected `hydration_hint` values across `core`, `contradicts`, and external-pointer fixtures.

### LFC-3. External context-graph projection and sync adapter
- Projection adapter and worker sync job converting external high-fidelity process graphs (JSON/MCP export) into compact `atomic_notes` + typed `memory_edges` with `external_ref_id`, `source_uri`, and `content_hash`.
- Append-only `superseded_by` diff updates carrying forward active edges; strict schema validation on untrusted input.
- **Exit:** fixture test projecting a 25-step process graph with exceptions produces bounded summary cards + intact edges; unchanged re-sync is a no-op; mutating one step creates a single `superseded_by` revision with zero duplicate active nodes.

### LFC-4. Targeted external hydration bridge and governance audit
- `procedural_detail_required` trigger/flag integrated alongside M7 escalation triggers (`contradictions`, `max_hops == 3`, `ambiguity`).
- Default pointer handoff (`external_ref_ids`, `source_uris`, `conflict_note_ids`) plus optional MCP federation proxy with Tier 0 `OutputGate` masking, host allow-list, egress consent, and `lfc:external_hydration` audit rows.
- **Exit:** end-to-end test against a mock upstream high-fidelity MCP server verifies routine queries make 0 upstream calls, procedural/contradiction queries fetch only 1–2 targeted upstream nodes, and Tier 0 masking + audit chain entries are enforced.

### LFC-5. Token-consumption benchmarks and compression telemetry
- `bench/token-savings.ts` comparing baseline raw high-fidelity graph prompting against tiered `zgres` LFC (`index` -> optional disambiguation -> targeted `hydrate`/external fetch) on a mixed workload.
- Report `p50`/`p95` input tokens per query, Tier 1 rule accuracy (F1), hydration rate, and `core`-ring compression ratio across sleep cycles; expose summary on `GET /v1/metrics/context-efficiency`.
- **Exit:** `bench/token-savings.ts` runs reproducibly in CI (stub mode) and locally, with evidence in `docs/bench/LFC.md` targeting >= 60% input token reduction on mixed workloads and < 1% Tier 1 rule accuracy regression.

## Sequencing
- **LFC-1 and LFC-2** depend only on M7 and immediately reduce token consumption for any MCP client using `zgres`.
- **LFC-3** depends on merging `m7-v2-topology` with `main` (ADR-0003 `external_ref_id` / `content_hash` columns).
- **LFC-4 and LFC-5** follow `LFC-3`, with `LFC-5` feeding directly into M8 evaluation and Control Center dashboards.

## Resolved decisions (2026-12-17, Justin)
1. **`atomic_notes.summary` population:** Remains caller-supplied (optional `summary` on ingest/projection, `NULL` when omitted so ingest adds zero latency) with deterministic fallback to first sentence / 80-char label in `fidelity: "index"` and `fidelity: "summary"`.
2. **`LFC-4` external hydration scope:** Build both pointer handoff (default) and the optional governed MCP federation proxy (Tier 0 `OutputGate` masking, host allow-list, egress consent, and `lfc:external_hydration` audit rows) in `LFC-4`.

## LFC-3 implementation decisions (2026-12-17, merged to `main`)

Built: migration `0030_lfc3_external_projection.sql`, `packages/core/src/projection.ts` (pure validator + projector), `packages/store/src/projection.ts` (sync engine + scheduled fetch), `packages/api/src/projection-routes.ts`, worker job, exit test `db/tests/lfc3_projection.test.ts`.

1. **Input contract `zgres.process_graph.v1`.** `{schema, source: {system, graph_id, title?, uri?, exported_at?}, nodes: [{id, kind, title, summary?, detail?, order?, owner?, system?, uri?, tags?}], edges: [{from, to, type}]}`. Node kinds: `process | step | exception | policy | decision`. Edge types: `next | part_of | exception_of | governed_by | depends_on | extends | refines | supports | contradicts | exemplifies`. Validation is hand-written in core (zero deps) and strict (ADR-0005 D5): unknown keys rejected (so a `tier` or `human_verified` field cannot even be expressed), ids `[A-Za-z0-9._:/@-]{1,128}`, control characters rejected, URIs `https:` or `mcp:` only and never with credentials, duplicate ids, dangling edges and self loops rejected, size caps (2,000 nodes, 10,000 edges, detail 20,000 chars). Any issue means nothing is written; REST returns 400 `invalid_graph` with every issue.
2. **One bounded card per node, text from the node only.** Card `content` = kind heading with the graph title, first paragraph of `summary` (else `detail`), owner/system, and for procedural or lossy cards a "hydrate before executing" pointer line; hard cap 600 chars (~150 tokens), `summary` = title capped at 120. Neighbour titles are deliberately left out so editing one step revises exactly one card. Upstream `detail` is never copied beyond its first paragraph. Fixture: 31 cards average ~58 tokens, 11% of the raw export (16,102 -> 1,789 estimated tokens).
3. **Identity and pointers.** `external_ref_id = lfc:<system>/<urlencoded graph_id>#<urlencoded node_id>` (unambiguous prefix per graph). `source_uri` = node `uri`, else `source.uri#node`, else `mcp://<system>/<graph>/<node>`. `artifact_type = 'process_card'`, `created_by_role = 'external'`, metadata `lfc: {source_id, system, graph_id, node_id, kind, procedural, lossy, order}`.
4. **D5 procedural flag.** `process`, `step`, `exception` cards carry tag `lfc:procedural` and `metadata.lfc.procedural = true`. Every projected card carries `external_ref_id`, so the existing LFC-2 hint already routes them to `hydrate_external_source`. Refining that (a complete, non-lossy policy card should be answerable at index) is left to LFC-4 alongside `procedural_detail_required`.
5. **Edge mapping.** `a next b` -> `b depends_on a`; `part_of` and `exception_of` -> `refines`; `governed_by` -> `depends_on`; the rest pass through. Projection edges are written with `created_by = 'lfc:projection'`, weight 0.5. Only edges with that creator are ever deleted on re-sync; human and sleep-cycle edges are untouched.
6. **Idempotent, append-only re-sync (ADR-0003 D1).** Whole-graph hash (ignores `exported_at`) unchanged -> skip (`skipped: true`, no audit row). Otherwise per card: same `content_hash` -> untouched; changed -> prior row `superseded`, new active row with the same `external_ref_id`, `superseded_by` edge, tags (minus `lfc:*`/`ext:*`, which are re-derived) and active in/out edges carried forward in the same transaction. `force: true` re-diffs every card.
7. **Removed upstream = quarantined, not deleted.** A card whose node disappears is quarantined (normal grace period, `metadata.lfc.retired_at`) and its projection edges go with it. If the same card reappears before pruning it is released back to active with its edges re-added, never duplicated.
8. **Untrusted text never wins over people.** Only Tier 2, not `human_verified` cards are superseded or retired. A verified or locked card is `held`: left as is, reported in `changes`, and the audit row gets `requires_review = true`. A card a person or the sleep cycle removed (superseded via a conflict card, pruned) is also held, not resurrected, until upstream changes its text. Upstream tags become `ext:<tag>` and are attached only if the tenant's tag of that name is Tier 2, so a tenant's locked `ext:*` tag can't be borrowed. Projected cards count toward the 15% ground-truth floor like any other unverified note.
9. **Audit.** Every sync that changes or holds something writes one hash-chained `governance_audit_log` row (`lfc:projection_sync`, target `external_graph_sources`) with the counts and up to 50 changed node ids.
10. **Entry points.** `POST /api/v1/projections/sync` (`{graph, fetch_url?, sync_interval_min?, force?}`; owner/admin JWT or admin-scoped API key; body limit 6 MiB) and `GET /api/v1/projections` (any member). Worker: sources with `fetch_url` are re-fetched when due (`zg_projection_due_sources`), https only, host must be on `ZG_PROJECTION_ALLOWED_HOSTS` (empty disables it), `redirect: "error"`, 15 s timeout, 5 MiB cap, and the export must name the same `system`/`graph_id` as the source or it is refused before any write. Live MCP pulls from an upstream server stay in LFC-4 (federation proxy with egress consent).

## LFC-4 implementation decisions (2026-12-17, branch `lfc-4-external-hydration`)

Built: migration `0031_lfc4_external_hydration.sql`, hint/handoff logic in `packages/core/src/recall.ts`, `packages/store/src/external-hydration.ts`, `packages/api/src/external-hydration.ts`, `POST /v1/memories/hydrate-external`, `tool_memory_hydrate_external`, `PUT /api/v1/projections/:id/federation`, exit test `db/tests/lfc4_external_hydration.test.ts`.

1. **`procedural_detail_required` is a hydration trigger, not an escalation trigger.** It is true when the caller passes `procedural_detail_required: true` on recall, or (when the caller leaves it out) the query reads as "how do I carry this out" (a fixed English pattern: how do I/how to, steps, step by step, procedure, walk me through, checklist, runbook, ...) **and** the context holds at least one procedural projected card. A procedural query over plain local notes stays local, because there is nothing upstream to fetch. It routes to the upstream source, never to the ADR-0004 frontier escalation model: a bigger model cannot invent steps the card left out. `false` from the caller turns inference off.
2. **Hint refinement for projected cards (LFC-3 follow-up a).** A projected card no longer forces `hydrate_external_source` just because it has an `external_ref_id`. A procedural card (process/step/exception) goes upstream only when procedural detail is required; asked *about* ("who owns step 9?") it is answered from the local card. A non-procedural card (policy/decision) goes upstream only when it is lossy (the card left out upstream `detail`); a complete one answers at index or from the local card like any note. Non-projected notes with an external pointer keep the LFC-2 behaviour. Contradictions and `max_hops == 3` still route upstream.
3. **`hydration_reasons`.** Every index event and every `complete` event now carries the ordered reasons behind the hint (`procedural_detail_required`, `contradictions`, `max_hops`, `external_pointer`, or for local hints `ambiguity`, `non_core`, `long_note`) and `procedural_detail_required`. Deterministic, 0 tokens.
4. **Pointer handoff is the default (D4 mode 1).** When the hint is `hydrate_external_source`, recall (all fidelities) returns `external_hydration: {mode: "pointer", reasons, targets, external_ref_ids, source_uris, conflict_note_ids}`. `targets` holds **at most 2** upstream nodes in recall rank order: procedural cards first for a procedural query, then pointer-carrying notes on either side of a contradiction, then any other note that cannot stand in for its source. Each target says whether zgres can fetch it (`federable`: projected card with a known source and node id). `conflict_note_ids` lists every note on a `contradicts` edge in the subgraph (store recall now also returns up to 20 `contradiction_pairs`), local or not. Pointer mode never calls anything.
5. **Federation is configured per projection source (D4 mode 2).** Migration 0031 adds `federation_url`, `federation_tool` (default `get_node`), `federation_secret_name` (a `tenant_secrets` name sent as `Authorization: Bearer`), `federation_timeout_ms`, `federation_enabled`, and `federation_egress_consent` (+ by/at) to `external_graph_sources`. A table trigger requires https unless the endpoint is local (`zg_is_local_endpoint`), refuses credentials in the URL, refuses enabling a hosted endpoint without recorded consent (`ERR-EGRESS-CONSENT`, ADR-0004 D4) and writes an `lfc:federation_config` audit row on every change. Set via `PUT /api/v1/projections/:id/federation` (owner/admin or admin-scoped key; 409 `egress_consent_required`). Upstream tool contract: `get_node({graph_id, node_id})` returning text content.
6. **The proxy fetches 1 to 2 nodes, nothing else.** `POST /v1/memories/hydrate-external` and `tool_memory_hydrate_external` take 1 to 2 `note_ids`; recall with `external_hydration: "federate"` (index fidelity only, 400 otherwise) fetches the handoff's federable targets. Before any network call, each note must be an active projected card of the caller's tenant (RLS), its source must have federation enabled with consent re-checked for hosted endpoints, and the host must be on `ZG_FEDERATION_ALLOWED_HOSTS` (no defaults; empty = off). Refusals come back per node (`missing`, `not_projected`, `no_endpoint`, `federation_disabled`, `egress_consent_required`, `host_not_allowed`, `over_limit`, `read_only`). Calls use the official MCP client (`@modelcontextprotocol/client` 2.5.0, now a runtime dependency of `@zgres/api`) over Streamable HTTP with `redirect: "error"` and the per-source timeout, outside any database transaction.
7. **Upstream text is untrusted and never stored.** It is stripped of control characters, capped at 64 KiB per node, run through the Tier 0 output gate (`maskTier0Text`: secrets/PII redacted, harm blocked) and packed into `token_budget`. Nothing is written to `atomic_notes`; the payload is not fed into synthesis (federate is index-only), so prompt-injection text in an upstream node never reaches the local model.
8. **Audit.** Every source called gets one hash-chained `lfc:external_hydration` row (`target_table = external_graph_sources`, `target_id` = source) with the hydration id, host, tool, trigger (`explicit` or `recall`), reasons, gate outcome, violation counts and per-node status/bytes/tokens, never the fetched text. `requires_review` is set when a Tier 0 rule fired. Refusals make no call and write no row.
9. **The read-only public demo never federates.** The route is refused by the read-only hook (403) and the runner refuses every node with `read_only` (recall `federate` on the demo returns refusals, 0 calls).


## LFC-5 implementation decisions (2026-12-17, branch `lfc-5-token-savings`)

Built: `bench/token-savings.ts` (`pnpm bench:tokens`, CI step), `packages/core/src/token-savings.ts` (percentile/distribution/reduction/`scoreRules`, unit-tested), migration `0032_lfc5_context_efficiency.sql`, `packages/store/src/context-efficiency.ts`, `GET /v1/metrics/context-efficiency`, the Tier 1 rule rail in `packages/store/src/recall.ts`, exit test `db/tests/lfc5_context_efficiency.test.ts`, evidence `docs/bench/LFC.md`.

1. **Baseline and counting.** The gated baseline is raw high-fidelity graph prompting: the whole export (every node with its `detail`) plus every local note on every turn, which is what ADR-0006's context describes. Every method is counted as the JSON the agent reads (system prompt + query + payload, `estimateTokens`), not the server's own `estimated_tokens`, which counts compact stub text and undercounts the wire. A naive top-k RAG over the raw graph (`raw_topk`) and plain `full` recall (`zg_full`) are reported beside it, not gated.
2. **Tier 1 rule rail (index fidelity only).** The first bench run lost 25 points of Tier 1 rule accuracy: rules that apply to a question without being named in it ("calculate the refund for 800 EUR" needs the manager-approval rule) were never reached, because no edge leads to them. Index recall now adds up to `RULE_RAIL_MAX` = 3 of the **caller's own** Tier 0/1 notes (never constitution notes, never another tenant's) that match the query lexically or at similarity >= `RECALL_MIN_SIMILARITY` and that the walk did not reach. They are slotted right after the anchors (depth 0, weight just under the weakest anchor) so a tight budget cannot squeeze them out first, flagged `rule_rail: true` on the index stub and counted in `traversal_trace.rule_rail`. A partial index (`idx_atomic_notes_rule_rail`) keeps the lookup to rule notes. `full`/`summary` context is unchanged on purpose (existing answer behaviour and tests); extending the rail there is a follow-up. Cost: about 13% more LFC tokens and low rule precision (F1 0.25 to 0.30), because shared words like "refund" match several rules.
3. **"Tier 1 rule accuracy" is per query, F1 is reported.** The gate is the share of rule-bearing queries where every applicable rule reached the model (missing a rule is the failure that matters), and it may not drop more than 1 point against the baseline. F1 over (query, rule) pairs is reported for both, and it is low for the baseline too (handing every rule over is imprecise).
4. **Telemetry stores numbers, never text.** `context_efficiency_events` gets one row per recall (all fidelities, including the paused `awaiting_clarification` step), hydrate and external hydrate (only when an upstream call was made): kind, fidelity, finish reason, hint, delivered and full-content tokens, notes, upstream calls. Best effort with async commit, like touch events; a failure never changes the response; the read-only demo writes nothing. RLS per tenant.
5. **`GET /v1/metrics/context-efficiency?days=1..90` (default 7)** is readable by any caller of the tenant (API key or member JWT). It reports p50/p95 in the same nearest-rank form as the bench (`percentile_disc`), and its reduction is against the **local full context** (`token_reduction_vs_full`), because the server cannot know an upstream graph's raw size; the raw-graph comparison is the bench's job. Ring token shares are computed live from the tenant's own active notes (never the constitution), plus the last 20 sleep runs' `stats.rings`.
6. **Ring compression is measured past the floor.** The bench verifies 25% of the tenant's notes (`--verify-share`) before the reinforcement cycles; under the 15% floor promotion pauses and the rings cannot move (ADR-0001 D20), which `--verify-share 0` shows.
7. **CI gate.** CI runs the bench in stub mode after `test:db` and fails below 60% reduction or on more than 1 point of rule-accuracy regression; the JSON report is uploaded as an artifact. Stub embeddings are lexical, so the stub numbers check the harness and the gate; `docs/bench/LFC.md` also carries a Qwen3-Embedding run.
8. **Not changed: the `max_hops` hint rule.** On the 25-step chain the LFC-2 rule `max_hops == 3 -> hydrate_external_source` fires on almost every query (hint rate 0.92 to 0.96) while only procedural queries have anything federable. It costs no tokens (nothing is fetched) but makes the hint noisy; changing an LFC-2 rule is left for a decision (BACKLOG LFC-5 follow-up a).
