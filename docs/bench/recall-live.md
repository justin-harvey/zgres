# Live recall quality bench (`pnpm bench:recall-live`)

`bench/recall-live.ts` drives the real ingest and recall routes in-process (the same Fastify
server, `runRecall` pipeline and governance gate as REST and MCP) against a fresh random tenant.
The corpus is built so that some answers are only reachable by following links:

| Kind | Queries | What it needs |
|---|---|---|
| direct, keyword, paraphrase | 3 | one note, found by search |
| two_hop | 4 | the anchor note plus a linked note that shares no words with the question |
| three_hop | 1 | three chained notes (ledger -> kestrel -> dc-north -> Oslo) |
| out_of_scope | 2 | a refusal (`no_context`, or an answer that says memory does not cover it) |

There are 15 distractor notes on unrelated topics. Per query the bench records retrieval
(did every needed note reach the context), the answer (does it hold the expected fact),
`traversed_nodes`, how many context slots went to the shared constitution, citations and latency.

```bash
DATABASE_URL=... ZG_EMBED_URL=http://127.0.0.1:8081 ZG_CHAT_URL=http://127.0.0.1:8082 \
  pnpm bench:recall-live [--json out.json] [--only two_hop,three_hop] [--max-hops 3]
```

Without the model URLs the deterministic stubs run, which checks the harness only. Notes are
append-only, so each run leaves its tenant behind: use a dev database.

## First run, 2026-12-16 (Qwen3-Embedding-0.6B, SmolLM3-3B, CPU)

5 of 10 passed with the strict refusal grader (the mercury refusal was graded a miss and is a
pass under the current grader, so 6 of 10).

| Kind | Passed | Notes |
|---|---|---|
| direct | 1 / 1 | |
| keyword | 1 / 1 | |
| paraphrase | 1 / 1 | cited |
| two_hop | 1 / 4 | only "ledger -> data center" passed, because both notes matched by search |
| three_hop | 0 / 1 | |
| out_of_scope | 2 / 2 | one `no_context`, one explicit refusal |

Findings:

1. **The graph is nearly empty with the real embedder.** Ingest created **1 edge for 26 notes**.
   Provisional `topical_association` edges need cosine >= `ingest_edge_min_similarity` (0.6), and
   Qwen3 scores related single-fact notes below that. With no edges the walk never runs
   (`traversed_nodes = 0` on every query), so multi-hop answers depend on search alone.
   Options: calibrate the threshold on Qwen3 (M8), add entity-overlap edges at ingest (shared
   identifiers like `kestrel`, `dc-north`), or let the sleep cycle propose links.
2. **The constitution crowds out tenant notes.** Recall reads the tenant's notes plus the shared
   constitution (ADR-0001 D15) and keeps only 3 anchors; constitution notes took **9 of 24 context
   slots**. In the failed two-hop queries the missing note lost its slot to a governance rule.
   Options: keep the constitution out of the anchor count (gate it separately), or give it a
   higher similarity bar.
3. **SmolLM3 cites rarely:** 1 in 3 answered queries carried a citation; the post-check gate then
   appends a provenance disclosure. Known since M4.

Latency: 8 to 24 s per answered query on CPU; a refusal with no context returns in about 0.3 s.
