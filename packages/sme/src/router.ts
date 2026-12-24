/**
 * Layer 3: Online SME Router, Multi-Hop Recall & Deterministic Confidence Gate
 * (doc 06 §2, §5 Flow B, §7; ADR-0003 D1, D5, D7).
 */
import type { MemoryRing } from "@zgres/core";
import { type ChatModel, type Embedder, embedQuery, StubChat, toVectorLiteral } from "@zgres/llm";
import type { Db, TxContext, TxRunner } from "@zgres/store";
import {
  type ChannelEvent,
  type ChannelOutboundAction,
  type OutboundCitation,
  ringToSmeTier,
  type SmeRingTier,
} from "./contracts.ts";

/**
 * Minimum cosine similarity of the top match (ADR-0003 D9, migration 0040).
 * The install value lives in system_config `sme_gate_min_cosine` (per-tenant
 * overridable); this constant is the fallback when the key cannot be read.
 */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;
/** Upper bound of `final_score`: core ring 1.5 x importance multiplier 1.30. */
export const MAX_FINAL_SCORE = 1.95;
/**
 * Minimum cosine similarity for a match below rank 1 to seed the 1-2 hop
 * traversal (ADR-0003 D10, migration 0043). The install value lives in
 * system_config `sme_graph_seed_min_cosine` (per-tenant overridable); this
 * constant is the fallback when the key cannot be read. Before D10 the rule
 * read `final_score >= 0.75`, so a core note seeded at cosine 0.50 and an
 * exterior one needed 0.75.
 */
export const DEFAULT_GRAPH_SEED_THRESHOLD = 0.7;
/** At most this many seeds (rank 1 plus the matches over the seed threshold). */
export const MAX_GRAPH_SEEDS = 5;

/**
 * Seeds for traverseSmeEdges: the top match always, plus every other match
 * whose cosine reaches `minCosine`, in rank order, capped at MAX_GRAPH_SEEDS.
 * The rank score orders the matches but no threshold reads it (ADR-0003 D9, D10).
 */
export function selectGraphSeeds(
  matches: readonly MatchedMemoryNode[],
  minCosine: number,
  max = MAX_GRAPH_SEEDS,
): string[] {
  return matches
    .filter((m, idx) => idx === 0 || m.cosine_similarity >= minCosine)
    .slice(0, max)
    .map((m) => m.id);
}

export interface MatchedMemoryNode {
  id: string;
  title: string;
  content: string;
  ring_tier: SmeRingTier;
  effective_tier: number;
  human_verified: boolean;
  confidence: number;
  touch_count: number;
  mention_count: number;
  explicit_priority: number | null;
  /** Cosine similarity to the question, in [0, 1]: the confidence gate reads this. */
  cosine_similarity: number;
  /**
   * Rank score: cosine x ring multiplier x importance multiplier, in [0, 1.95]
   * (MAX_FINAL_SCORE). Orders the matches; not compared with the gate threshold.
   */
  final_score: number;
  has_contradiction: boolean;
}

export interface TraversedEdgeNode {
  note_id: string;
  via_edge_id: string;
  from_note_id: string;
  relation_type: string;
  hebbian_weight: number;
  hop_depth: number;
  title: string;
  content: string;
  ring_tier: SmeRingTier;
  effective_tier: number;
  human_verified: boolean;
  confidence: number;
}

export type ConfidenceGateFailureReason =
  | "no_matching_policy"
  | "contradiction_detected"
  | "perimeter_only"
  | "low_confidence";

export type ConfidenceGateDecision =
  | {
      pass: true;
      reason: "high_confidence";
      topScore: number;
      authoritativeNodes: Array<{
        id: string;
        title: string;
        content: string;
        ring_tier: SmeRingTier;
      }>;
    }
  | {
      pass: false;
      reason: ConfidenceGateFailureReason;
      detectedGap: string;
      candidateNoteIds: string[];
      topScore: number;
    };

export interface ConfidenceGateOptions {
  /** Minimum top-match cosine similarity (default DEFAULT_CONFIDENCE_THRESHOLD). */
  confidenceThreshold?: number;
}

/**
 * Deterministic Confidence & Policy Boundary Gate (doc 06 §5 Flow B).
 *
 * Pass:
 *  - top match is in `core` or `active` ring
 *  - no active `contradicts` edge on the top match or within traversed hops
 *  - top `cosine_similarity >= confidenceThreshold` (default 0.70,
 *    `sme_gate_min_cosine`). The matches are ordered by the ring-weighted
 *    `final_score`, but that score runs to 1.95, so the gate reads the bounded
 *    cosine of the top match instead (ADR-0003 D9).
 *
 * `topScore` in the decision is that cosine.
 *
 * Fail -> routes to Flow C (human-in-the-loop escalation).
 */
export function evaluateConfidenceGate(
  matches: readonly MatchedMemoryNode[],
  traversed: readonly TraversedEdgeNode[],
  opts: ConfidenceGateOptions = {},
): ConfidenceGateDecision {
  const threshold = opts.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD;

  if (matches.length === 0) {
    return {
      pass: false,
      reason: "no_matching_policy",
      detectedGap: "No existing memory nodes matched this operational query.",
      candidateNoteIds: [],
      topScore: 0,
    };
  }

  const top = matches[0] as MatchedMemoryNode;
  const candidateNoteIds = matches.slice(0, 5).map((m) => m.id);

  // Contradictions on the top node or discovered during 1-2 hop traversal force escalation.
  const contradictingEdges = traversed.filter((e) => e.relation_type === "contradicts");
  if (top.has_contradiction || contradictingEdges.length > 0) {
    const conflictIds = new Set(candidateNoteIds);
    for (const c of contradictingEdges) conflictIds.add(c.note_id);
    return {
      pass: false,
      reason: "contradiction_detected",
      detectedGap: `Conflicting policy detected involving "${top.title}". Founder clarification required.`,
      candidateNoteIds: [...conflictIds],
      topScore: top.cosine_similarity,
    };
  }

  if (top.ring_tier === "perimeter") {
    return {
      pass: false,
      reason: "perimeter_only",
      detectedGap: `Only unverified perimeter notes matched (top: "${top.title}"); no active or core rule covers this query.`,
      candidateNoteIds,
      topScore: top.cosine_similarity,
    };
  }

  if (top.cosine_similarity < threshold) {
    return {
      pass: false,
      reason: "low_confidence",
      detectedGap: `Top policy match ("${top.title}") scored ${top.cosine_similarity.toFixed(2)}, below the ${threshold.toFixed(2)} confidence threshold.`,
      candidateNoteIds,
      topScore: top.cosine_similarity,
    };
  }

  // Collect authoritative core/active matches plus supporting/refining neighbors.
  const seen = new Set<string>();
  const authoritativeNodes: Array<{
    id: string;
    title: string;
    content: string;
    ring_tier: SmeRingTier;
  }> = [];

  for (const m of matches) {
    if (m.ring_tier === "perimeter") continue;
    if (m.cosine_similarity < threshold * 0.8 && authoritativeNodes.length > 0) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    authoritativeNodes.push({
      id: m.id,
      title: m.title,
      content: m.content,
      ring_tier: m.ring_tier,
    });
    if (authoritativeNodes.length >= 4) break;
  }

  for (const edge of traversed) {
    if (edge.relation_type !== "supports" && edge.relation_type !== "refines") continue;
    if (seen.has(edge.note_id)) continue;
    seen.add(edge.note_id);
    authoritativeNodes.push({
      id: edge.note_id,
      title: edge.title,
      content: edge.content,
      ring_tier: edge.ring_tier,
    });
    if (authoritativeNodes.length >= 6) break;
  }

  return {
    pass: true,
    reason: "high_confidence",
    topScore: top.cosine_similarity,
    authoritativeNodes,
  };
}

/**
 * The tenant's confidence gate threshold: `sme_gate_min_cosine` (migration
 * 0040, per-tenant override first, ADR-0001 D27), else the default.
 */
export async function readGateMinCosine(db: Db): Promise<number> {
  const { rows } = await db.query<{ v: string | null }>(
    "SELECT zg_config_num('sme_gate_min_cosine', $1) AS v",
    [DEFAULT_CONFIDENCE_THRESHOLD],
  );
  const v = Number(rows[0]?.v);
  return Number.isFinite(v) ? v : DEFAULT_CONFIDENCE_THRESHOLD;
}

/**
 * The tenant's graph-seed cosine: `sme_graph_seed_min_cosine` (migration
 * 0043, per-tenant override first, ADR-0001 D27), else the default.
 */
export async function readGraphSeedMinCosine(db: Db): Promise<number> {
  const { rows } = await db.query<{ v: string | null }>(
    "SELECT zg_config_num('sme_graph_seed_min_cosine', $1) AS v",
    [DEFAULT_GRAPH_SEED_THRESHOLD],
  );
  const v = Number(rows[0]?.v);
  return Number.isFinite(v) ? v : DEFAULT_GRAPH_SEED_THRESHOLD;
}

/** Executes ring-weighted vector search via zg_sme_match_memory. */
export async function matchSmeMemory(
  db: Db,
  queryEmbedding: readonly number[],
  opts: { matchCount?: number; minSimilarity?: number } = {},
): Promise<MatchedMemoryNode[]> {
  const { rows } = await db.query<{
    id: string;
    title: string;
    content: string;
    ring: MemoryRing;
    effective_tier: number;
    human_verified: boolean;
    confidence: number;
    touch_count: number;
    mention_count: number;
    explicit_priority: number | null;
    cosine_similarity: number;
    final_score: number;
    has_contradiction: boolean;
  }>("SELECT * FROM zg_sme_match_memory($1::vector, $2, $3)", [
    toVectorLiteral(queryEmbedding),
    opts.matchCount ?? 10,
    opts.minSimilarity ?? 0.0,
  ]);

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    content: r.content,
    ring_tier: ringToSmeTier(r.ring),
    effective_tier: r.effective_tier,
    human_verified: r.human_verified,
    confidence: Number(r.confidence),
    touch_count: r.touch_count,
    mention_count: r.mention_count,
    explicit_priority: r.explicit_priority,
    cosine_similarity: Number(r.cosine_similarity),
    final_score: Number(r.final_score),
    has_contradiction: Boolean(r.has_contradiction),
  }));
}

/** Traverses 1 to 2 hops over memory_edges via zg_sme_traverse_edges. */
export async function traverseSmeEdges(
  db: Db,
  seedIds: readonly string[],
  opts: { maxHops?: number; limit?: number } = {},
): Promise<TraversedEdgeNode[]> {
  if (seedIds.length === 0) return [];
  const { rows } = await db.query<{
    note_id: string;
    via_edge_id: string;
    from_note_id: string;
    relation_type: string;
    hebbian_weight: number;
    hop_depth: number;
    title: string;
    content: string;
    ring: MemoryRing;
    effective_tier: number;
    human_verified: boolean;
    confidence: number;
  }>("SELECT * FROM zg_sme_traverse_edges($1::uuid[], $2, $3)", [
    seedIds,
    opts.maxHops ?? 2,
    opts.limit ?? 30,
  ]);

  return rows.map((r) => ({
    note_id: r.note_id,
    via_edge_id: r.via_edge_id,
    from_note_id: r.from_note_id,
    relation_type: r.relation_type,
    hebbian_weight: Number(r.hebbian_weight),
    hop_depth: r.hop_depth,
    title: r.title,
    content: r.content,
    ring_tier: ringToSmeTier(r.ring),
    effective_tier: r.effective_tier,
    human_verified: r.human_verified,
    confidence: Number(r.confidence),
  }));
}

/** Atomically increments touch_count and last_touched_at on cited nodes. */
export async function recordRecallTouches(db: Db, noteIds: readonly string[]): Promise<void> {
  if (noteIds.length === 0) return;
  await db.query(
    `UPDATE atomic_notes
        SET touch_count = touch_count + 1,
            last_touched_at = clock_timestamp()
      WHERE id = ANY($1::uuid[])
        AND tenant_id = zg_current_tenant()
        AND status = 'active'`,
    [noteIds],
  );
}

/** Synthesizes a cited markdown answer from authoritative memory nodes. */
export async function synthesizeSmeAnswer(
  chat: ChatModel,
  question: string,
  nodes: readonly { id: string; title: string; content: string; ring_tier: SmeRingTier }[],
  opts: { maxTokens?: number; signal?: AbortSignal } = {},
): Promise<{ bodyMarkdown: string; citations: OutboundCitation[] }> {
  const contextBlocks = nodes
    .map(
      (n, idx) =>
        `[${idx + 1}] (ring=${n.ring_tier}, title="${n.title}", id=${n.id})\n${n.content.trim()}`,
    )
    .join("\n\n");

  const messages = [
    {
      role: "system" as const,
      content:
        "You are Zettel-Gres SME, an operational subject matter expert. Answer concisely using ONLY the provided policy nodes and cite them using [n] markers.",
    },
    {
      role: "user" as const,
      content: `Context:\n${contextBlocks}\n\nQuestion: ${question}`,
    },
  ];

  let draft = "";
  for await (const piece of chat.stream(messages, {
    maxTokens: opts.maxTokens ?? 400,
    signal: opts.signal,
  })) {
    draft += piece;
  }

  const citations: OutboundCitation[] = nodes.map((n) => ({
    node_id: n.id,
    title: n.title,
    ring_tier: n.ring_tier,
  }));

  const citationFooter = citations
    .map((c, idx) => `- [${idx + 1}] **${c.title}** (\`${c.ring_tier}\`, \`${c.node_id}\`)`)
    .join("\n");

  const bodyMarkdown = `${draft.trim()}\n\n**Sources:**\n${citationFooter}`;
  return { bodyMarkdown, citations };
}

export interface RouterDeps {
  tx: TxRunner;
  embedder: Embedder;
  chat?: ChatModel;
  confidenceThreshold?: number;
  graphSeedThreshold?: number;
  maxHops?: number;
  maxAnswerTokens?: number;
}

export type DirectQueryRouteResult =
  | {
      outcome: "answered";
      topScore: number;
      matches: MatchedMemoryNode[];
      traversed: TraversedEdgeNode[];
      action: ChannelOutboundAction;
    }
  | {
      outcome: "escalate";
      reason: ConfidenceGateFailureReason;
      detectedGap: string;
      candidateNoteIds: string[];
      topScore: number;
      matches: MatchedMemoryNode[];
      traversed: TraversedEdgeNode[];
    };

/**
 * Executes Flow B online recall:
 * 1. Embed query -> ring-weighted search (zg_sme_match_memory)
 * 2. Traverse 1-2 hops over memory_edges from the top node plus matches whose
 *    cosine reaches sme_graph_seed_min_cosine (selectGraphSeeds, ADR-0003 D10)
 * 3. Evaluate deterministic confidence gate (top cosine >= sme_gate_min_cosine,
 *    unless deps.confidenceThreshold overrides it)
 * 4. On pass: increment touch_count/last_touched_at and synthesize cited thread_reply
 * 5. On fail: return escalation payload for Layer 4 (Flow C)
 */
export async function routeDirectQuery(
  deps: RouterDeps,
  ctx: TxContext,
  event: ChannelEvent,
  opts: { signal?: AbortSignal } = {},
): Promise<DirectQueryRouteResult> {
  const queryEmbedding = await embedQuery(deps.embedder, event.text);

  const maxHops = deps.maxHops ?? 2;

  const { matches, traversed, threshold } = await deps.tx(ctx, async (db) => {
    const gateCosine = deps.confidenceThreshold ?? (await readGateMinCosine(db));
    const seedCosine = deps.graphSeedThreshold ?? (await readGraphSeedMinCosine(db));
    const matched = await matchSmeMemory(db, queryEmbedding, { matchCount: 10 });
    const seedIds = selectGraphSeeds(matched, seedCosine);
    const edges = await traverseSmeEdges(db, seedIds, { maxHops });
    return { matches: matched, traversed: edges, threshold: gateCosine };
  });

  const decision = evaluateConfidenceGate(matches, traversed, {
    confidenceThreshold: threshold,
  });

  if (!decision.pass) {
    return {
      outcome: "escalate",
      reason: decision.reason,
      detectedGap: decision.detectedGap,
      candidateNoteIds: decision.candidateNoteIds,
      topScore: decision.topScore,
      matches,
      traversed,
    };
  }

  const chat = deps.chat ?? new StubChat();
  const { bodyMarkdown, citations } = await synthesizeSmeAnswer(
    chat,
    event.text,
    decision.authoritativeNodes,
    { maxTokens: deps.maxAnswerTokens, signal: opts.signal },
  );

  // Atomically update touch_count / last_touched_at for cited nodes.
  await deps.tx(ctx, (db) =>
    recordRecallTouches(
      db,
      decision.authoritativeNodes.map((n) => n.id),
    ),
  );

  const action: ChannelOutboundAction = {
    action_type: "thread_reply",
    target_platform: event.platform,
    channel_id: event.channel_id,
    thread_id: event.thread_id ?? null,
    recipient_user_id: event.platform_user_id,
    body_markdown: bodyMarkdown,
    citations,
    interactive_payload: null,
  };

  return {
    outcome: "answered",
    topScore: decision.topScore,
    matches,
    traversed,
    action,
  };
}
