# BACKLOG

Living list of open items. Milestone scope lives in BUILD-PLAN.md; this file holds what is still open across milestones.

## Next up
- **M1** schema, Tier 0 guardrails, RLS, doc 05 constitution seed (BUILD-PLAN.md M1, ADR-0001 D3 to D7, D12).

## Open decisions
- LICENSE for the public repo (MIT, Apache-2.0, or source-available). Not added yet.
- Default external teacher provider for the sleep cycle (ADR-0001 D10). Needs a key at M5.
- Whether GHCR images publish on every `main` push or only on tags (M6).

## Known gaps / notes
- pgvector in the pinned image is 1.0.0, newer than the 0.8.x the specs target. Re-check `hnsw.iterative_scan` behaviour in M3.
- CI has not run on GitHub yet; first run happens on the M0 PR.
- Branch protection on `main` is not configured (repo admin setting).
