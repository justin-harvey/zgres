# UX BACKLOG: public demo and Control Center

Living list of UX/UI work for the public demo (`https://z-gres.netlify.app`, landing at `/`, Control Center at `/app`). Source: a UX/UI review on 2026-12-16 that walked every view at 1440x900 and 390x844 in headless Chromium and ran live recall questions against the demo API. That pass found no console errors and no failed requests, so everything here is about experience, not breakage.

Work items one at a time, top to bottom within a phase. When an item ships, mark it `DONE <date> <commit>` in place (do not delete it), and move any follow-ups it spawns to the end of its phase.

Code lives in `packages/control-center/public/` (`index.html` landing, `landing.css`, `app.html`, `app.js`, `orb.js`, `styles.css`). Read-only demo behaviour lives in `netlify/` and `packages/api/src/server.ts` (`readOnly`).

Sizes: **S** = under an hour, **M** = half a day, **L** = a day or more.

## The core problem

The demo works against the landing page's pitch. The landing page promises a small AI that answers from a company's policies, follows links between notes, cites its sources and passes a rules check. The demo shows placeholder models that echo note titles, a Deep Learning Cookbook corpus, no link walks, a clean-up that changed nothing, and 0% answered from memory. Evidence from the review:

- "What is the refund window for EMEA customers?" (the landing hero card example) answered `# 7.6 Dropout and Multiple Windows [1] # 7.3 Using a Convolutional Network for Sentiment Analysis [2]`.
- "What is our production GPU budget limit?" (the demo's one locked core rule, "Production GPU & Training Budget Policy") answered `# 16.9 Running Deep Learning Models in the Browser [1]`. The same question also sits unanswered in the Review queue.
- Every recall reports `traversed_nodes: 0`, so "it follows the links" never shows.
- Last clean-up: 0 merged, 0 promoted, 0 decayed, 0 contradictions.
- Overview hero stat: 0% answered from memory (5 questions, 0 automatic, 5 escalated).

## Target flow

Landing card ("Refund policy") → **Try it** → Ask, with that question filled in → the answer streams while the orb lights up the walk → "Rules check: passed" → click a citation to open the note in Memory → "What if it doesn't know?" → Review queue, approve in a sandbox → the answer is now locked → **Build your own** → Setup.

Phase 1 makes the content tell the story; Phase 2 builds the guided flow on top of it. Phase 0 quick wins can ship any time.

---

## Phase 0: quick wins (S each)

### UX-01. Remove the personal identity from the public demo
- **Problem:** the Review queue "Answer as" picker shows `founder-justin (founder, slack)` to every visitor.
- **Fix:** rename the demo identity to `demo-founder` (data change on the demo tenant, `/api/v1/identities`), or have the picker show role only when `read_only`.
- **Done when:** no real name appears anywhere in `/app` on the demo.

### UX-02. Remove internal milestone codes from the UI
- **Problem:** visitors see "Not built yet (ESC-1)" (Overview Models table, `modelRows()` in `app.js`), "Sign-in with team accounts comes in CC-1", "come with the settings work in CC-2", "(CC-4)", "(CC-5)" (Setup wizard, `renderWizard()`).
- **Fix:** replace with plain "Coming soon", or hide the rows; keep the milestone codes in docs only.
- **Done when:** `grep -E "CC-[0-9]|ESC-[0-9]" packages/control-center/public/*.{html,js}` returns nothing user-facing.

### UX-03. Fix the "Core 1 0.9%" stat that reads as "10.9%"
- **Problem:** in Overview stats the value and the small percentage run together (`stat()` in `showOverview()`); screen readers and text extraction read "10.9%".
- **Fix:** put the share on its own line or in parentheses ("1 (0.9%)"), and give the small text a visually hidden prefix ("of all notes").
- **Done when:** the stat reads unambiguously both visually and to a screen reader.

### UX-04. Hide or explain zero stats on Overview
- **Problem:** "Exterior 0" and "Answered from memory 0%" make the first screen feel empty.
- **Fix:** omit zero ring stats with a one-line explainer of the three rings, and show "No questions answered yet" instead of "0%" when `automated_resolutions` is 0. (UX-11 fixes the underlying data.)
- **Done when:** the first screen has no bare zeros without context.

### UX-05. Disable write actions in the read-only demo instead of failing on click
- **Problem:** "Approve and lock", "Reject", "Run now" (Clean-up), "Send" (Channels), "Add to memory" and "Add" (reviewer) look active; textareas invite typing, then a toast says the demo is read-only.
- **Fix:** when `isReadOnly()`, render these as disabled with a `title`/visible hint ("Read-only demo. Build your own to try this."), and disable the answer textareas. Keep `writable()` as the backstop. Superseded by UX-14 if the sandbox ships.
- **Done when:** no control on the demo looks clickable and then refuses.

### UX-06. Show the rules check on Ask
- **Problem:** the recall stream sends `event: governance_status` (`post_check: "passed"`, `tier_0_conflicts`, `tier_1_flags`, `violations`), and `ask()` in `app.js` drops it. That is the landing page's third pillar and step 4 of "How it works", already computed and thrown away.
- **Fix:** handle the event in `ask()`; render a badge under the answer: "Rules check: passed" (or "flagged: N" with the violation list). Link it to a short tooltip on what the check does.
- **Done when:** every answer on Ask shows its rules check result.

### UX-07. Plain-language Ask metadata, hops under Advanced
- **Problem:** "3 starting notes, 0 reached by walking links · 2 cited · 0.3 s with stub-extractive-v1" is jargon; the Hops select is a developer control in the main row.
- **Fix:** rewrite as "Found 3 notes, followed links to 0 more, cited 2", put model and timing in a muted detail line, move Hops into a collapsed "Advanced" disclosure.
- **Done when:** a non-technical visitor can read the line without the landing page open.

### UX-08. Fix the "Artifact:doc SOP" wiki title
- **Problem:** the Wiki list shows a page named from a raw tag (`artifact:doc`); clean-up also lists slug `artifact:doc`.
- **Fix:** have the SOP compiler skip machine tags (`artifact:*`, `folder:*`, `platform:*`) as page subjects, or map them to readable titles; regenerate the demo wiki. Server side in the SME-4 wiki compiler.
- **Done when:** every wiki page title is human-readable.

### UX-09. Remove junk items from the demo review queue
- **Problem:** one pending "question" is the chapter title "2.5 Regularization and Dropout".
- **Fix:** reject or delete it on the demo tenant; part of the reseed in UX-11.
- **Done when:** every queued item is a real question.

### UX-10. Suggested questions on Ask
- **Problem:** the Ask page is an empty input; visitors don't know what the memory covers.
- **Fix:** 3 to 4 clickable chips above the input that fill and submit known-good questions (one per story beat: a plain fact, a two-hop question, a locked-rule question, one it can't answer that shows escalation). Chips come from a small static list per demo corpus.
- **Depends on:** UX-11 for questions that actually answer well; can ship first with placeholder questions.
- **Done when:** a visitor can get a good answer with one click.

---

## Phase 1: make the demo content tell the story

### UX-11. New demo corpus: a small invented company (L)
- **Problem:** the demo memory is 109 Deep Learning Cookbook chapters plus one locked rule, unrelated to the landing page's "your company's policies" story.
- **Fix:** write a seed of about 40 to 60 short, single-fact, linked notes for a fictional company (refund policy, EMEA customers, shipping, data handling, escalation contacts), built around the three landing hero cards. Include on purpose:
  - 2 to 3 locked Tier 1 rules (including "Never share data across customers").
  - chains that need 2 to 3 hops (e.g. EMEA customer → regional policy → refund window) so the walk shows up.
  - 2 near-duplicates and 1 contradiction so a clean-up run has merges and a flagged conflict to show.
  - a few answered escalations (approved and locked) plus 2 to 3 pending, sensible ones.
  - enough query history that the answer rate is realistic, not 0%.
- Ship it as a repeatable seed script (e.g. `scripts/seed-demo.ts`) that resets the demo tenant, so the demo can be rebuilt.
- **Watch:** the recall bench found ingest makes almost no edges under Qwen3 at `ingest_edge_min_similarity` 0.6 (BACKLOG "Recall quality"). The seed should insert explicit edges, or that threshold issue must be fixed first, or the walk still shows 0.
- **Done when:** the landing card questions answer correctly with citations and at least one answer reaches notes by walking links.

### UX-12. Real answers on the demo, or honest previews (M to L)
- **Problem:** placeholder models (`stub-hash-v1`, `stub-extractive-v1`) produce title echoes, and stub embeddings match the wrong notes even for exact-topic questions.
- **Options (decision for Justin):**
  - **A.** Host real models for the demo (cost; keep it read-only with a per-IP recall rate limit, as BACKLOG already notes).
  - **B.** Precompute real-model answers (full SSE transcripts incl. traversal and governance events) for the suggested questions from UX-10 and replay them; free-text questions fall back to stub output labelled as a preview.
  - **C.** Keep stub models but show the top cited note's content as the answer, labelled "Preview: placeholder model, showing the best matching note".
- **Done when:** no visitor sees a raw `# Title [1]` string presented as an answer.

### UX-13. Readable tags everywhere (M)
- **Problem:** tags display raw: `artifact:doc`, `folder:deep-learning-cookbook-ch-16-productionizing-m`, `platform:clickup`; pills wrap onto two lines in the Memory table; orb sector labels are cut off ("16-productionizing-m", "3-calculating-text-s").
- **Fix:** a display-name helper in `app.js` and `orb.js`: hide `platform:`/`artifact:` system tags from pills (show them in the inspector only), turn `folder:` and slug tags into title case without prefixes, and truncate long labels with ellipsis and a full-text tooltip. Partly solved by UX-11's cleaner tags; still needed for real tenants.
- **Done when:** no pill or orb label shows a prefix or a cut-off slug.

---

## Phase 2: guided flow

### UX-14. Demo sandbox so visitors can approve, send and run clean-up (L)
- **Problem:** the most persuasive part of the product (an unanswered question → a human answer → a locked rule that is now recalled) can't be tried in the demo.
- **Fix options:** a per-visitor throwaway tenant that resets after N minutes, or a client-side simulation that fakes the write and shows the expected result (locked note appears in Memory, re-asking returns it). Server sandbox is the honest version; client simulation is cheaper.
- **Replaces:** UX-05's disabled states for those controls.
- **Done when:** a visitor can approve a queued question and then see Ask answer it from the new locked note.

### UX-15. Land demo visitors on Ask, not Overview (S to M)
- **Problem:** "Try the live demo" opens Overview: seven numbers, the orb and three tables, with no indication of what to do.
- **Fix:** landing CTAs go to `/app#ask` (or `/app#ask?q=...`); a short dismissible first-run strip on Ask: "Ask a question → see which notes it used → see the rules check". Overview stays the default for connected (non-demo) servers.
- **Done when:** a first-time visitor's first screen has one obvious action.

### UX-16. Landing hero cards link into the demo (S)
- **Problem:** the hero cards (Refund policy, EMEA customers, Never share data) are decorative.
- **Fix:** make each card a link to `/app#ask` with a matching prefilled question. Needs UX-11 so they answer well.
- **Done when:** clicking a hero card asks that question in the demo.

### UX-17. Orb on Ask: animate the recall (L)
- **Problem:** the orb is the signature visual but sits on Overview and Memory, while the story happens on Ask.
- **Fix:** a compact orb beside the answer on Ask. On `traversal_trace`, pulse the starting notes; draw the walk along edges to traversed notes; on `complete`, highlight cited notes and dim the rest. Needs recall to expose anchor and traversed note ids in the trace (check `traversal_trace` payload; today it sends counts only, so this may need a small API change in `packages/api/src/recall-run.ts`).
- **Done when:** asking a two-hop question visibly walks a path on the orb.

### UX-18. "What if it doesn't know?" step after an answer (M)
- **Problem:** there is no path from Ask to the Review queue story.
- **Fix:** when recall returns `no_context` or an escalation, show "Sent to a person for review" with a link to that item in the Review queue; on the demo, also offer a prepared unanswerable suggested question (UX-10).
- **Done when:** Ask → Review queue is one click with context carried over.

### UX-19. "Build your own" as the end of the demo path (M)
- **Problem:** Setup step 1 asks demo visitors for an API URL and token they don't have; the useful content (run your own server) is in a collapsed `<details>`.
- **Fix:** when `read_only`, Setup opens as "Build your own expert": the three Docker steps first, then "Already running? Connect it" with URL and token. Merge the duplicated URL/token form with the Connection page (see UX-21).
- **Done when:** a demo visitor reaching Setup sees what to do next without hitting a credentials wall.

---

## Phase 3: layout, navigation and mobile

### UX-20. Memory table: paging and a shorter page (M)
- **Problem:** Memory renders every row (110 on the demo, up to 500 by limit), making a page about 7,000px tall at desktop width.
- **Fix:** page the table at 25 to 50 rows, or keep it collapsed until a sector or filter is picked; default the limit to 50 rows for the table while the orb still shows all.
- **Done when:** the Memory view fits in about two screens by default.

### UX-21. Group the navigation; merge Setup and Connection (M)
- **Problem:** eight top-level items mix everyday use with developer tools (Channels is an event simulator); Setup step 1 and Connection duplicate the same URL/token form.
- **Fix:** group the side nav: **Use** (Ask, Memory, Wiki), **Govern** (Review queue, Clean-up, Answer rate), **Build** (Setup, Channels, Connection). Make Connection a section of Setup (or vice versa) with one shared form.
- **Done when:** the nav has labelled groups and the connection form exists once.

### UX-22. Mobile navigation (M)
- **Problem:** at 390px the nav wraps into three rows of links above every view, with no menu toggle.
- **Fix:** a compact top bar with the current view name and a menu button (or a horizontal scroller for the Use group); the connection status moves into the menu.
- **Done when:** the nav takes one row on a phone.

### UX-23. Mobile Review queue as cards (M)
- **Problem:** at 390px the review table overflows; the Answer column (textarea and Approve/Reject), the one that matters, is off-screen.
- **Fix:** below about 700px, render each escalation as a card: question, gap (as a short line, see UX-24), source and age, then the answer box and buttons full width. Same treatment for other wide tables (Memory, Clean-up) where needed.
- **Done when:** a reviewer can answer a queued question on a phone without horizontal scrolling.

### UX-24. Show the confidence gap visually (S)
- **Problem:** the Gap column reads "Top policy match ("…") scored 0.36, below the 0.85 confidence threshold." as a long sentence.
- **Fix:** show the closest note as a citation link, plus a small bar with the score against the threshold marker; keep the sentence in a tooltip.
- **Done when:** a reviewer can see at a glance how far off the expert was and which note it nearly used.

---

## Open decisions for Justin
- **UX-12:** A (host real models), B (replay precomputed real answers), or C (stub with honest previews)?
- **UX-14:** server-side throwaway tenant or client-side simulation for the demo sandbox?
- **UX-11:** fictional company theme and name for the new demo corpus (or reuse an existing Civic-Chain-style domain).

## Session log
- 2026-12-16: backlog created from the UX/UI review. Nothing implemented yet.
