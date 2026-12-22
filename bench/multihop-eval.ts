/**
 * M8 Multi-hop retrieval evaluation vs Flat RAG baseline (BUILD-PLAN.md M8).
 *
 * Compares Zettel-Gres hybrid search + recursive multi-hop graph traversal
 * against a Flat RAG baseline (hybrid top-K anchors only, 0 graph hops) on a
 * MuSiQue / 2WikiMultiHopQA-style bridge-entity benchmark (or a custom JSON /
 * MuSiQue JSONL dataset via `--dataset path`).
 *
 * Usage:
 *   DATABASE_URL=... node bench/multihop-eval.ts [options]
 *     --dataset <file.json|musique.jsonl>  Custom EvalDataset JSON or MuSiQue JSONL
 *     --edges <entity|oracle>              MuSiQue edge mode (default: entity)
 *     --limit <N>                          MuSiQue max queries, balanced across hops (default: 60)
 *     --offset <N>                         MuSiQue questions skipped per hop bucket (held-out sets)
 *     --hops <2,3,4>                       MuSiQue hop counts to include (default: 2,3,4)
 *     --max-hops <N>                       Traversal maxHops (default: 3)
 *     --max-forks <N>                      Traversal maxForks (default: 3)
 *     --anchors <N>                        Anchor count for both flat & graph (default: 3)
 *     --seed-ratio <R>                     Override TRAVERSAL_SEED_MIN_RATIO
 *     --walk-ratio <R>                     Override recall_walk_min_sim_ratio (D30; 0 = gate off)
 *     --anchor-ratio <R>                   Override recall_anchor_min_sim_ratio (D31; 0 = gate off); the
 *                                          same ratio also scores a trimmed flat baseline (flat_trim_*)
 *     --max-out-degree <N>                 MuSiQue entity mode: outgoing edges per note (default 12)
 *     --max-entity-df <N>                  MuSiQue entity mode: max paragraphs sharing an entity (default 8)
 *     --batch-size <N>                     Embedding batch size (default: 4)
 *     --embed-cache <file.json>            Read/write doc embedding cache keyed by model+content
 *     --export-dataset <out.json>          Save converted EvalDataset JSON
 *     --json <out.json>                    Write summary JSON to file
 *     --debug                              Print per-note trace to stderr
 *
 * Uses Qwen3-Embedding when ZG_EMBED_URL is set, or StubEmbedder in CI.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { anchorGateKeeps, RECALL_ANCHOR_MIN_SIM_RATIO } from "@zgres/core";
import { embedderFromEnv, embedQuery, toVectorLiteral } from "@zgres/llm";
import { hybridSearch, poolTx, recall } from "@zgres/store";
import pg from "pg";
import {
  type EvalDataset,
  type EvalDoc,
  type EvalEdge,
  type EvalQuery,
  loadEvalDataset,
  type MusiqueEdgeMode,
} from "./musique-loader.ts";

function buildDefaultDataset(): EvalDataset {
  const docs: EvalDoc[] = [
    // Chain 1 (3-hop): Aurora -> Project Kestrel -> DC-North -> Oslo
    {
      key: "c1_a",
      content: "Billing service Aurora deploys exclusively on cluster Project Kestrel.",
      ring: "connective",
    },
    {
      key: "c1_b",
      content: "Cluster Project Kestrel runs its primary hardware racks in facility DC-North.",
      ring: "connective",
    },
    {
      key: "c1_c",
      content: "Facility DC-North is located in Oslo and uses hydro-backed redundant power.",
      ring: "core",
    },

    // Chain 2 (3-hop): Meridian -> Vault-7 -> Keymaster -> HSM-9000
    {
      key: "c2_a",
      content: "Treasury ledger Meridian seals daily settlement batches inside Vault-7.",
      ring: "connective",
    },
    {
      key: "c2_b",
      content: "Vault-7 delegates envelope decryption to signing daemon Keymaster.",
      ring: "connective",
    },
    {
      key: "c2_c",
      content: "Signing daemon Keymaster requires FIPS-140 hardware module HSM-9000.",
      ring: "core",
    },

    // Chain 3 (3-hop): Zephyr -> Queue-Red -> Worker-Pool-4 -> 14s timeout
    {
      key: "c3_a",
      content: "Webhook gateway Zephyr dispatches partner callbacks through Queue-Red.",
      ring: "connective",
    },
    {
      key: "c3_b",
      content: "Queue-Red is drained exclusively by background fleet Worker-Pool-4.",
      ring: "connective",
    },
    {
      key: "c3_c",
      content: "Worker-Pool-4 enforces a strict 14-second upstream delivery timeout.",
      ring: "core",
    },

    // Chain 4 (3-hop): Solstice -> Schema-V9 -> Partitioner-B -> 90-day retention
    {
      key: "c4_a",
      content: "Analytics pipeline Solstice ingests telemetry into Schema-V9.",
      ring: "connective",
    },
    {
      key: "c4_b",
      content: "Schema-V9 lifecycle rotation is managed by job Partitioner-B.",
      ring: "connective",
    },
    {
      key: "c4_c",
      content: "Partitioner-B archives cold shards after 90 days into Glacier storage.",
      ring: "core",
    },

    // Two-hop chains (10 chains)
    {
      key: "t1_a",
      content: "Enterprise onboarding runbook assigns new accounts to region Pod-Helios.",
    },
    {
      key: "t1_b",
      content: "Pod-Helios enforces mandatory mTLS client certificates on all API gateways.",
    },

    {
      key: "t2_a",
      content: "Refund policy for annual plans routes escalations to queue FinOps-Tier2.",
    },
    {
      key: "t2_b",
      content: "FinOps-Tier2 maintains a 4-business-hour SLA for chargeback disputes.",
    },

    { key: "t3_a", content: "Mobile SDK v4 authenticates sessions via token issuer Auth-Vortex." },
    {
      key: "t3_b",
      content: "Auth-Vortex rotates Ed25519 signing keys every 72 hours automatically.",
    },

    {
      key: "t4_a",
      content: "Compliance export workflow reads snapshots from replica ReadPool-Delta.",
    },
    {
      key: "t4_b",
      content: "ReadPool-Delta has a maximum replication lag budget of 250 milliseconds.",
    },

    {
      key: "t5_a",
      content: "Incident commander playbook pages primary escalation group NetOps-Alpha.",
    },
    {
      key: "t5_b",
      content: "NetOps-Alpha uses out-of-band bridge channel #warroom-911 during outages.",
    },

    { key: "t6_a", content: "Invoice PDF renderer invokes headless service DocForge-3." },
    { key: "t6_b", content: "DocForge-3 runs inside an isolated gVisor sandbox with no egress." },

    {
      key: "t7_a",
      content: "Search indexer NightOwl writes lexical shards to volume NVMe-Array-2.",
    },
    {
      key: "t7_b",
      content: "NVMe-Array-2 triggers an automated scrub alert at 78% disk utilization.",
    },

    {
      key: "t8_a",
      content: "Partner webhook verifier checks signatures using secret ring Ring-Cobalt.",
    },
    {
      key: "t8_b",
      content: "Ring-Cobalt rejects timestamps older than 300 seconds to prevent replay.",
    },

    {
      key: "t9_a",
      content: "Customer portal SSO integration binds SAML assertions to Broker-Gamma.",
    },
    { key: "t9_b", content: "Broker-Gamma requires SHA-256 digest algorithms and blocks SHA-1." },

    {
      key: "t10_a",
      content: "Automated canary deployer CanaryBot promotes builds via gate Check-Sigma.",
    },
    { key: "t10_b", content: "Check-Sigma aborts rollouts if p99 error rate exceeds 0.5 percent." },

    // Direct 1-hop notes (6 notes)
    {
      key: "d1",
      content: "Standard customer refund window is 30 calendar days from invoice date.",
      ring: "core",
    },
    {
      key: "d2",
      content: "PostgreSQL production clusters run version 16 with pgvector enabled.",
      ring: "core",
    },
    {
      key: "d3",
      content: "All database migrations must be forward-only and checksum-verified.",
      ring: "core",
    },
    {
      key: "d4",
      content: "Quarantine grace period before automated pruning is 14 days.",
      ring: "core",
    },
    {
      key: "d5",
      content: "Tier 0 constitution axioms are immutable without human admin override.",
      ring: "core",
    },
    {
      key: "d6",
      content: "Sleep-cycle cron runs every 4 hours with incremental watermark batching.",
      ring: "core",
    },
  ];

  // Add 40 unrelated distractors to stress retrieval precision
  for (let i = 1; i <= 40; i++) {
    docs.push({
      key: `dist_${i}`,
      content: `General office operations memo #${i}: quarterly facility catering, parking badge renewal, and conference room booking etiquette for floor ${(i % 5) + 1}.`,
      ring: "exterior",
    });
  }

  const edges: EvalEdge[] = [
    { from: "c1_a", to: "c1_b", relation: "depends_on", weight: 0.9 },
    { from: "c1_b", to: "c1_c", relation: "depends_on", weight: 0.9 },
    { from: "c2_a", to: "c2_b", relation: "depends_on", weight: 0.9 },
    { from: "c2_b", to: "c2_c", relation: "depends_on", weight: 0.9 },
    { from: "c3_a", to: "c3_b", relation: "depends_on", weight: 0.9 },
    { from: "c3_b", to: "c3_c", relation: "depends_on", weight: 0.9 },
    { from: "c4_a", to: "c4_b", relation: "depends_on", weight: 0.9 },
    { from: "c4_b", to: "c4_c", relation: "depends_on", weight: 0.9 },
    { from: "t1_a", to: "t1_b", relation: "depends_on", weight: 0.85 },
    { from: "t2_a", to: "t2_b", relation: "depends_on", weight: 0.85 },
    { from: "t3_a", to: "t3_b", relation: "depends_on", weight: 0.85 },
    { from: "t4_a", to: "t4_b", relation: "depends_on", weight: 0.85 },
    { from: "t5_a", to: "t5_b", relation: "depends_on", weight: 0.85 },
    { from: "t6_a", to: "t6_b", relation: "depends_on", weight: 0.85 },
    { from: "t7_a", to: "t7_b", relation: "depends_on", weight: 0.85 },
    { from: "t8_a", to: "t8_b", relation: "depends_on", weight: 0.85 },
    { from: "t9_a", to: "t9_b", relation: "depends_on", weight: 0.85 },
    { from: "t10_a", to: "t10_b", relation: "depends_on", weight: 0.85 },
  ];

  const queries: EvalQuery[] = [
    // 3-hop queries (ask about start entity + end property with zero lexical overlap to middle/end)
    {
      id: "q_3h_1",
      kind: "three_hop",
      question: "Where is billing service Aurora physically hosted?",
      required_keys: ["c1_a", "c1_b", "c1_c"],
    },
    {
      id: "q_3h_2",
      kind: "three_hop",
      question: "What hardware security module backs treasury ledger Meridian?",
      required_keys: ["c2_a", "c2_b", "c2_c"],
    },
    {
      id: "q_3h_3",
      kind: "three_hop",
      question: "What delivery timeout applies to webhook gateway Zephyr?",
      required_keys: ["c3_a", "c3_b", "c3_c"],
    },
    {
      id: "q_3h_4",
      kind: "three_hop",
      question: "How long are cold shards retained for analytics pipeline Solstice?",
      required_keys: ["c4_a", "c4_b", "c4_c"],
    },

    // 2-hop queries
    {
      id: "q_2h_1",
      kind: "two_hop",
      question: "Does enterprise onboarding require client certificates?",
      required_keys: ["t1_a", "t1_b"],
    },
    {
      id: "q_2h_2",
      kind: "two_hop",
      question: "What is the SLA for annual plan refund escalations?",
      required_keys: ["t2_a", "t2_b"],
    },
    {
      id: "q_2h_3",
      kind: "two_hop",
      question: "How often do signing keys rotate for Mobile SDK v4?",
      required_keys: ["t3_a", "t3_b"],
    },
    {
      id: "q_2h_4",
      kind: "two_hop",
      question: "What is the replication lag budget for compliance exports?",
      required_keys: ["t4_a", "t4_b"],
    },
    {
      id: "q_2h_5",
      kind: "two_hop",
      question: "Which channel does the incident commander playbook use during outages?",
      required_keys: ["t5_a", "t5_b"],
    },
    {
      id: "q_2h_6",
      kind: "two_hop",
      question: "What sandbox isolates the invoice PDF renderer?",
      required_keys: ["t6_a", "t6_b"],
    },
    {
      id: "q_2h_7",
      kind: "two_hop",
      question: "At what disk utilization does search indexer NightOwl alert?",
      required_keys: ["t7_a", "t7_b"],
    },
    {
      id: "q_2h_8",
      kind: "two_hop",
      question: "What replay window applies to partner webhook verification?",
      required_keys: ["t8_a", "t8_b"],
    },
    {
      id: "q_2h_9",
      kind: "two_hop",
      question: "Which digest algorithm is required by customer portal SSO?",
      required_keys: ["t9_a", "t9_b"],
    },
    {
      id: "q_2h_10",
      kind: "two_hop",
      question: "When does CanaryBot abort an automated rollout?",
      required_keys: ["t10_a", "t10_b"],
    },

    // Direct queries
    {
      id: "q_1h_1",
      kind: "direct",
      question: "What is the standard customer refund window?",
      required_keys: ["d1"],
    },
    {
      id: "q_1h_2",
      kind: "direct",
      question: "Which PostgreSQL version runs in production?",
      required_keys: ["d2"],
    },
    {
      id: "q_1h_3",
      kind: "direct",
      question: "How are database migrations verified?",
      required_keys: ["d3"],
    },
    {
      id: "q_1h_4",
      kind: "direct",
      question: "How long is the quarantine grace period?",
      required_keys: ["d4"],
    },
    {
      id: "q_1h_5",
      kind: "direct",
      question: "Are Tier 0 constitution axioms immutable?",
      required_keys: ["d5"],
    },
    {
      id: "q_1h_6",
      kind: "direct",
      question: "How often does the sleep-cycle cron run?",
      required_keys: ["d6"],
    },
  ];

  return { name: "zgres-multihop-v1", docs, edges, queries };
}

function f1Score(
  retrieved: Set<string>,
  required: Set<string>,
): { precision: number; recall: number; f1: number; exact: boolean } {
  let tp = 0;
  for (const id of required) if (retrieved.has(id)) tp++;
  const precision = retrieved.size > 0 ? tp / retrieved.size : 0;
  const recall = required.size > 0 ? tp / required.size : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f1, exact: tp === required.size };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");

  const args = process.argv.slice(2);
  const jsonOut = argValue(args, "--json");
  const exportDatasetOut = argValue(args, "--export-dataset");
  const debug = args.includes("--debug");
  const seedRaw = argValue(args, "--seed-ratio");
  const seedMinRatio = seedRaw !== undefined ? Number(seedRaw) : undefined;
  const walkRaw = argValue(args, "--walk-ratio");
  const walkMinSimRatio = walkRaw !== undefined ? Number(walkRaw) : undefined;
  const anchorRaw = argValue(args, "--anchor-ratio");
  const anchorMinSimRatio = anchorRaw !== undefined ? Number(anchorRaw) : undefined;
  // The flat baseline gets the same anchor gate the graph runs (D31).
  const anchorRatio = anchorMinSimRatio ?? RECALL_ANCHOR_MIN_SIM_RATIO;
  const degRaw = argValue(args, "--max-out-degree");
  const maxOutDegree = degRaw !== undefined ? Number(degRaw) : undefined;
  const dfRaw = argValue(args, "--max-entity-df");
  const maxEntityDf = dfRaw !== undefined ? Number(dfRaw) : undefined;
  const maxHops = Number(argValue(args, "--max-hops") ?? 3);
  const maxForks = Number(argValue(args, "--max-forks") ?? 3);
  const anchors = Number(argValue(args, "--anchors") ?? 3);
  const batchSize = Math.max(1, Number(argValue(args, "--batch-size") ?? 4));
  const embedCachePath = argValue(args, "--embed-cache");
  const limitRaw = argValue(args, "--limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  const offsetRaw = argValue(args, "--offset");
  const offset = offsetRaw !== undefined ? Number(offsetRaw) : undefined;
  const hopsRaw = argValue(args, "--hops");
  const hops = hopsRaw
    ? hopsRaw
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    : undefined;
  const edgesRaw = argValue(args, "--edges");
  const edgesMode =
    edgesRaw === "entity" || edgesRaw === "oracle" ? (edgesRaw as MusiqueEdgeMode) : undefined;

  const dsPath = argValue(args, "--dataset");
  const dataset: EvalDataset = dsPath
    ? loadEvalDataset(dsPath, { limit, offset, hops, edges: edgesMode, maxOutDegree, maxEntityDf })
    : buildDefaultDataset();

  if (exportDatasetOut) {
    writeFileSync(exportDatasetOut, `${JSON.stringify(dataset, null, 2)}\n`);
  }

  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const tx = poolTx(pool);
  const embedder = embedderFromEnv();
  const tenant = randomUUID();

  try {
    // 1. Seed corpus and edges in isolated tenant (batched, with optional disk cache)
    const keyToId = new Map<string, string>();
    const cache: Record<string, number[]> =
      embedCachePath && existsSync(embedCachePath)
        ? (JSON.parse(readFileSync(embedCachePath, "utf8")) as Record<string, number[]>)
        : {};
    const cacheKey = (text: string) =>
      `${embedder.model}:${createHash("sha1").update(text).digest("hex").slice(0, 16)}`;
    const vecs: Array<number[] | undefined> = dataset.docs.map((d) => cache[cacheKey(d.content)]);
    const missingIdx: number[] = [];
    for (let i = 0; i < vecs.length; i++) {
      if (!vecs[i]) missingIdx.push(i);
    }
    let cacheDirty = false;
    for (let i = 0; i < missingIdx.length; i += batchSize) {
      const idxSlice = missingIdx.slice(i, i + batchSize);
      const texts = idxSlice.map((idx) => dataset.docs[idx]!.content);
      const batchVecs = await embedder.embed(texts);
      for (let j = 0; j < idxSlice.length; j++) {
        const docIdx = idxSlice[j]!;
        const vec = batchVecs[j]!;
        vecs[docIdx] = vec;
        if (embedCachePath) {
          cache[cacheKey(dataset.docs[docIdx]!.content)] = vec;
          cacheDirty = true;
        }
      }
      if (missingIdx.length > 100 && (i + idxSlice.length) % (batchSize * 10) === 0) {
        console.error(
          `[bench:multihop] embedded ${Math.min(i + idxSlice.length, missingIdx.length)}/${missingIdx.length} docs`,
        );
      }
    }
    if (embedCachePath && cacheDirty) {
      writeFileSync(embedCachePath, JSON.stringify(cache));
    }
    await tx({ tenant, actor: "bench:multihop" }, async (db) => {
      for (let i = 0; i < dataset.docs.length; i++) {
        const doc = dataset.docs[i]!;
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO atomic_notes (content, embedding, ring, status, metadata)
           VALUES ($1, $2::vector, $3, 'active', $4) RETURNING id`,
          [
            doc.content,
            toVectorLiteral(vecs[i]!),
            doc.ring ?? "connective",
            JSON.stringify({ embedding_model: embedder.model, bench_key: doc.key }),
          ],
        );
        keyToId.set(doc.key, rows[0]!.id);
      }
      for (const e of dataset.edges) {
        const src = keyToId.get(e.from);
        const dst = keyToId.get(e.to);
        if (!src || !dst) continue;
        await db.query(
          `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
           VALUES ($1, $2, $3, $4)`,
          [src, dst, e.relation, e.weight ?? 0.85],
        );
      }
    });
    // Fresh statistics after the bulk insert, so the planner sees the real
    // table sizes (HNSW vs seq scan, edge join order) instead of empty tables.
    await pool.query("ANALYZE atomic_notes");
    await pool.query("ANALYZE memory_edges");

    // 2. Evaluate Flat RAG (0-hop hybrid anchors only) vs Zettel-Gres (multi-hop traversal)
    const flatLatencies: number[] = [];
    const graphLatencies: number[] = [];
    const results: Array<{
      id: string;
      kind: string;
      flat_f1: number;
      flat_recall: number;
      flat_trim_f1: number;
      flat_trim_recall: number;
      graph_f1: number;
      graph_recall: number;
      traversed_nodes: number;
      walk_gated: number;
      graph_notes: number;
    }> = [];

    for (const q of dataset.queries) {
      const requiredIds = new Set(q.required_keys.map((k) => keyToId.get(k)!).filter(Boolean));
      const qVec = await embedQuery(embedder, q.question);

      // Flat RAG: top-K hybrid anchors only, no graph traversal
      const tFlat = performance.now();
      const flatAnchors = await tx({ tenant, actor: "bench:multihop" }, (db) =>
        hybridSearch(db, qVec ?? null, q.question, { anchors }),
      );
      flatLatencies.push(performance.now() - tFlat);
      const flatIds = new Set(flatAnchors.map((a) => a.id));
      const flatScore = f1Score(flatIds, requiredIds);
      // Same anchor gate on the flat side, so an anchor-side gain is not
      // credited to the graph when flat RAG would gain it too.
      const flatTrimScore = f1Score(
        new Set(anchorGateKeeps(flatAnchors, anchorRatio).map((a) => a.id)),
        requiredIds,
      );

      // Zettel-Gres: full hybrid + multi-hop traversal
      const tGraph = performance.now();
      const graphRes = await recall(
        { tx, embedder },
        { tenant, actor: "bench:multihop" },
        {
          query: q.question,
          anchors,
          maxHops,
          maxForks,
          seedMinRatio,
          walkMinSimRatio,
          anchorMinSimRatio,
        },
      );
      // recall() embeds the query itself; the flat path reuses qVec, so exclude
      // embed time to compare retrieval latency on equal terms.
      graphLatencies.push(performance.now() - tGraph - (graphRes.trace.embed_ms ?? 0));
      const graphIds = new Set(graphRes.notes.map((n) => n.id));
      const graphScore = f1Score(graphIds, requiredIds);

      if (debug) {
        // Per-note detail on stderr: how each returned note got in, and how
        // close it sits to the question, to tune traversal precision.
        const idToKey = new Map([...keyToId].map(([k, id]) => [id, k]));
        const cos = await tx({ tenant, actor: "bench:multihop" }, async (db) => {
          const { rows } = await db.query<{ id: string; cos: number }>(
            `SELECT id, 1 - (embedding <=> $2::vector) AS cos
               FROM atomic_notes WHERE id = ANY($1::uuid[])`,
            [[...graphIds], toVectorLiteral(qVec ?? [])],
          );
          return new Map(rows.map((r) => [r.id, Number(r.cos)]));
        });
        const rrf = new Map(graphRes.anchors.map((a) => [a.id, a.rrf_score]));
        console.error(`\n${q.id} [${q.kind}] ${q.question}`);
        for (const n of graphRes.notes) {
          const tag = requiredIds.has(n.id) ? "REQ" : "   ";
          const parent = n.parent_id ? (idToKey.get(n.parent_id) ?? "?") : "-";
          console.error(
            `  ${tag} ${String(idToKey.get(n.id) ?? n.id).padEnd(10)} d=${n.depth} w=${n.weight.toFixed(3)} rrf=${(rrf.get(n.id) ?? 0).toFixed(4)} cos=${(cos.get(n.id) ?? 0).toFixed(3)} from=${parent}`,
          );
        }
      }

      results.push({
        id: q.id,
        kind: q.kind,
        flat_f1: Number(flatScore.f1.toFixed(4)),
        flat_recall: Number(flatScore.recall.toFixed(4)),
        flat_trim_f1: Number(flatTrimScore.f1.toFixed(4)),
        flat_trim_recall: Number(flatTrimScore.recall.toFixed(4)),
        graph_f1: Number(graphScore.f1.toFixed(4)),
        graph_recall: Number(graphScore.recall.toFixed(4)),
        traversed_nodes: graphRes.trace.traversed_nodes,
        walk_gated: graphRes.trace.walk_gated ?? 0,
        graph_notes: graphIds.size,
      });
    }

    const avg = (xs: number[]) =>
      xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4)) : 0;

    const multiOnly = results.filter((r) => r.kind !== "direct");
    const flatAllF1 = avg(results.map((r) => r.flat_f1));
    const graphAllF1 = avg(results.map((r) => r.graph_f1));
    const flatMultiF1 = avg(multiOnly.map((r) => r.flat_f1));
    const graphMultiF1 = avg(multiOnly.map((r) => r.graph_f1));
    const flatMultiRecall = avg(multiOnly.map((r) => r.flat_recall));
    const flatTrimMultiF1 = avg(multiOnly.map((r) => r.flat_trim_f1));
    const flatTrimMultiRecall = avg(multiOnly.map((r) => r.flat_trim_recall));
    const graphMultiRecall = avg(multiOnly.map((r) => r.graph_recall));
    const relativeMultiLiftPct =
      flatMultiF1 > 0 ? Number((((graphMultiF1 - flatMultiF1) / flatMultiF1) * 100).toFixed(2)) : 0;
    const absoluteMultiDeltaPct = Number(((graphMultiF1 - flatMultiF1) * 100).toFixed(2));

    const byKind: Record<
      string,
      {
        queries: number;
        flat_rag_f1: number;
        zgres_graph_f1: number;
        flat_rag_recall: number;
        zgres_graph_recall: number;
        relative_f1_lift_pct: number;
        avg_graph_notes: number;
      }
    > = {};
    for (const kind of ["direct", "two_hop", "three_hop", "four_hop"]) {
      const slice = results.filter((r) => r.kind === kind);
      if (slice.length === 0) continue;
      const fF1 = avg(slice.map((r) => r.flat_f1));
      const gF1 = avg(slice.map((r) => r.graph_f1));
      byKind[kind] = {
        queries: slice.length,
        flat_rag_f1: fF1,
        zgres_graph_f1: gF1,
        flat_rag_recall: avg(slice.map((r) => r.flat_recall)),
        zgres_graph_recall: avg(slice.map((r) => r.graph_recall)),
        relative_f1_lift_pct: fF1 > 0 ? Number((((gF1 - fF1) / fF1) * 100).toFixed(2)) : 0,
        avg_graph_notes: Number(avg(slice.map((r) => r.graph_notes)).toFixed(2)),
      };
    }

    const summary = {
      dataset: dataset.name,
      ...(dataset.meta ? { dataset_meta: dataset.meta } : {}),
      embedder: embedder.model,
      tenant_id: tenant,
      params: {
        anchors,
        max_hops: maxHops,
        max_forks: maxForks,
        seed_min_ratio: seedMinRatio,
        walk_min_sim_ratio: walkMinSimRatio,
        anchor_min_sim_ratio: anchorMinSimRatio,
        ...(maxOutDegree !== undefined ? { max_out_degree: maxOutDegree } : {}),
        ...(maxEntityDf !== undefined ? { max_entity_df: maxEntityDf } : {}),
      },
      queries_total: results.length,
      multihop_queries: multiOnly.length,
      overall: {
        flat_rag_f1: flatAllF1,
        zgres_graph_f1: graphAllF1,
        flat_latency_ms: { p50: percentile(flatLatencies, 50), p95: percentile(flatLatencies, 95) },
        graph_latency_ms: {
          p50: percentile(graphLatencies, 50),
          p95: percentile(graphLatencies, 95),
        },
      },
      multihop: {
        flat_rag_f1: flatMultiF1,
        zgres_graph_f1: graphMultiF1,
        flat_rag_recall: flatMultiRecall,
        zgres_graph_recall: graphMultiRecall,
        absolute_f1_delta_pct_pts: absoluteMultiDeltaPct,
        relative_f1_lift_pct: relativeMultiLiftPct,
        meets_20pct_lift_gate: relativeMultiLiftPct >= 20,
        flat_trim_ratio: anchorRatio,
        flat_trim_f1: flatTrimMultiF1,
        flat_trim_recall: flatTrimMultiRecall,
        relative_f1_lift_vs_flat_trim_pct:
          flatTrimMultiF1 > 0
            ? Number((((graphMultiF1 - flatTrimMultiF1) / flatTrimMultiF1) * 100).toFixed(2))
            : 0,
        avg_graph_notes: avg(multiOnly.map((r) => r.graph_notes)),
      },
      by_kind: byKind,
      per_query: results,
    };

    if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await pool.end();
  }
}

await main();
