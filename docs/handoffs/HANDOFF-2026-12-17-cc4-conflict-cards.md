# Handoff: CC-4 conflict cards (2026-12-17)

Branch `cc-4-conflict-cards` (from `main` @ `6c6866d`), local, not pushed, not merged. Decisions: ADR-0005 CC-4 ("Conflict card built"). Open items: BACKLOG.md, CC-4 entry.

## What it does
When two active notes disagree (a `contradicts` edge from the sleep cycle, compaction, ingest or an approved proposal), the Review queue's **Conflicts** tab shows them as one card: A (older) and B (newer) side by side, each with its text, source, date, author, tags, ring and lock or verification state. An owner or admin picks one of four actions and can add a reason for the audit trail:

| Action | Result |
|---|---|
| Keep A / Keep B | The other note is superseded (`superseded_by` edge); the kept note becomes `human_verified`. |
| Write reconciled version | One new `human_verified` note supersedes both. |
| Both true, in different cases | Two new scoped `human_verified` notes, each superseding its original; no contradiction between them. |

Nothing is deleted, and the `contradicts` edge stays as history. Resolving never locks a rule. Superseding a locked rule asks for confirmation in the UI and needs `confirm_rule` from an owner, an admin or an admin-scoped key at the API.

## Pieces
| Layer | Where |
|---|---|
| Schema | `db/migrations/0029_cc4_conflict_cards.sql` (`zg_conflict_list`, `zg_conflict_note_card`, `zg_conflict_resolve`, internal `zg_conflict_publish`) |
| Store | `packages/store/src/conflicts.ts` (`listConflicts`, `resolveConflict`, embeds new text outside the write transaction) |
| REST | `GET /api/v1/review/conflicts`, `POST /api/v1/review/conflicts/:id/resolve` in `packages/api/src/import-routes.ts` |
| Client | `SmeApiClient.listConflicts` / `resolveConflict`, types in `packages/control-center/src/types.ts` |
| UI | Conflicts tab in `packages/control-center/public/app.html`, `app.js` (`loadConflicts`, `renderConflicts`, `resolveConflictCard`), `styles.css` (`.conf-*`) |
| Test | `db/tests/cc4_conflict_cards.test.ts` (one card for a two-way edge, A/B orientation, member 403, cross-tenant 404, keep, locked-rule 409 then confirm, reconcile, scope both, empty queue, gap scan 0, four audit rows) |

## Errors
`400` missing text for reconcile/scope both · `403` member, or `confirm_rule` without admin rights · `404` not in this tenant · `409 conflict` already resolved · `409 rule_confirmation_required` supersedes a locked rule without `confirm_rule` · `403 governance_denied` would supersede a Tier 0 note.

## Not done
See BACKLOG.md CC-4 follow-ups: the in-session catch in the interview agent, the demo deploy (migration 0029 on the demo Supabase plus Netlify routing), `external_ref_id` carry-over, and a suggested side from the local Qwen judge.
