# LFC-5: token savings and context-efficiency telemetry

ADR-0006 LFC-5 exit evidence. Bench: `bench/token-savings.ts` (`pnpm bench:tokens`). Raw results: `LFC-token-savings.stub.json` (stub models, the CI configuration) and `LFC-token-savings.qwen3.json` (Qwen3-Embedding-0.6B on CPU, stub chat). Run on 2026-12-17, branch `lfc-5-token-savings`.

**Exit: met.** Input tokens are 92.4% (stub) and 90.9% (Qwen3) below raw high-fidelity graph prompting, against a target of at least 60%. Tier 1 rule accuracy is 1.0, the same as the baseline, against a limit of less than 1 point of regression. The bench runs in CI in stub mode and fails the job when either target is missed.

## What is measured

The corpus is the LFC-3 fixture `buildRefundProcessGraph`: 25 steps, 3 exceptions, a policy and a decision, with a long `detail` per step. It is projected into 31 cards and 54 edges. Next to it sit 15 local notes:

- 4 Tier 1 rules, tagged `rule:refund_controls` at criticality 1;
- a contradicting SLA pair joined by a `contradicts` edge;
- an ambiguous hub with a routing prompt and two branches;
- plain facts.

A mock upstream MCP server on 127.0.0.1 serves `get_node` with the full node, including its `detail`. Federation for the source points at it.

The workload has 24 queries:

| Kind | Queries |
|---|---|
| Policy / decision | 3 |
| Asking about a step | 3 |
| Executing a step (procedural) | 4 |
| Exception | 3 |
| Tier 1 rule asked directly | 4 |
| Local fact | 4 |
| Contradiction | 1 |
| Ambiguous hub | 1 |
| Out of scope | 1 |

Each query records:

- the Tier 1 rules that apply to it (8 queries have one or more);
- the evidence the answer needs: a local note, `card:<node>` where the projected card is enough, or `detail:<node>` where the upstream detail itself is needed.

Input tokens are counted the same way for every method: the system prompt, plus the query, plus everything handed to the model, all as the JSON an agent reads. `estimateTokens` = ceil(chars / 4), ADR-0001 D15.

| Method | What the model reads |
|---|---|
| `raw_graph` (gated baseline) | The whole export (every node with its `detail`) plus every local note, on every turn. |
| `raw_topk` (reported) | The 5 raw nodes and 5 local notes nearest to the query: a naive RAG over the raw graph. |
| `zg_full` (reported) | zgres recall at fidelity `full`: the local context, no LFC. |
| `lfc` | `index` recall (interactive for the hub query, resumed on the scripted branch). Then the hint is followed: `hydrate_local_notes` -> `POST /v1/memories/hydrate` (at most 3 ids, conflict notes first); `hydrate_external_source` with federable targets -> `POST /v1/memories/hydrate-external` (1 to 2 nodes). |

The quality measures:

- **Tier 1 accuracy** is the share of rule-bearing queries where every applicable rule reached the model. This is the regression gate.
- **F1** is computed over (query, rule) pairs, so handing every rule over on every turn costs precision.
- **Evidence** counts the queries whose needed evidence all reached the model.

## Results

Stub models (`stub-hash-v1` embedder, `stub-extractive-v1` chat; CI):

| Method | p50 | p95 | Mean | Total | vs raw_graph | T1 accuracy | T1 F1 | Evidence |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| raw_graph | 16,517 | 16,522 | 16,517 | 396,398 | 0.0% | 1.00 | 0.15 | 23/23 |
| raw_topk | 2,708 | 3,262 | 2,597 | 62,325 | 84.3% | 1.00 | 0.39 | 21/23 |
| zg_full | 578 | 974 | 594 | 14,248 | 96.4% | 0.75 | 0.86 | 18/23 |
| **lfc** | **1,078** | **3,016** | **1,255** | **30,110** | **92.4%** | **1.00** | 0.30 | 22/23 |

Qwen3-Embedding-0.6B (CPU), stub chat (token counts do not depend on the chat model):

| Method | p50 | p95 | Mean | Total | vs raw_graph | T1 accuracy | T1 F1 | Evidence |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| raw_graph | 16,517 | 16,522 | 16,517 | 396,398 | 0.0% | 1.00 | 0.15 | 23/23 |
| raw_topk | 2,148 | 2,715 | 2,198 | 52,753 | 86.7% | 1.00 | 0.29 | 22/23 |
| zg_full | 715 | 1,095 | 723 | 17,340 | 95.6% | 0.75 | 0.50 | 18/23 |
| **lfc** | **1,318** | **3,084** | **1,496** | **35,914** | **90.9%** | **1.00** | 0.25 | **23/23** |

LFC token reduction by query kind, Qwen3 run:

| Kind | n | lfc p50 | Reduction |
|---|---:|---:|---:|
| Policy | 3 | 1,013 | 93.6% |
| About a step | 3 | 1,350 | 91.0% |
| Procedural | 4 | 3,016 | 81.6% |
| Exception | 3 | 1,442 | 91.9% |
| Rule | 4 | 1,194 | 92.0% |
| Local | 4 | 935 | 93.7% |
| Contradiction | 1 | 1,016 | 93.8% |
| Ambiguous | 1 | 1,504 | 90.9% |
| Out of scope | 1 | 134 | 99.2% |

Hydration in the LFC path (Qwen3):

- 25 index recalls (one pause for clarification, then a resume).
- 2 local hydrates.
- 4 external hydrates, making exactly 8 upstream `get_node` calls, all for procedural queries. The mock server saw the same 8.
- The routine queries made 0 upstream calls.

### Reading the numbers

- **The win is against the raw graph, not against zgres's own full context.** `zg_full` reads fewer tokens than `lfc`, but it never gets the upstream detail: it misses all 4 procedural queries and 2 of the 8 Tier 1 rule cases. LFC pays for completeness, at about 2x `zg_full` per query and about 8% of `raw_graph`.
- **Procedural queries are the expensive kind (81.6%)** because they pull 1 to 2 full upstream nodes with their 12-line detail. That is the intended trade, ADR-0006 D4.
- **`raw_topk` is a strong naive baseline (84 to 87%)**, but it hands over 5 full raw nodes on every turn and still misses evidence on ambiguous queries.
- **Run-to-run variance.** Note ids are random UUIDs, so ties in ranking break differently between runs. Across the 4 default-budget stub runs of this session, the LFC reduction ranged from 91.6% to 92.4% and evidence from 22 to 23 of 23. Rule accuracy was 1.0 every time once the rule rail was in. The gate result never changed.

## Tier 1 rule rail (LFC-5 decision 2)

The first run, without the rail, gave Tier 1 accuracy **0.75**, a 25-point regression. The failing cases were rules that apply to a question that does not name them: "how do I calculate the refund amount for a 800 EUR refund" needs the manager-approval rule, and "the payment method expired" needs the original-method rule. The walk never reached those rules, because no edge leads to them.

With the rail, an index recall adds up to 3 of the tenant's own Tier 0/1 notes that match the query and that the walk did not reach. A note matches on a lexical hit or at similarity >= 0.45. These notes go right after the anchors, flagged `rule_rail: true`. Accuracy went back to 1.0.

The cost is precision. The rail matches on shared words such as "refund", so it often adds all three refund rules: F1 is 0.25 to 0.30, and LFC reads about 13% more tokens. The rail is limited to index fidelity: `full`/`summary` context is unchanged (follow-up in BACKLOG).

## Core-ring compression across sleep cycles

Setup: 25% of the tenant's notes are human-verified, so the tenant is past the 15% ground-truth floor (ADR-0001 D20). Each cycle replays the workload at fidelity `full`, applies the touches, then runs a sleep cycle with the default jobs, including `rings` and the stub teacher.

Qwen3 run:

| Cycle | Core notes | Core tokens | Active tokens | Core share | Compression (active / core) |
|---:|---:|---:|---:|---:|---:|
| 0 | 1 | 18 | 2,076 | 0.9% | 115x |
| 1 | 7 | 317 | 2,076 | 15.3% | 6.55x |
| 2 | 9 | 436 | 2,076 | 21.0% | 4.76x |
| 3 | 9 | 436 | 2,076 | 21.0% | 4.76x |

The core stabilises at 9 of 46 active notes (19.6%, under the 20% cap) and holds about a fifth of the graph's tokens. With the floor unmet, as in a fresh tenant with no verified notes, promotion pauses: `promotion_floor_held` > 0 and the rings do not move. The bench's `--verify-share 0` shows that case.

## Telemetry: `GET /v1/metrics/context-efficiency`

Migration `0032` adds `context_efficiency_events`. It holds one row per recall, hydrate and external hydrate, with token counts only (no text), and is subject to RLS. The read-only demo records nothing. The endpoint returns, for a window of 1 to 90 days:

- recall counts by fidelity;
- p50/p95/mean/total of delivered and full-content tokens;
- hydrate and external-hydrate calls with their tokens, and upstream calls;
- hint and follow-up rates;
- `token_reduction_vs_full` and `tokens_saved_vs_full`;
- live ring token shares, `core_compression_ratio`, and the last 20 sleep runs' ring stats.

After the bench's LFC and `zg_full` passes (Qwen3 run), it reported:

- 49 recalls, p50 499 and p95 951 delivered tokens;
- `hint_rate` 0.96, `hydrate_followup_rate` 0.08, `external_followup_rate` 0.16, 8 upstream calls;
- `token_reduction_vs_full` 0.019.

The endpoint measures against the local full context, because it cannot know the upstream graph's raw size. That is why its reduction is near zero here, while the bench measures against the raw graph.

## Findings for follow-up

1. **The `max_hops` rule made the hint noisy on chained process graphs (resolved 2026-12-18, LFC-5 follow-up a).** The 25-step `next` chain makes almost every walk 3 hops deep, so `max_hops` sent most queries upstream although only 4 had anything federable. Rule now: `max_hops` routes upstream only when a depth-3 note is a projected card that cannot stand in for its source, the same `projectedNeedsSource` test as `external_pointer` (a procedural card only when the query needs procedural detail, otherwise a lossy card). A first cut that counted any lossy or procedural card changed nothing, because every procedural card is lossy by construction. Measured on the same corpus, before -> after:

   | Run | `hydrate_external_source` | `max_hops` fires | `max_hops` alone | upstream calls | LFC reduction | evidence |
   |---|---:|---:|---:|---:|---:|---:|
   | stub | 14 -> 5 | 12 -> 3 | 9 -> 0 | 8 -> 8 | 93.0% -> 92.9% | 23/23 -> 23/23 |
   | Qwen3 | 19 -> 7 | 18 -> 4 | 12 -> 0 | 8 -> 8 | 91.2% -> 91.0% | 22/23 -> 22/23 |

   The queries that move go to `hydrate_local_notes`; every upstream fetch the bench makes still happens. The telemetry `hint_rate` (0.92 to 0.96) does not move, because it counts local and external hints together.
2. **The index `estimated_tokens` undercounts what an agent reads.** It counts stub text, not the JSON with UUIDs and field names. With `--index-budget 300`, the LFC p50 is 892 wire tokens. A smaller index budget (300) improved the reduction to 93.7% with full coverage on the stub run. A lower default for index recall, or a compact wire format, is worth a look.
3. **The rule rail's precision** could improve with a minimum lexical rank or a semantic floor per rule, once real tenants' rule sets exist.

## Reproduce

```bash
# stub (deterministic models; what CI runs)
DATABASE_URL=postgresql://postgres:...@127.0.0.1:55432/postgres pnpm bench:tokens --json out.json
# real embeddings (compose llm-embed)
ZG_EMBED_URL=http://127.0.0.1:8081 ZG_EMBED_TIMEOUT_MS=300000 DATABASE_URL=... pnpm bench:tokens --json out.json
# options: --cycles N (default 3), --verify-share 0.25, --index-budget N, --keep, --no-gate, --quiet
```

The bench creates and drops its own database (`zg_token_bench`) and needs a superuser `DATABASE_URL`. It takes about 6 s with stubs, and a few minutes with Qwen3 on CPU.
