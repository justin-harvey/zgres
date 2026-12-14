# BACKLOG

Living list of open items. Milestone scope lives in BUILD-PLAN.md; this file holds what is still open across milestones.

## Next up
- **M1 follow-up: FIXED on branch `m2-ingest`** (migration 0008, test `db/tests/execute_lockdown.test.ts`). PUBLIC no longer executes any SECURITY DEFINER helper; `zg_audit_override` is zg_admin-only and refuses calls outside a trigger; new functions default to no PUBLIC EXECUTE, so every later migration must grant explicitly. Residual, accepted: `zg_note_true_tier` and `zg_tag_info` stay executable by the app roles (the invoker-run guards need them); they only return a tier and tag tenant for a known uuid.
- **M2:** embeddings and capture-first ingest (BUILD-PLAN.md M2). M1 merged as c9c4f3f.

## Open decisions
- LICENSE for the public repo (MIT, Apache-2.0, or source-available). Not added yet.
- Default external teacher provider for the sleep cycle (ADR-0001 D10). Needs a key at M5. Candidate interim answer: Claude as a scheduled agent submitting verdicts (ADR-0002, Proposed).
- Whether to adopt ADR-0002 (Supabase hosting + agent-run sleep cycle as the interim before a local teacher). Decide before M5.
- Whether GHCR images publish on every `main` push or only on tags (M6).

## Carried forward from M1
- **M2:** the embed worker must fill `embedding` on the 19 constitution notes. Tier 0 allows a NULL embedding to be filled once, but not changed afterwards (ADR D13). Re-embedding after a model change needs an admin session.
- **M2/M3:** the API must set `app.current_tenant_id` (and `app.current_actor_id`) per request from the authenticated caller. Connect as a login role that is a member of `zg_api`; the worker connects as a member of `zg_worker`.
- **M4:** doc 05 regex patterns use the PCRE inline flag `(?i)`, which JavaScript `RegExp` rejects. The evaluator must strip leading `(?i)` into the `i` flag. Check each seeded pattern compiles.
- **M4:** doc 02 Query C silently skips constitution notes for tenant sessions (RLS makes them read-only), so their `touch_count` does not move. That is acceptable; confirm when the reinforcement job is written.
- **M5:** `axiom:human_ground_truth_floor` (15% per cluster) is not enforced in SQL yet. It needs cluster membership, which arrives with the sleep cycle.
- **M5:** the archive move must copy to `atomic_notes_archive` before deleting, and copy edges to `memory_edges_history`. Add yearly partitions beside the default one.
- **M5:** the governance audit API resolves an entry by inserting a row with `resolves_audit_id` (ADR D13), not by updating it.
- **M8:** the audit chain is global and serialised by an advisory lock taken on every audit insert. Measure contention under load, then add the Merkle checkpoint (ADR D12).

## If ADR-0002 is adopted
- Before any Supabase deploy: move the schema out of `public` (exposed by PostgREST), revoke `anon` and `authenticated` (Supabase grants them access to new objects by default), never give an agent the `service_role` key (BYPASSRLS) or a Supabase account token.
- M5: `sleep_verdicts` table, `zg_teacher` role, `zg_sleep_candidates` / `zg_submit_verdicts`, deterministic applier as `zg_worker`, per-run caps, `dry_run`.
- M6: sleep MCP tools, Supabase deploy profile (pooler, pg_cron, Auth JWT claim to `app.current_tenant_id`).

## Nice to have (not critical): KEYflower integrations
Optional, never a required dependency. KEYflower (justin-harvey/KEYflower) is unaudited and not FIPS validated (its Gate 1 is open), so use it only behind a small signing/transport interface that can be swapped out. Not for note encryption at rest (breaks embeddings and search) or for auth/RLS, which stay in Postgres.
- M8, signed audit checkpoints: a periodic job signs each Merkle checkpoint root with a KEYflower ML-DSA-87 identity (detached `*.kfsig`, optionally TPM-bound via `kf bind`) and publishes it outside the database. Verification checks the chain, then the signature against the pinned fingerprint. Closes the gap where a database superuser re-chains the whole log.
- ADR-0002 Option B, home-hosted DB: instead of Supabase, the cloud sleep agent reaches only `tool_sleep_candidates` and `tool_sleep_submit_verdicts` through `kf mcp` over the blind relay, with `tunnel/mcp-policy.mjs` deny-by-default scoped to the agent's fingerprint. Removes the PostgREST exposure risk and keeps memory off third-party databases. The per-tenant opt-in still applies (candidates still reach the model), and the agent's flower keyfile becomes a credential to manage (revocable via `revoked.json`).
- M5, signed verdict batches: the teacher signs each `zg_submit_verdicts` batch, the applier verifies against a pinned fingerprint before applying, so `teacher_model` provenance is attested rather than self-reported. Most useful for the Claude vs local Qwen comparison.

## Nice to have, low priority: Clinical Commons integration path
Feasibility checked 2026-12-14: viable only in a scoped form. Preferred route is a non-medical clone of Clinical Commons (justin-harvey/dr-discourse) with zgres built in, which avoids the PHI blockers entirely. Revisit after M6.
- Shape: approved, visible, public posts flow into a separate zgres project through an authenticated webhook (same pattern as Clinical Commons `embed-topic`); post hidden maps to zgres quarantine, post deleted maps to removal; trust level and verified identity map to note confidence and `human_verified`; community safety rules seed as Tier 0.
- zgres changes it would need: an audited admin "source deleted" removal path (atomic notes are append-only today); per-note access scope mirroring the forum's private spaces (zgres isolates by tenant only); per-member consent and opt-out, authorship kept on each note.
- If it ever targets Clinical Commons itself: PHI categories stay out unless the whole stack is local (local teacher and embeddings) under a BAA, and terms of service must cover the shared memory. Write an ADR first; Clinical Commons already requires a design doc before code for PHI-sensitive features.

## Known gaps / notes
- pgvector in the pinned image is 1.0.0, newer than the 0.8.x the specs target. Re-check `hnsw.iterative_scan` behaviour in M3.
- Branch protection on `main` is not configured (repo admin setting).
- The migrator must be a superuser, or have CREATEROLE and be able to receive `zg_admin` (migration 0002 grants it).
