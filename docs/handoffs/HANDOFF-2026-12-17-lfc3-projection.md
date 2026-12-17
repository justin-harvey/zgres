# Handoff: LFC-3 external context-graph projection (2026-12-17)

Branch `lfc-3-projection` (from `main` @ `9b003a7`). Pushed but not merged; it is waiting for Justin's review.

## What landed
- **Migration `0030_lfc3_external_projection.sql`:** a new `external_graph_sources` table (tenant RLS, one row per `(tenant, system, graph_id)`, holding the last graph hash, status, result and an optional `fetch_url`). `atomic_notes.artifact_type` now also allows `'process_card'`. Adds `zg_projection_due_sources(limit)`, which lets the worker find due sources.
- **Core (`packages/core/src/projection.ts`):** `parseProcessGraph` strictly validates an untrusted `zgres.process_graph.v1` export, and `projectProcessGraph` turns it into bounded cards and mapped edges. `packages/core/src/projection-example.ts` is the shared 25-step refund fixture (`buildRefundProcessGraph`, with `mutateStep` and `dropStep` options), kept for tests and the LFC-5 bench.
- **Store (`packages/store/src/projection.ts`):**
  - `syncExternalGraph` does the idempotent, append-only sync. It handles retire and restore, holds cards it must not change, and writes an audit row.
  - `listExternalGraphSources` lists the tenant's sources.
  - `fetchExternalGraph` fetches an export over https, only from allow-listed hosts, with no redirects and a size cap.
  - `runDueProjectionSyncs` is the worker pass.
- **API (`packages/api/src/projection-routes.ts`):** `POST /api/v1/projections/sync` takes `{graph, fetch_url?, sync_interval_min?, force?}` and needs an owner/admin or an admin-scoped key. `GET /api/v1/projections` lists sources for any member.
- **Worker:** the `projection_sync` job is off unless `ZG_PROJECTION_ALLOWED_HOSTS` is set (it is also in the compose `worker` env). It checks every `ZG_PROJECTION_CHECK_SEC` seconds (default 60).

## Decisions
These are in full in ADR-0006 under "LFC-3 implementation decisions" (points 1 to 10). In short:
- Each node becomes exactly one card of at most 600 chars. Card text comes from the node itself, never from its neighbours, so editing one step revises exactly one card. Upstream `detail` is never copied past its first paragraph.
- Process, step and exception cards are tagged `lfc:procedural` and carry a "hydrate before executing" line (ADR-0006 D5).
- Re-sync is append-only:
  - A changed card supersedes the old one, and tags and edges carry forward.
  - A node that disappears upstream has its card quarantined. If the same card comes back, it is restored.
  - Only edges the projection made are ever deleted.
- Upstream text never overrides people:
  - Verified or locked cards are held and flagged with `requires_review`.
  - Cards that a person or the sleep cycle removed are not brought back.
  - Upstream tags become `ext:*` and are attached only at Tier 2.

## Verification
- `tsc -b` is clean. `biome` shows 0 errors in the new and changed files; the 5 errors repo-wide were already there (mockups, `demo-replay.json`).
- Unit tests: 159/159, including the new `packages/core/test/projection.test.ts` (4 tests).
- DB suite: 140/141 on dev `zettel_gres`, now migrated through `0030`. The 1 failure is the known `governance.test.ts` touch-rows pollution.
- The new `db/tests/lfc3_projection.test.ts` (3 tests) meets the exit criteria:
  - The fixture projects to 31 cards and 54 edges, all Tier 2 `process_card`s, embedded, and within the size cap.
  - An unchanged re-sync is a no-op (`skipped`, with no rows and no audit), and a forced re-diff also changes nothing.
  - Mutating step 9 produces exactly 1 `superseded_by` revision and 0 duplicate active nodes. Its edges carry forward (0 added, 0 removed).
- The same test file also covers:
  - Dropping step 20 retires 1 card, removes 3 edges and adds 1. Bringing it back restores it.
  - A human-verified step is held, and the sync is flagged `requires_review`.
  - A Tier 1 `ext:approval` tag is never attached.
  - Invalid input writes nothing.
  - RLS keeps tenants apart.
  - REST returns 403, 400 and 200, and the list works.
  - An index recall over the projected cards returns the upstream `external_ref_id` and `source_uri`, with `hydrate_external_source`.
  - The worker: an empty allow-list is off; an allowed host syncs one revision; a source that is not due is not fetched; an export for the wrong graph is refused; a host off the list is refused without a request.
- Size: the fixture's cards come to about 11% of the raw export (16,102 to 1,789 estimated tokens).

## Follow-ups
See BACKLOG LFC-3 follow-ups (a) to (e). The main one for LFC-4 is to let complete, non-procedural cards (policy, decision) answer at index.
