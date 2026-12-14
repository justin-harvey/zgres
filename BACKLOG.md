# BACKLOG

Living list of open items. Milestone scope lives in BUILD-PLAN.md; this file holds what is still open across milestones.

## Next up
- **M1** in review (PR #2): schema, guardrails, RLS, constitution seed, 18 DB tests.
- **M2** after merge: embeddings and capture-first ingest (BUILD-PLAN.md M2).

## Open decisions
- LICENSE for the public repo (MIT, Apache-2.0, or source-available). Not added yet.
- Default external teacher provider for the sleep cycle (ADR-0001 D10). Needs a key at M5.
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

## Known gaps / notes
- pgvector in the pinned image is 1.0.0, newer than the 0.8.x the specs target. Re-check `hnsw.iterative_scan` behaviour in M3.
- Branch protection on `main` is not configured (repo admin setting).
- The migrator must be a superuser, or have CREATEROLE and be able to receive `zg_admin` (migration 0002 grants it).
