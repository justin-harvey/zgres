# Handoff: CC-6 Control Center dashboards (2026-12-17)

Branch `cc-6-dashboards` (from `main` @ `21f8611`), merged to `main` 2026-12-17.

## What landed
- **Morning Diff:** `GET /api/v1/dashboards/morning-diff?since_hours=24` (1 to 720). Store function `getMorningDiff` in `packages/store/src/dashboards.ts`, route in `packages/api/src/dashboard-routes.ts`, view `#morning` in `packages/control-center/public`. It shows sleep runs, ring moves, floor holds, tag hygiene, quarantine and prune counts, link decay, teacher verdicts, alerts, new escalations and the live ground-truth floor.
- **KPI breakdowns:** `/api/v1/metrics/deflection` now also returns `by_platform` and `daily` (UTC). Both fields are additive. The change is in `packages/sme/src/compaction.ts`, and the `#kpis` view renders them.
- **Audit history:** view `#audit` over the existing `/v1/governance/audit`, with a status filter, a text filter and paging. The Control Center proxy (`packages/control-center/src/server.ts`) now forwards `/v1/governance/audit`.
- **Client:** `SmeApiClient.getMorningDiff()` and `SmeApiClient.listAudit()`, with types in `packages/control-center/src/types.ts`.
- No migration and no schema change. Every query runs as `zg_api` under the existing tenant RLS.

## Decisions
- Totals count only completed runs that were not dry runs. Dry runs still appear in the run list, and their changes are labelled "Would have: ...". Failed runs show their error.
- A "ring move" means `ring_changed_at > created_at + 1s`. Notes created inside the window are not counted as moves. The stats do not record which ring a note came from, so per-direction counts come from run totals only.
- The audit log is not routed on the Netlify demo, so the public demo does not expose audit reasons.

## Verification
- `tsc -b` clean; biome clean on the changed files.
- Unit tests 155/155.
- DB suite 137/138 on dev `zettel_gres`. The 1 failure is the known `governance.test.ts` touch-rows pollution.
- New `db/tests/cc6_dashboards.test.ts` covers: empty tenant; seeded runs (dry, failed and outside-window runs excluded); ring moves; tag aliases and hubs; verdict counts; alert filtering; 400 on a bad window; 403 on `tenant_mismatch`; cross-tenant isolation; KPI split adding up to the headline; audit ordering, paging, the open filter and tenant scope.
- Headless Chromium at 1440 and 390 against a seeded tenant inside a rolled-back transaction: all three views render, verdict HTML is escaped, and the filters work.

## Follow-ups
See BACKLOG CC-6 follow-ups (a) to (d).
