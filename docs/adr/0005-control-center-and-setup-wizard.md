# ADR-0005: Control Center, SME setup wizard and agent-assisted population

- Status: Proposed (2026-12-16). Direction set by Justin; open questions at the end.
- Date: 2026-12-16
- Related: ADR-0003 (Multi-Channel SME, SME-1 to SME-6), ADR-0004 (per-tenant escalation model, ESC-1 to ESC-5), ADR-0001 D20 (ground-truth floor), doc 06 sections 6 and 11

## Context

Doc 06 section 11 lists a Control Center UI (Memory Radar, Escalation Triage Inbox, Morning Diff, Multi-Channel Simulator, KPI dashboard) and marks it deferred until the webhook pipeline is live. Justin's direction (2026-12-16) moves it forward and widens it: the UI is how people set up and populate a subject matter expert, not only how they watch one. Doc 06 was written to "go crazy with the UI": this ADR reads that as scope (the Control Center is a first-class product surface, not an admin afterthought), while the look stays utilitarian.

A new SME today is empty and, under the ground-truth floor, fully paused until about 15% of its notes are human-verified (BACKLOG, "New tenants start paused"). A setup wizard where the founder reviews and approves what an agent extracted fixes both problems at once: the SME gets knowledge on day one, and every approval is a human verification that counts toward the floor.

## Decisions

### D1. Who configures: each SME's own admins
Each SME (tenant) has human members with roles `owner`, `admin` and `member`. The owner and admins run the wizard, connect platforms, pick models and approve knowledge. The platform operator keeps the existing CLI and `zg_admin` path for support and Tier 0 changes. This needs human sign-in (D6).

### D2. Secrets are entered in the UI and stored encrypted
User-friendly beats env vars: people paste an API key, or click "Connect Slack" and complete OAuth, in the browser. Secrets go to a `tenant_secrets` table, write-only from the UI (it can show "connected", the last four characters and the date, never the value):
- Hosted on Supabase: Supabase Vault.
- Self-hosted: envelope encryption (AES-256-GCM, a per-row data key wrapped by a master key in `ZG_SECRETS_KEY`).
Only the API and worker processes decrypt, and only at call time. Every create, rotate and delete is audited on the hash chain. This replaces ADR-0004 D2's `credential_ref` (env names stay as an operator fallback).

### D3. The escalation settings live in the Control Center
ADR-0004 ESC-4 (admin API) and ESC-5 (configuration page) become part of this track: the escalation model is one step of the setup wizard and one card under Settings. All three triggers (contradictions, 3 hops, ambiguity) are on by default, bounded by the caps.

### D4. Three ways to populate an SME, one review queue
1. **Documents.** Upload PDF, DOCX, Markdown, TXT, HTML (later Google Drive and Notion). Files are chunked by heading, an extraction agent proposes atomic notes (summary, content, tags, suggested edges), and each note keeps its provenance (file, section, `content_hash`, `external_ref_id` per ADR-0003 D1) so a re-upload updates in place instead of duplicating.
2. **Interview.** An onboarding agent chats with the founder. It looks at what the SME knows (tag clusters, thin areas, the floor status) and asks targeted questions ("What's your refund window?"), then proposes notes from the answers. This is where founder-locked rules come from.
3. **Platforms.** Connect Slack, Discord or ClickUp with one click (OAuth or bot install), pick channels, lists or docs and a date range, and backfill history through the Flow A noise gate and the same extraction agent. The same connection then turns on live capture (SME-3, SME-5), so the setup path and the live path share one adapter.

Everything lands in one **review queue**: approve, edit, merge or reject, one by one or in bulk, with the source shown beside each proposal. Approved notes are written as `human_verified` (verified by the approving member), which also lifts the tenant out of the floor pause. Nothing extracted becomes Tier 0 or Tier 1 without an explicit "lock as rule" by an owner or admin.

### D5. Documents and platform content are untrusted input
Extraction runs on text that may contain prompt injection. The extraction agent only proposes; its output is schema-validated (the same strict-JSON pattern as teacher verdicts), it cannot call tools or write to memory, and only the review queue writes. Platform backfill defaults to public channels, excludes DMs, and shows a notice the admin confirms that members' messages will be read.

### D6. Human sign-in
Supabase Auth (email magic link plus Google and Microsoft sign-in), with the JWT mapped to tenant and role through `tenant_members`. This closes the open BACKLOG item "Supabase Auth JWT to tenant mapping". API keys stay for machines (MCP, integrations).

### D7. Frontend
A React + TypeScript + Vite app at `apps/control-center` in the pnpm workspace, built against the REST API only (headless, as doc 06 requires), served by `zettel-api` under `/app` for self-hosting or deployed separately. The design is utilitarian (see Answers): dense tables, plain status text, keyboard-friendly forms. The **Memory Radar** is a functional concentric-ring chart of core, connective and exterior notes, filterable by tag cluster, with ring migrations, contradictions and quarantine counts from the sleep-cycle events M7 already emits.

## Milestones (CC-1 to CC-6)

### CC-1. Sign-in, members and app shell
- `tenant_members` (roles), Supabase Auth JWT verification in the API, role checks on new `/api/v1/*` routes.
- App shell: sign in, create or switch SME, navigation, empty states, design system.
- **Exit:** two users in two SMEs cannot see each other's data in the UI or API (RLS plus role tests).

### CC-2. Setup wizard and settings (includes ADR-0004 ESC-2 to ESC-5)
- Steps: name the SME and its domain, owner profile, models (embeddings and chat defaults; teacher with consent; escalation model with connection test, consent, shadow, go live), invite teammates.
- `tenant_secrets` (D2) and the settings pages that edit them.
- **Exit:** a new user goes from sign-up to a configured SME with a tested escalation model, entirely in the browser.

### CC-3. Document import, extraction agent and review queue
- Upload, parse, chunk, extract, dedupe against existing notes, provenance, re-upload updates in place.
- Review queue with bulk actions; approvals write `human_verified` notes; floor status shown live.
- **Exit:** importing a seeded handbook produces reviewable proposals; approving them lifts the tenant above the 15% floor and the next sleep run is no longer paused.

### CC-4. Interview mode
- Onboarding agent chat that finds gaps (thin clusters, unverified areas, open contradictions) and asks questions; answers become proposals in the same queue; "lock as rule" for owners.
- **Contradictory answers** (decided 2026-12-17): the interview surfaces both versions and never picks one, in line with the engine, which flags `contradicts` edges and leaves both notes active until a human decides (ADR-0003 D8, ADR-0001 D20).
  - **Caught in the interview first.** When the owner contradicts an earlier answer in the same session, or a note the SME already holds, the agent says so at once ("Earlier you said 14 days; which is current?") instead of filing two proposals.
  - **One conflict card in the queue**, for anything still unresolved: both versions side by side, each with its source (interview turn, document, platform thread), date and author.
  - **Four actions:** keep A, keep B, write a reconciled version, or "both true, in different cases", which splits them into two scoped notes (for example EMEA 45 days, US 30 days).
  - **The losing version is superseded, never deleted.** The `contradicts` edge, the choice and who made it stay in the audit trail.
  - **Resolving is not locking.** A resolved card writes a `human_verified` note (counts toward the floor); "lock as rule" stays a separate, explicit owner or admin step. Superseding an existing locked rule still needs that same approval (ADR-0003 D7).
- **Exit:** an interview on a seeded gap produces an approved, locked rule visible in the Memory Radar core; a seeded contradiction appears as one side-by-side card and resolving it supersedes the other version with an audit entry.
- **Conflict card built (2026-12-17, branch `cc-4-conflict-cards`, migration `0029_cc4_conflict_cards.sql`).** Decisions taken while building:
  - **One card per note pair.** An A->B and a B->A `contradicts` edge between the same two active notes show as one card. A is always the older note and B the newer, whatever direction the edge points, so "keep B" reads as "keep the newer one".
  - **Keep A / keep B** supersede the other note (`superseded_by` edge to the kept one) and mark the kept note `human_verified`, so it counts toward the floor. A Tier 0 note is never marked or superseded from a card.
  - **Reconcile** writes one new `human_verified` note that supersedes both. **Both true, in different cases** writes two new scoped notes, each superseding its own original, with no `contradicts` edge between them. New notes take the better of the two rings, keep the originals' Tier 2 tags and graph edges, and drop the edge between the pair.
  - **Resolving is not locking.** New notes never inherit `sme:founder_rule`, `axiom:*` or `anchor:*`. Superseding a locked (Tier 1) rule needs `confirm_rule`, which the API accepts only from an owner, an admin or an admin-scoped key (the UI asks first); without it the call returns 409 `rule_confirmation_required`.
  - **History stays.** The `contradicts` edge is kept; the card goes away because one side is no longer active. One `conflict:<action>` audit row records both prior states, the choice, the reason and who made it.
  - **Not built yet:** the in-session catch ("Earlier you said 14 days; which is current?") inside the interview agent. Conflicts reach the card only once both versions are active notes.

### CC-5. Platform connections and backfill (shares adapters with SME-3 and SME-5)
- Slack, Discord and ClickUp: install or OAuth, channel or list picker, date range, backfill with progress, privacy notice, disconnect (revokes tokens, keeps or removes imported notes as the admin chooses).
- **Exit:** connecting a test workspace backfills a chosen channel into the review queue, and new messages arrive live afterwards.
- **Built (2026-12-17, branch `cc-5-platform-backfill`, migration `0028_cc5_platform_connections.sql`).** Decisions taken while building:
  - **Install = paste the bot credentials, verified live.** The admin pastes the bot token plus the signing secret (Slack), the bot token plus the public key and guild id (Discord), or the API token plus the webhook secret and workspace id (ClickUp). The server proves them with a live call (`auth.test`, `/users/@me` + guild, `/team`) before storing anything. Hosted OAuth needs app credentials we register per platform, so it is a follow-up; the stored shape (one connection row, secrets in `tenant_secrets`) does not change when it lands.
  - **Credentials live only in `tenant_secrets`** as `platform.<connection id>.<kind>` (envelope-encrypted, audited, D2). The connection row holds no secret.
  - **One webhook URL per connection:** `/api/v1/webhooks/{platform}/c/{connection id}`. A SECURITY DEFINER lookup (`zg_platform_connection_route`) returns only routing fields; the signature is then checked with that tenant's own secret, the payload's workspace must match the connection, and the event's tenant is forced to the connection's. Nothing in an unverified body chooses the tenant. The env-configured SME-3 routes are unchanged.
  - **Never DMs.** DMs and group DMs are never listed or fetched; public channels are the default; private channels only with an explicit opt-in, and a backfill may only name channels the live channel list returns.
  - **Same gate as live.** Backfill runs every message through the Flow A noise gate with the DB identity role (unmapped users are team members, so by default only founder/admin messages pass). The admin may opt in to "include all members": member messages then pass too, but still only reach the review queue. Guests never pass. The extraction agent sees role labels only, never names or platform ids.
  - **Chunks:** one per thread (Slack thread, ClickUp task or doc page), otherwise one per channel per UTC day, with stable `external_ref_id`s, so re-running a range updates proposals in place (unchanged content is skipped).
  - **Backfill runs in the API process** as a background job on `import_jobs` (source_kind `platform`) with progress the Control Center polls; it does not need the worker. Caps: 25 channels, 366 days, 2000 messages per channel per run.
  - **Disconnect** revokes at the platform where it can (Slack `auth.revoke`, Discord bot leaves the guild; ClickUp personal tokens cannot be revoked by API), deletes the stored secrets, and rejects the connection's pending proposals. "Remove notes" quarantines the Tier 2 notes its backfills published (normal grace period, then the sleep cycle prunes them); locked Tier 0/1 rules are always kept and reported. Live-captured perimeter notes are not removed (they are not tied to a connection). Connect, live-capture changes and disconnect are each one hash-chained audit row.

### CC-6. Control Center dashboards (the doc 06 views)
- Memory Radar, Escalation Triage Inbox (needs SME-2), Morning Diff (sleep runs, ring migrations, tag hygiene, floor, verdicts), KPI deflection dashboard, Multi-Channel Simulator, audit history.
- **Exit:** all views run against the REST API with no backend schema changes (doc 06 SME-6 exit).
- **Done (2026-12-17, branch `cc-6-dashboards`):**
  - **Memory Radar, Escalation Triage Inbox, Multi-Channel Simulator** were already built in SME-6 / UX work (Memory view with ring and tag filters, Review queue, Channels).
  - **Morning Diff** = new read-only `GET /api/v1/dashboards/morning-diff?since_hours=1..720` (default 24) over tables the API role already reads under RLS: sleep runs in the window (newest first, 50 max), totals summed from `sleep_runs.stats` (ring moves, promotions held by the floor, tags merged, hub tags, quarantined, pruned, links faded/cut, verdicts applied) counting **completed, non-dry runs only** (dry runs show "Would have: ..."), current ring counts, notes that changed ring in the window (`ring_changed_at > created_at`, so notes born in the window are not "moves"), tags aliased and hub-flagged, teacher verdicts and counts by status, warn/error `system_event_log` alerts, escalations opened, and the live ground-truth floor. Control Center view `#morning` with 24 h / 3 d / 7 d / 30 d windows.
  - **KPI:** `GET /api/v1/metrics/deflection` gained additive `by_platform` and `daily` (UTC) breakdowns over the same window; the Answer rate view shows both with per-row rate bars. Older servers without them show a plain note.
  - **Audit history:** view `#audit` over the existing `GET /v1/governance/audit` (all / waiting / resolved, text filter, "Load older" via `next_before`). The Control Center proxy now forwards `/v1/governance/audit`. The Netlify demo function does not route it, so the read-only demo says "not available on this server" (kept off the public demo on purpose).
  - No migration. Exit test `db/tests/cc6_dashboards.test.ts`.

## Sequencing
M7 finishes first (route sessions, then ESC-1). CC-1 and CC-2 need no SME channel work and can start right after. CC-3 and CC-4 need only CC-1 and CC-2. CC-5 needs the SME-1 gateway. The Escalation Inbox in CC-6 needs SME-2. SME-6 in BACKLOG is replaced by CC-6.

## Answers (Justin, 2026-12-16)
1. **Hosting:** hosted by us, with each SME pasting its own Claude key in the wizard, so our cost is the server and database; the same image stays self-hostable (accepted 2026-12-16 after the cost estimate in BACKLOG).
2. **Extraction and interview agent:** Claude (the tenant's consent recorded, like the teacher).
3. **Visual direction:** utilitarian, and a cheap mockup first. The Control Center is dense, plain and fast: tables, status text, keyboard-friendly forms, system font, one accent colour, no decorative animation. "Go crazy" applies to scope and capability, not ornament. The Memory Radar stays, as a functional ring chart with counts and filters, not a showpiece.

## Mockup
Clickable utilitarian mockup (private claude.ai design canvas, 2026-12-16): https://claude.ai/artifact/2z5BXV1ATBZxj5Dr3n5eVJ. Two screens: the five-step setup wizard (name, models incl. escalation with connection test, populate via documents / interview / platforms, review queue with the floor meter, go live) and the Control Center overview (rings, needs attention, last night's clean-up, sources, escalation model). Sample data only. Source copy in `docs/mockups/control-center/` (design-canvas `.dc.html` files; they render on the canvas, not standalone).
