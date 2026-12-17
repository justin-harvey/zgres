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

export interface Bounds {
  min: number;
  max: number;
  default: number;
}
export const MAX_HOPS: Bounds = { min: 1, max: 6, default: 3 };
export const MAX_FORKS: Bounds = { min: 1, max: 6, default: 3 };
export const TOKEN_BUDGET: Bounds = { min: 128, max: 16_000, default: 1200 };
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

/**
 * Packs notes into a context block within tokenBudget, in the given order.
 * Every block carries a short numeric citation ref; refs map back to note ids
 * so the model never has to copy a UUID. A note that does not fit is cut if
 * enough budget is left, otherwise it and every later note are omitted.
 */
export function buildContext(notes: readonly RecallNote[], tokenBudget: number): BuiltContext {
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
    const full = `${head}\n${n.content.trim()}`;
    const cost = estimateTokens(full) + Math.ceil(sep / 4);
    if (used + cost <= tokenBudget) {
      blocks.push(full);
      refs.push({ ref, id: n.id });
      used += cost;
      continue;
    }
    const left = tokenBudget - used - estimateTokens(head) - 1 - Math.ceil(sep / 4);
    if (left >= MIN_PARTIAL_TOKENS) {
      const part = `${head}\n${cut(n.content.trim(), left * 4)}`;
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
