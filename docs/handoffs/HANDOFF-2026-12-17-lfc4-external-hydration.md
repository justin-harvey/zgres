# Handoff: LFC-4 targeted external hydration bridge (2026-12-17)

Branch `lfc-4-external-hydration` (from `main` @ `2518edd`). Not merged; awaiting Justin's review.

## What landed
- **Core (`packages/core/src/recall.ts`):** `detectProceduralIntent`, `evaluateProceduralDetailRequired`, `explainHydration` (hint + ordered `hydration_reasons`; `evaluateHydrationHint` now wraps it), `buildExternalHandoff` (pointer handoff, at most `MAX_EXTERNAL_TARGETS` = 2). `RecallNote.lfc` carries the projected card's `metadata.lfc` (source id, kind, node id, procedural, lossy).
- **Migration `0031_lfc4_external_hydration.sql`:** federation config on `external_graph_sources` with a guard + audit trigger (https unless local, no URL credentials, `ERR-EGRESS-CONSENT` before enabling a hosted endpoint, `lfc:federation_config` rows).
- **Store:** `packages/store/src/external-hydration.ts` (`resolveFederationTargets`, `setFederationConfig`, `recordExternalHydrationAudit`); recall SELECTs load `metadata.lfc` for process cards and return `contradiction_pairs`; `listExternalGraphSources` includes the federation fields.
- **API:** `packages/api/src/external-hydration.ts` (`runExternalHydrate`, `callUpstreamNode` on the official MCP client, allow-list, sanitize, Tier 0 mask, pack, audit). Recall gains `procedural_detail_required` and `external_hydration: "pointer" | "federate"`; responses gain `hydration_reasons`, `procedural_detail_required`, `external_hydration`, and (index) `upstream_calls` plus an `external_hydration` SSE event when federating. Routes: `POST /v1/memories/hydrate-external`, `PUT /api/v1/projections/:id/federation`. `@modelcontextprotocol/client` is now a runtime dependency of `@zgres/api`.
- **MCP:** `tool_memory_hydrate_external`; the recall tool description explains the handoff.
- **Deploy:** `ZG_FEDERATION_ALLOWED_HOSTS` in the compose `zettel-api` and `zettel-mcp` env (empty = off).

## Decisions
ADR-0006 "LFC-4 implementation decisions" 1-9. The ones to look at first:
- `procedural_detail_required` routes to the upstream source, not to the frontier escalation model.
- A projected step card asked *about* is answered locally; only *executing* it goes upstream. A complete policy/decision card answers at index.
- Federation is opt-in per projection source, needs consent for hosted endpoints and the host on the allow-list; fetched text is masked, never stored, never fed into synthesis.

## Verification
- `tsc -b` clean; `biome check` clean on new/changed files.
- Unit 165/165 (new `packages/core/test/external-hydration.test.ts`, 6 tests; one LFC-2 assertion updated for decision 2).
- DB 141/142 on dev `zettel_gres` (now at `0031`); the 1 failure is the known `governance.test.ts` pollution. `db/tests/mcp.test.ts` tool list updated.
- Exit test `db/tests/lfc4_external_hydration.test.ts` runs a real Streamable HTTP MCP server on 127.0.0.1 and passed 10/10 repeated runs. An earlier draft asserted on which card ranked first, which varies run to run; the assertions now hold whichever targets recall picks.

## Follow-ups
BACKLOG LFC-4 follow-ups (a) to (f). Next milestone: LFC-5 token-savings bench.
