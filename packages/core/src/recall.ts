/**
 * Recall building blocks (doc 02 Queries A and B, doc 04 §1.2, ADR-0001 D15).
 * Pure functions: the store runs the SQL, the API streams the answer.
 */
import type { CriticalityTier, MemoryRing } from "./index.ts";

/** Reciprocal Rank Fusion constant (doc 02 Query A). */
export const RRF_K = 60;
/** Per-hop attenuation of the composite path weight (doc 02 Query B). */
export const HOP_ATTENUATION = 0.85;
/** Paths whose composite weight falls below this are not followed. */
export const TRAVERSAL_WEIGHT_FLOOR = 0.05;
/**
 * An anchor seeds the walk only when its RRF score is at least this share of
 * the top anchor's. A note found by both retrievers scores about twice one
 * found by only one, so a single-retriever anchor ranked under two-retriever
 * anchors (ratio ~0.5) stays in context but is not expanded; when no anchor
 * is found by both, the ratios sit at 0.95+ and every anchor expands. On
 * Qwen3-Embedding the weak-anchor walks were the main source of off-topic
 * notes (docs/bench/M8.md 1b). 0 = expand every anchor.
 */
export const TRAVERSAL_SEED_MIN_RATIO = 0.7;
/**
 * ADR-0001 D30 query-similarity gate on walked notes. Where a seed's walk
 * forked (more than one walked note at the same depth under the same seed),
 * a walked note is returned only if its cosine to the query is at least this
 * share of the weakest anchor's cosine. A seed's walk that holds a single
 * note at a depth is one step of a chain and is left alone, and so is a
 * recall with fewer than two anchor cosines (a lookup of one note, whose
 * neighbours rarely restate the query).
 *
 * The fork cap bounds how many notes the walk reaches, not whether they are
 * on topic: on a dense automatic graph (MuSiQue entity edges, out-degree 2.4)
 * the walk returned 8 to 17 notes where 2 to 4 were needed, and walked
 * distractors sat at a median cosine of 0.32 against 0.42 for the needed
 * ones. On a clean graph (MuSiQue oracle edges, the bench:multihop chains)
 * each seed walks a chain and the true bridge notes are often far from the
 * question, which a plain cosine gate would drop (M8.md 1e). Relative to the anchors, so it carries across
 * embedders. Exempt: notes reached over a contradicts edge, Tier 0/1 notes,
 * notes with no embedding, and recalls without a query vector. The install
 * value lives in system_config (recall_walk_min_sim_ratio, per-tenant
 * overridable); this constant is the fallback. 0 = off.
 */
export const TRAVERSAL_WALK_MIN_SIM_RATIO = 0.9;
/** Anchor cosines the D30 floor needs before it applies. */
export const WALK_GATE_MIN_ANCHORS = 2;

/**
 * The rows that pass the D30 gate, in input order. `seed` is the anchor the
 * row's walk path starts from, `sim` the note's cosine to the query (null
 * without an embedding), `tier` its effective tier. Anchors (depth 0) always
 * pass, and so does a walked note alone at its depth under its seed; the
 * floor is the lowest anchor cosine times the ratio; with fewer than
 * WALK_GATE_MIN_ANCHORS anchor cosines nothing is dropped.
 */
export function walkGateKeeps<
  T extends {
    seed: string;
    depth: number;
    relation_type: string | null;
    sim: number | null;
    tier: number;
  },
>(rows: readonly T[], ratio: number = TRAVERSAL_WALK_MIN_SIM_RATIO): T[] {
  if (!(ratio > 0)) return [...rows];
  const anchorSims = rows
    .filter((r) => r.depth === 0 && r.sim !== null)
    .map((r) => r.sim as number);
  // One anchor is a lookup of one note's neighbourhood: its own cosine
  // would set the bar, and its neighbours rarely restate the query.
  if (anchorSims.length < WALK_GATE_MIN_ANCHORS) return [...rows];
  const floor = Math.min(...anchorSims) * ratio;
  const group = (r: T) => `${r.seed}:${r.depth}`;
  const size = new Map<string, number>();
  for (const r of rows) size.set(group(r), (size.get(group(r)) ?? 0) + 1);
  return rows.filter(
    (r) =>
      r.depth === 0 ||
      size.get(group(r)) === 1 ||
      r.relation_type === "contradicts" ||
      r.tier <= 1 ||
      r.sim === null ||
      r.sim >= floor,
  );
}

/**
 * ADR-0001 D31 anchor-side gate. Hybrid search always returns
 * RECALL_ANCHORS notes; on MuSiQue the last is most often a distractor well
 * under the others, which enters the context and seeds a walk. An anchor is
 * kept when its query cosine is at least this share of the strongest
 * anchor's; the rest are dropped before the walk (M8.md 1f). anchorGateKeeps
 * is the pure cosine rule: the first anchor (the RRF top), anchors with no
 * cosine (lexical-only matches such as identifiers) and every anchor of a
 * recall with fewer than two anchor cosines are always kept. The store adds
 * the graph exemptions (Tier 0/1, linked to a kept anchor). The install
 * value lives in system_config (recall_anchor_min_sim_ratio, per-tenant
 * overridable); this constant is the fallback. 0 = off.
 */
export const RECALL_ANCHOR_MIN_SIM_RATIO = 0.9;

/** The anchors that pass the D31 cosine rule, in input order (0 = all). */
export function anchorGateKeeps<T extends { vector_similarity: number | null }>(
  anchors: readonly T[],
  ratio: number,
): T[] {
  if (!(ratio > 0)) return [...anchors];
  const sims = anchors
    .filter((a) => a.vector_similarity !== null)
    .map((a) => a.vector_similarity as number);
  if (sims.length < 2) return [...anchors];
  const floor = Math.max(...sims) * ratio;
  return anchors.filter(
    (a, i) => i === 0 || a.vector_similarity === null || a.vector_similarity >= floor,
  );
}

export interface Bounds {
  min: number;
  max: number;
  default: number;
}
export const MAX_HOPS: Bounds = { min: 1, max: 6, default: 3 };
export const MAX_FORKS: Bounds = { min: 1, max: 6, default: 3 };
export const TOKEN_BUDGET: Bounds = { min: 128, max: 16_000, default: 1200 };
/** Recall fidelity modes (ADR-0006 D1). */
export const RECALL_FIDELITIES = ["index", "summary", "full"] as const;
export type RecallFidelity = (typeof RECALL_FIDELITIES)[number];
/** Deterministic progressive-hydration routing hints (ADR-0006 D2). */
export const HYDRATION_HINTS = [
  "sufficient_at_index",
  "hydrate_local_notes",
  "hydrate_external_source",
] as const;
export type HydrationHint = (typeof HYDRATION_HINTS)[number];
/** Anchors (RRF seeds) the walk starts from. */
export const RECALL_ANCHORS = 3;
/**
 * Raw cosine a note needs to count as a semantic match. Nearest-neighbour
 * search always returns something, so without a floor every query "finds"
 * notes. Qwen3-Embedding (query instruction on): relevant query/note pairs
 * 0.66 to 0.72, unrelated at most 0.36 (ADR-0001 D15). Recalibrate at M8.
 */
export const RECALL_MIN_SIMILARITY = 0.45;
/** Candidates each side of the hybrid search keeps before fusion. */
export const RECALL_CANDIDATES = 50;

/** RRF score for a note found at these 1-based ranks; null means not found by that side. */
export function rrfScore(
  semanticRank: number | null,
  lexicalRank: number | null,
  k = RRF_K,
): number {
  return (semanticRank ? 1 / (k + semanticRank) : 0) + (lexicalRank ? 1 / (k + lexicalRank) : 0);
}

/** Composite weight one hop further along an edge. */
export function hopWeight(parentWeight: number, hebbianWeight: number): number {
  return parentWeight * hebbianWeight * HOP_ATTENUATION;
}

/**
 * Token estimate used for budgeting. Four characters per token is the usual
 * English average for BPE vocabularies (SmolLM3, Qwen3); rounding up keeps the
 * builder on the safe side of the budget. Not a tokenizer: ADR-0001 D15.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** A note the recall walk reached, in the order the context builder should consider it. */
export interface RecallNote {
  id: string;
  content: string;
  summary: string | null;
  ring: MemoryRing;
  tier: CriticalityTier;
  /** 0 for anchors. */
  depth: number;
  /** RRF-normalised score for anchors, composite path weight otherwise. */
  weight: number;
  /** Relation of the edge that reached this note; null for anchors. */
  relation_type: string | null;
  /** Edge that reached this note on its best path (M4 reinforcement); null for anchors. */
  edge_id?: string | null;
  /** Note the edge came from; null for anchors. */
  parent_id?: string | null;
  /** True for constitution notes (system tenant): read-only to tenants, never reinforced. */
  system?: boolean;
  /** Upstream external reference id when projected from a high-fidelity source (ADR-0003 D1 / ADR-0006 D3). */
  external_ref_id?: string | null;
  /** Source URI recorded on the note. */
  source_uri?: string | null;
  /** LFC-3 projection metadata (`metadata.lfc`) when the note is a projected process card. */
  lfc?: ProjectedCardMeta | null;
  /** LFC-5: added by the Tier 1 rule rail, not reached by the walk. */
  rule_rail?: boolean;
}

/** The subset of `atomic_notes.metadata.lfc` recall needs (ADR-0006 LFC-3 decision 3/4). */
export interface ProjectedCardMeta {
  source_id: string | null;
  kind: string | null;
  node_id: string | null;
  procedural: boolean;
  lossy: boolean;
}

export interface ContextRef {
  ref: number;
  id: string;
}

export interface BuiltContext {
  /** Note blocks, each headed by its citation ref, e.g. "[1]". */
  text: string;
  refs: ContextRef[];
  tokens: number;
  /** Notes left out because the budget ran out. */
  omitted: number;
  /** id of the last included note if its content was cut to fit, else null. */
  truncated: string | null;
}

/** Below this many tokens left, a note is skipped rather than cut. */
const MIN_PARTIAL_TOKENS = 48;

function header(ref: number, n: RecallNote): string {
  const where = n.depth === 0 ? "anchor" : `hop ${n.depth} via ${n.relation_type ?? "edge"}`;
  return `[${ref}] (${n.ring} ring, tier ${n.tier}, ${where})`;
}

/** Cuts text to at most maxChars, at a word boundary when one is close. */
function cut(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, Math.max(0, maxChars - 1));
  const space = slice.lastIndexOf(" ");
  return `${space > maxChars * 0.6 ? slice.slice(0, space) : slice}…`;
}

export interface BuildContextOptions {
  /** "full" packs atomic_notes.content; "summary" packs compact note summaries (ADR-0006 D1). */
  mode?: "full" | "summary";
}

/**
 * Deterministic summary for a note (ADR-0006 D1): uses caller-supplied
 * `summary` when non-empty; otherwise falls back to the first sentence or
 * first ~80 characters of `content`.
 */
export function noteSummary(content: string, summary: string | null): string {
  const explicit = summary?.trim();
  if (explicit) return explicit;
  const raw = content.trim().replace(/\s+/g, " ");
  if (!raw) return "";
  const sentEnd = raw.search(/[.!?](?:\s|$)/);
  const first = sentEnd > 0 && sentEnd <= MAX_BRANCH_LABEL_CHARS ? raw.slice(0, sentEnd + 1) : raw;
  return cut(first, MAX_BRANCH_LABEL_CHARS);
}

/**
 * Packs notes into a context block within tokenBudget, in the given order.
 * Every block carries a short numeric citation ref; refs map back to note ids
 * so the model never has to copy a UUID. A note that does not fit is cut if
 * enough budget is left, otherwise it and every later note are omitted.
 */
export function buildContext(
  notes: readonly RecallNote[],
  tokenBudget: number,
  opts: BuildContextOptions = {},
): BuiltContext {
  const mode = opts.mode ?? "full";
  const blocks: string[] = [];
  const refs: ContextRef[] = [];
  let used = 0;
  let truncated: string | null = null;
  let i = 0;
  for (; i < notes.length; i++) {
    const n = notes[i] as RecallNote;
    const ref = refs.length + 1;
    const head = header(ref, n);
    const sep = blocks.length ? 2 : 0; // "\n\n" between blocks
    const body = mode === "summary" ? noteSummary(n.content, n.summary) : n.content.trim();
    const full = `${head}\n${body}`;
    const cost = estimateTokens(full) + Math.ceil(sep / 4);
    if (used + cost <= tokenBudget) {
      blocks.push(full);
      refs.push({ ref, id: n.id });
      used += cost;
      continue;
    }
    const left = tokenBudget - used - estimateTokens(head) - 1 - Math.ceil(sep / 4);
    if (left >= MIN_PARTIAL_TOKENS) {
      const part = `${head}\n${cut(body, left * 4)}`;
      blocks.push(part);
      refs.push({ ref, id: n.id });
      used += estimateTokens(part) + Math.ceil(sep / 4);
      truncated = n.id;
      i++;
    }
    break;
  }
  return { text: blocks.join("\n\n"), refs, tokens: used, omitted: notes.length - i, truncated };
}

const REF_RE = /\[(\d{1,4}(?:\s*,\s*\d{1,4})*)\]/g;
const UUID_IN_TEXT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Note ids the answer cites, in first-cited order. Accepts the numeric refs
 * the context gave ("[2]", "[1, 3]") and full note UUIDs. Refs or UUIDs that
 * are not in the context are ignored here; M4's structural check reports them.
 */
export function parseCitations(answer: string, refs: readonly ContextRef[]): string[] {
  const byRef = new Map(refs.map((r) => [r.ref, r.id]));
  const known = new Set(refs.map((r) => r.id));
  const out: string[] = [];
  const add = (id: string | undefined) => {
    if (id && known.has(id) && !out.includes(id)) out.push(id);
  };
  const hits: { at: number; ids: string[] }[] = [];
  for (const m of answer.matchAll(REF_RE)) {
    const ids = (m[1] as string).split(",").map((x) => byRef.get(Number(x.trim())) ?? "");
    hits.push({ at: m.index, ids });
  }
  for (const m of answer.matchAll(UUID_IN_TEXT_RE))
    hits.push({ at: m.index, ids: [m[0].toLowerCase()] });
  hits.sort((a, b) => a.at - b.at);
  for (const h of hits) for (const id of h.ids) add(id);
  return out;
}

export const RECALL_SYSTEM_PROMPT = [
  "You answer questions using only the memory notes provided by the user message.",
  "Each note starts with a bracketed number such as [1]. Cite every claim with the number of the note it comes from, like [1] or [2, 3].",
  "If the notes contradict each other, say so and cite both sides.",
  "If the notes do not answer the question, say that the stored memory does not cover it. Do not use outside knowledge.",
  "Be concise.",
].join(" ");

export interface PromptMessage {
  role: "system" | "user";
  content: string;
}

/** Chat messages for synthesis over a built context. */
export function recallMessages(query: string, context: BuiltContext): PromptMessage[] {
  return [
    { role: "system", content: RECALL_SYSTEM_PROMPT },
    { role: "user", content: `Memory notes:\n\n${context.text}\n\nQuestion: ${query}` },
  ];
}

// ---------------------------------------------------------------------------
// M7: interactive decision-tree routing (doc 04 §1.2, doc 02 Table 9, ADR D24)
// ---------------------------------------------------------------------------

/** Default for system_config.branch_ambiguity_margin. */
export const DEFAULT_BRANCH_AMBIGUITY_MARGIN = 0.12;
/** Default for system_config.route_session_ttl_minutes. */
export const DEFAULT_ROUTE_SESSION_TTL_MINUTES = 15;

export interface CandidateBranch {
  /** Target note UUID of this branch. */
  branch_id: string;
  /** Outgoing edge UUID from the hub to this branch. */
  edge_id: string;
  relation_type: string;
  label: string;
  score: number;
}

const MAX_BRANCH_LABEL_CHARS = 80;

/**
 * Deterministic short label for a candidate branch node: uses `summary` when
 * present, otherwise the first sentence (or first ~80 chars) of `content`.
 */
export function branchLabel(content: string, summary: string | null): string {
  const raw = (summary?.trim() || content.trim()).replace(/\s+/g, " ");
  if (!raw) return "Untitled branch";
  const sentEnd = raw.search(/[.!?](?:\s|$)/);
  const first = sentEnd > 0 && sentEnd <= MAX_BRANCH_LABEL_CHARS ? raw.slice(0, sentEnd + 1) : raw;
  return cut(first, MAX_BRANCH_LABEL_CHARS);
}

/**
 * Builds the qualifying question without a model call (CPU budget). Uses the
 * hub note's `routing_prompt` when authored, otherwise lists the branch labels.
 */
export function buildQualifyingQuestion(
  routingPrompt: string | null,
  branches: readonly CandidateBranch[],
): string {
  const custom = routingPrompt?.trim();
  if (custom) return custom;
  const labels = branches.map((b) => `"${b.label}"`);
  if (labels.length === 0) return "Which direction would you like to explore?";
  if (labels.length === 1) return `Do you want to explore ${labels[0]}?`;
  if (labels.length === 2) {
    return `Multiple paths match this topic. Which direction do you want: ${labels[0]} or ${labels[1]}?`;
  }
  const head = labels.slice(0, -1).join(", ");
  const tail = labels[labels.length - 1];
  return `Multiple paths match this topic. Which direction do you want: ${head}, or ${tail}?`;
}

/**
 * Checks whether a sorted (descending by score) list of candidate branches at a
 * hub is ambiguous under `margin`. Returns the confidence delta (top1 - top2,
 * rounded to 4 places) when ambiguous, or null when clear (or < 2 branches).
 * Margin <= 0 disables pausing.
 */
export function detectBranchAmbiguity(
  branches: readonly CandidateBranch[],
  margin = DEFAULT_BRANCH_AMBIGUITY_MARGIN,
): number | null {
  if (margin <= 0 || branches.length < 2) return null;
  const first = branches[0] as CandidateBranch;
  const second = branches[1] as CandidateBranch;
  const delta = Math.round((first.score - second.score) * 10_000) / 10_000;
  return delta < margin ? delta : null;
}

// ---------------------------------------------------------------------------
// ADR-0006 (LFC-1 / LFC-2): low-fidelity index packing, hydration & hints
// ---------------------------------------------------------------------------

export interface IndexNodeStub {
  note_id: string;
  summary: string;
  ring: MemoryRing;
  effective_tier: CriticalityTier;
  depth: number;
  weight: number;
  external_ref_id: string | null;
  source_uri: string | null;
  /** LFC-5: present (true) when the Tier 1 rule rail added this note. */
  rule_rail?: true;
}

export interface IndexEdgeStub {
  edge_id: string;
  source_note_id: string;
  target_note_id: string;
  relation_type: string;
  depth: number;
  weight: number;
}

export interface BuiltIndex {
  nodes: IndexNodeStub[];
  edges: IndexEdgeStub[];
  /** Estimated tokens of the returned compact index stubs + edges. */
  tokens: number;
  /** Notes left out because tokenBudget ran out. */
  omitted: number;
}

/** Token estimate of one compact index node stub. */
function estimateIndexNodeTokens(stub: IndexNodeStub): number {
  const meta = `[${stub.ring}/t${stub.effective_tier}/d${stub.depth}] ${stub.summary}`;
  const refs = [stub.external_ref_id, stub.source_uri].filter(Boolean).join(" ");
  return estimateTokens(refs ? `${meta} (${refs})` : meta) + 4;
}

/**
 * Packs ranked RecallNotes into compact index stubs and traversed edges within
 * `tokenBudget` (ADR-0006 D1). Caller may pass `maskSummary` to run every stub
 * summary through Tier 0 secret/PII masking before returning it.
 */
export function buildIndex(
  notes: readonly RecallNote[],
  tokenBudget: number,
  opts: { maskSummary?: (text: string) => string } = {},
): BuiltIndex {
  const nodes: IndexNodeStub[] = [];
  const edges: IndexEdgeStub[] = [];
  const included = new Set<string>();
  let used = 0;
  let i = 0;

  for (; i < notes.length; i++) {
    const n = notes[i] as RecallNote;
    const rawSummary = noteSummary(n.content, n.summary);
    const summary = opts.maskSummary ? opts.maskSummary(rawSummary) : rawSummary;
    const stub: IndexNodeStub = {
      note_id: n.id,
      summary,
      ring: n.ring,
      effective_tier: n.tier,
      depth: n.depth,
      weight: Math.round(n.weight * 10_000) / 10_000,
      external_ref_id: n.external_ref_id ?? null,
      source_uri: n.source_uri ?? null,
      ...(n.rule_rail ? { rule_rail: true as const } : {}),
    };
    const hasEdge = Boolean(
      n.edge_id && n.parent_id && n.relation_type && included.has(n.parent_id),
    );
    const edgeCost = hasEdge ? 6 : 0;
    const cost = estimateIndexNodeTokens(stub) + edgeCost;
    if (used + cost > tokenBudget) break;
    nodes.push(stub);
    included.add(n.id);
    used += cost;
    if (hasEdge) {
      edges.push({
        edge_id: n.edge_id as string,
        source_note_id: n.parent_id as string,
        target_note_id: n.id,
        relation_type: n.relation_type as string,
        depth: n.depth,
        weight: Math.round(n.weight * 10_000) / 10_000,
      });
    }
  }

  return {
    nodes,
    edges,
    tokens: used,
    omitted: notes.length - i,
  };
}

const EXTERNAL_SOURCE_URI_RE =
  /^(?:https?|mcp|clickup|notion|confluence|process|jira|linear|slack|discord):\/\//i;

/**
 * True when a non-system note carries an upstream external reference id or an
 * external protocol source URI (ADR-0006 D2/D3). Constitution seed URIs
 * (`urn:zettel-gress:...`) and local-only notes return false.
 */
export function hasExternalPointer(
  note: Pick<RecallNote, "external_ref_id" | "source_uri" | "system">,
): boolean {
  if (note.system) return false;
  if (note.external_ref_id && note.external_ref_id.trim().length > 0) return true;
  if (note.source_uri && EXTERNAL_SOURCE_URI_RE.test(note.source_uri.trim())) return true;
  return false;
}

/** Why a hint was chosen (ADR-0006 LFC-4). Deterministic, ordered as listed here. */
export const HYDRATION_REASONS = [
  "procedural_detail_required",
  "contradictions",
  "max_hops",
  "external_pointer",
  "ambiguity",
  "non_core",
  "long_note",
] as const;
export type HydrationReason = (typeof HYDRATION_REASONS)[number];

type HintNote = Pick<
  RecallNote,
  | "id"
  | "content"
  | "summary"
  | "ring"
  | "tier"
  | "depth"
  | "weight"
  | "relation_type"
  | "external_ref_id"
  | "source_uri"
  | "system"
  | "lfc"
>;

export interface HydrationHintInput {
  notes: readonly Omit<HintNote, "id" | "relation_type">[];
  contradictions: number;
  maxDepth: number;
  ambiguous: boolean;
  /** Caller asked for, or the query implies, executing a procedure (LFC-4). */
  proceduralDetailRequired?: boolean;
}

const SUFFICIENT_CONCISE_CONTENT_CHARS = 160;

/**
 * Words that mean "tell me how to do it", not "tell me about it" (LFC-4).
 * Deterministic and English-only; a caller that knows better passes
 * `procedural_detail_required` explicitly.
 */
const PROCEDURAL_INTENT_RE =
  /\b(?:how\s+(?:do|does|can|should|would)\s+(?:i|we|you|one|they)|how\s+to|steps\b|next\s+step|step[-\s]by[-\s]step|procedure|walk\s+(?:me|us)\s+through|what\s+do\s+(?:i|we)\s+do|in\s+what\s+order|checklist|runbook|playbook|instructions?|execute|carry\s+out|go\s+about)\b/i;

/** True when the query asks how to carry something out (LFC-4). */
export function detectProceduralIntent(query: string): boolean {
  return PROCEDURAL_INTENT_RE.test(query);
}

/**
 * True when a projected card cannot stand in for its upstream node: a
 * process/step/exception card under a procedural query, or a non-procedural
 * card whose upstream detail the card left out (ADR-0006 D5, LFC-4).
 */
function projectedNeedsSource(meta: ProjectedCardMeta, proceduralDetailRequired: boolean): boolean {
  if (meta.procedural) return proceduralDetailRequired;
  return meta.lossy;
}

/**
 * `procedural_detail_required` (LFC-4): the caller says so, or the query reads
 * as a request to carry out a procedure AND the context holds at least one
 * procedural projected card. A procedural query over plain local notes stays
 * local: there is nothing upstream to fetch.
 */
export function evaluateProceduralDetailRequired(
  query: string,
  notes: readonly Pick<RecallNote, "lfc" | "system">[],
  explicit?: boolean,
): boolean {
  if (explicit !== undefined) return explicit;
  if (!notes.some((n) => !n.system && n.lfc?.procedural)) return false;
  return detectProceduralIntent(query);
}

/**
 * Deterministic progressive-hydration routing (ADR-0006 D2, refined in LFC-4):
 * - `hydrate_external_source` when procedural detail is required over a
 *   procedural projected card, the subgraph has contradictions, traversal went
 *   3 hops deep and that frontier holds a projected card that cannot stand in
 *   for its source (LFC-5 follow-up a), or a matched note points upstream and cannot stand in for it
 *   (any non-projected external pointer; a lossy non-procedural projected card).
 * - `sufficient_at_index` for an empty result or a clear non-ambiguous `core`
 *   hit (explicit summary, Tier 0/1 rule, or concise body).
 * - `hydrate_local_notes` otherwise (ambiguity, non-core hit, long note). A
 *   complete policy/decision card, or a step card asked about rather than
 *   executed, is answered from its local card (LFC-3 follow-up a).
 */
export function explainHydration(input: HydrationHintInput): {
  hint: HydrationHint;
  reasons: HydrationReason[];
} {
  const procedural = Boolean(input.proceduralDetailRequired);
  const external: HydrationReason[] = [];
  if (procedural && input.notes.some((n) => !n.system && n.lfc?.procedural)) {
    external.push("procedural_detail_required");
  }
  if (input.contradictions > 0) external.push("contradictions");
  // LFC-5 follow-up (a): depth alone is not a reason to go upstream. Only when
  // the depth-3 frontier holds a projected card that cannot stand in for its
  // source is there anything worth fetching. "Cannot stand in" is the same test
  // as `external_pointer` (projectedNeedsSource): a procedural card only when
  // the query needs procedural detail, otherwise a lossy card. Every procedural
  // card is lossy by construction, so a plain lossy/procedural check fired on
  // nearly every walk over a process graph (bench: 18 of 24 queries, unchanged).
  if (
    input.maxDepth >= 3 &&
    input.notes.some(
      (n) => !n.system && n.depth >= 3 && n.lfc && projectedNeedsSource(n.lfc, procedural),
    )
  ) {
    external.push("max_hops");
  }
  if (
    input.notes.some((n) =>
      n.lfc && !n.system ? projectedNeedsSource(n.lfc, procedural) : hasExternalPointer(n),
    )
  ) {
    external.push("external_pointer");
  }
  if (external.length > 0) return { hint: "hydrate_external_source", reasons: external };
  if (input.notes.length === 0) return { hint: "sufficient_at_index", reasons: [] };
  if (input.ambiguous) return { hint: "hydrate_local_notes", reasons: ["ambiguity"] };

  const primary = input.notes.find((n) => !n.system) ?? input.notes[0];
  if (!primary) return { hint: "sufficient_at_index", reasons: [] };
  const hasExplicitSummary = Boolean(primary.summary && primary.summary.trim().length > 0);
  const isConcise = primary.content.trim().length <= SUFFICIENT_CONCISE_CONTENT_CHARS;
  if (primary.ring !== "core") return { hint: "hydrate_local_notes", reasons: ["non_core"] };
  if (hasExplicitSummary || primary.tier <= 1 || isConcise) {
    return { hint: "sufficient_at_index", reasons: [] };
  }
  return { hint: "hydrate_local_notes", reasons: ["long_note"] };
}

/** Hint only; see explainHydration for the reasons. */
export function evaluateHydrationHint(input: HydrationHintInput): HydrationHint {
  return explainHydration(input).hint;
}

/** Upstream nodes fetched per external hydration, at most (ADR-0006 LFC-4 exit: 1 to 2). */
export const MAX_EXTERNAL_TARGETS = 2;

export interface ExternalHydrationTarget {
  note_id: string;
  external_ref_id: string | null;
  source_uri: string | null;
  /** Projected card kind (`process`, `step`, ...) or null for other external notes. */
  kind: string | null;
  procedural: boolean;
  /** Why this node was picked. */
  reason: "procedural_detail_required" | "contradictions" | "external_pointer";
  /** True when zgres can fetch it through a configured federation source (projected cards). */
  federable: boolean;
}

/** Pointer handoff (ADR-0006 D4 mode 1): what the host agent fetches itself. */
export interface ExternalHandoff {
  mode: "pointer";
  reasons: HydrationReason[];
  targets: ExternalHydrationTarget[];
  external_ref_ids: string[];
  source_uris: string[];
  conflict_note_ids: string[];
}

function pointsUpstream(n: Pick<RecallNote, "external_ref_id" | "source_uri" | "system">) {
  return hasExternalPointer(n);
}

/**
 * Picks at most `max` upstream nodes to hydrate, in recall rank order
 * (`notes` is already ranked): for a procedural query the procedural cards
 * first, then pointer-carrying notes on either side of a contradiction, then
 * any remaining note that cannot stand in for its source. Returns null when
 * the hint is not `hydrate_external_source`.
 */
export function buildExternalHandoff(input: {
  notes: readonly HintNote[];
  hint: HydrationHint;
  reasons: readonly HydrationReason[];
  /** Contradiction pairs inside the subgraph, as [source, target] note ids. */
  contradictionPairs?: readonly (readonly [string, string])[];
  proceduralDetailRequired?: boolean;
  max?: number;
}): ExternalHandoff | null {
  if (input.hint !== "hydrate_external_source") return null;
  const max = Math.max(1, Math.min(input.max ?? MAX_EXTERNAL_TARGETS, MAX_EXTERNAL_TARGETS));
  const own = input.notes.filter((n) => !n.system);
  const byId = new Map(own.map((n) => [n.id, n]));

  const conflict = new Set<string>();
  for (const [a, b] of input.contradictionPairs ?? []) {
    if (byId.has(a)) conflict.add(a);
    if (byId.has(b)) conflict.add(b);
  }
  for (const n of own) {
    if (n.relation_type !== "contradicts") continue;
    conflict.add(n.id);
    const parent = (n as RecallNote).parent_id;
    if (parent && byId.has(parent)) conflict.add(parent);
  }
  const conflictNoteIds = own.filter((n) => conflict.has(n.id)).map((n) => n.id);

  const picked: ExternalHydrationTarget[] = [];
  const take = (n: HintNote, reason: ExternalHydrationTarget["reason"]) => {
    if (picked.length >= max || picked.some((p) => p.note_id === n.id)) return;
    if (!pointsUpstream(n)) return;
    picked.push({
      note_id: n.id,
      external_ref_id: n.external_ref_id ?? null,
      source_uri: n.source_uri ?? null,
      kind: n.lfc?.kind ?? null,
      procedural: Boolean(n.lfc?.procedural),
      reason,
      federable: Boolean(n.lfc?.source_id && n.lfc.node_id),
    });
  };
  const procedural = Boolean(input.proceduralDetailRequired);
  if (procedural) for (const n of own) if (n.lfc?.procedural) take(n, "procedural_detail_required");
  for (const id of conflictNoteIds) take(byId.get(id) as HintNote, "contradictions");
  for (const n of own) {
    const needs = n.lfc ? projectedNeedsSource(n.lfc, procedural) : true;
    if (needs) take(n, "external_pointer");
  }

  return {
    mode: "pointer",
    reasons: [...input.reasons],
    targets: picked,
    external_ref_ids: picked.map((t) => t.external_ref_id).filter((x): x is string => Boolean(x)),
    source_uris: picked.map((t) => t.source_uri).filter((x): x is string => Boolean(x)),
    conflict_note_ids: conflictNoteIds,
  };
}

export interface HydratableNote {
  note_id: string;
  content: string;
  summary: string | null;
  ring: MemoryRing;
  effective_tier: CriticalityTier;
  external_ref_id: string | null;
  source_uri: string | null;
  blocked: boolean;
}

export interface PackedHydratedNote extends HydratableNote {
  estimated_tokens: number;
  truncated: boolean;
}

export interface PackedHydration {
  notes: PackedHydratedNote[];
  omitted_note_ids: string[];
  estimated_tokens: number;
  tokens_saved_vs_full: number;
}

/**
 * Packs already-masked notes into `tokenBudget` in caller-requested order
 * (ADR-0006 D1). Reports `estimated_tokens` and `tokens_saved_vs_full` against
 * the uncapped token count of the visible requested notes.
 */
export function packHydratedNotes(
  notes: readonly HydratableNote[],
  tokenBudget: number,
): PackedHydration {
  let fullTokens = 0;
  for (const n of notes) fullTokens += estimateTokens(n.content.trim());

  const packed: PackedHydratedNote[] = [];
  const omitted: string[] = [];
  let used = 0;
  let budgetExhausted = false;

  for (const n of notes) {
    const trimmed = n.content.trim();
    if (budgetExhausted) {
      omitted.push(n.note_id);
      continue;
    }
    const cost = estimateTokens(trimmed);
    if (used + cost <= tokenBudget) {
      packed.push({
        ...n,
        content: trimmed,
        estimated_tokens: cost,
        truncated: false,
      });
      used += cost;
      continue;
    }
    const left = tokenBudget - used;
    if (left >= MIN_PARTIAL_TOKENS) {
      const partial = cut(trimmed, left * 4);
      const partCost = estimateTokens(partial);
      packed.push({
        ...n,
        content: partial,
        estimated_tokens: partCost,
        truncated: true,
      });
      used += partCost;
    } else {
      omitted.push(n.note_id);
    }
    budgetExhausted = true;
  }

  return {
    notes: packed,
    omitted_note_ids: omitted,
    estimated_tokens: used,
    tokens_saved_vs_full: Math.max(0, fullTokens - used),
  };
}
