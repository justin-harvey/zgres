/**
 * Shared domain types for Zettel-Gres. Names follow ADR-0001 D1.
 */

export const NOTE_STATUSES = ["active", "quarantined", "pruned", "superseded"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

export const MEMORY_RINGS = ["core", "connective", "exterior"] as const;
export type MemoryRing = (typeof MEMORY_RINGS)[number];

/** ADR-0001 D2: doc 02 set plus the provisional ingest-time type. */
export const RELATION_TYPES = [
  "extends",
  "contradicts",
  "exemplifies",
  "depends_on",
  "superseded_by",
  "duplicate_of",
  "topical_association",
] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

export type CriticalityTier = 0 | 1 | 2;

export interface TierRule {
  tier: CriticalityTier;
  name: string;
  logicWeight: number;
  isImmutable: boolean;
  /** Per-day exponential decay rate (ADR-0001 D7). */
  decayRate: number;
  requiresHumanApproval: boolean;
}

export const DEFAULT_TIER_RULES: readonly TierRule[] = [
  {
    tier: 0,
    name: "Immutable Axiom",
    logicWeight: 1.0,
    isImmutable: true,
    decayRate: 0,
    requiresHumanApproval: true,
  },
  {
    tier: 1,
    name: "High-Friction Anchor",
    logicWeight: 0.8,
    isImmutable: false,
    decayRate: 0.0005,
    requiresHumanApproval: true,
  },
  {
    tier: 2,
    name: "Malleable Fact",
    logicWeight: 0.4,
    isImmutable: false,
    decayRate: 0.015,
    requiresHumanApproval: false,
  },
];

/** Doc 05 §5 rule expression stored in tags.rule_expression. */
export interface RuleExpression {
  version: number;
  check_type: "regex_deny" | "sql_invariant" | "semantic_veto" | "structural_check";
  scope: "output" | "ingest" | "sleep_cycle" | "db_write";
  pattern?: string;
  predicate?: string;
  severity: "veto" | "friction";
  fallback_instruction: string;
}

/**
 * Defeasible priority from doc 03 §1:
 * Priority(A) = w_logic * conf(A) * exp(-lambda * dt_days)
 */
export function defeasiblePriority(
  logicWeight: number,
  confidence: number,
  decayRate: number,
  ageDays: number,
): number {
  return logicWeight * confidence * Math.exp(-decayRate * Math.max(0, ageDays));
}

/** Doc 03 §3 cited-edge boost: w + 0.05 * (1 - w), capped at 1. */
export function reinforceCited(w: number): number {
  return Math.min(1, w + 0.05 * (1 - w));
}

/** Doc 03 §3 ignored-edge nudge: w - 0.015 * w, floored at 0.05. */
export function nudgeIgnored(w: number): number {
  return Math.max(0.05, w - 0.015 * w);
}

/** Reserved tenant that owns the doc 05 constitution (ADR-0001 D13). */
export const SYSTEM_TENANT_ID = "00000000-0000-0000-0000-000000000000";

/** SQLSTATE raised by every database guardrail (ADR-0001 D4). */
export const GUARDRAIL_SQLSTATE = "ZG000";

/** Message prefixes on guardrail errors; the text after ": " is the reason. */
export const GUARDRAIL_CODES = [
  "ERR-T0-IMMUTABLE",
  "ERR-APPEND-ONLY",
  "ERR-NO-ESCALATION",
  "ERR-GRACE",
  "ERR-LIFECYCLE-EXEMPT",
  "ERR-TENANT",
  "ERR-AUDIT-APPEND-ONLY",
] as const;
export type GuardrailCode = (typeof GUARDRAIL_CODES)[number];

/** Returns the guardrail code of a database error, or undefined if it is not one. */
export function guardrailCode(err: unknown): GuardrailCode | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (code !== GUARDRAIL_SQLSTATE || typeof message !== "string") return undefined;
  return GUARDRAIL_CODES.find((c) => message.startsWith(`${c}:`));
}

// ---------------------------------------------------------------------------
// M2 ingest: 33% likeness gate and ring assignment (doc 02 Query D, doc 03,
// ADR-0001 D14). The SQL function zg_calibrated_likeness mirrors
// calibratedLikeness; db/tests/ingest.test.ts checks they agree.
// ---------------------------------------------------------------------------

/** Raw cosine at or below this maps to zero semantic similarity (doc 02 Query D). */
export const LIKENESS_COSINE_FLOOR = 0.5;
export const LIKENESS_SEMANTIC_WEIGHT = 0.7;
export const LIKENESS_LEXICAL_WEIGHT = 0.3;
/** Default for system_config.core_likeness_threshold. */
export const DEFAULT_CORE_LIKENESS_THRESHOLD = 0.33;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const round = (x: number, places: number) => {
  const f = 10 ** places;
  return Math.round(x * f) / f;
};

/** Cosine rescaled so the [0.5, 1] band maps to [0, 1]. */
export function normalizedSemanticSimilarity(rawCosine: number): number {
  return clamp01((rawCosine - LIKENESS_COSINE_FLOOR) / (1 - LIKENESS_COSINE_FLOOR));
}

/**
 * Calibrated conceptual likeness in [0, 1], rounded to 3 places like Query D's
 * NUMERIC(4,3): 70% normalised semantic similarity + 30% lexical coverage
 * (share of the candidate's lexemes found in the existing note, ADR D14).
 */
export function calibratedLikeness(rawCosine: number, lexicalCoverage: number): number {
  return round(
    LIKENESS_SEMANTIC_WEIGHT * normalizedSemanticSimilarity(rawCosine) +
      LIKENESS_LEXICAL_WEIGHT * clamp01(lexicalCoverage),
    3,
  );
}

/** Weight of a provisional topical_association edge: half the raw cosine, in [0.05, 0.5]. */
export function provisionalEdgeWeight(rawCosine: number): number {
  return round(Math.min(0.5, Math.max(0.05, 0.5 * rawCosine)), 4);
}

export type IngestAction =
  | "persisted_new"
  | "hebbian_reinforce_existing"
  | "persisted_pending_embedding";

export interface GateResult {
  /** Highest calibrated likeness against the tenant's active core notes, 0 if none. */
  maxCoreLikeness: number;
  threshold: number;
}

/**
 * Where a new note lives. No hint means the exterior ring (doc 03
 * perimeter-first placement). Only a core hint is gated: above the threshold
 * the note is diverted to connective and the matched card is reinforced.
 * Before the embedding exists a core candidate waits in connective.
 */
export function assignRing(
  hint: MemoryRing | undefined,
  gate: GateResult | null,
): { ring: MemoryRing; action: IngestAction } {
  if (gate === null) {
    return {
      ring: hint === "core" ? "connective" : (hint ?? "exterior"),
      action: "persisted_pending_embedding",
    };
  }
  if (hint !== "core") return { ring: hint ?? "exterior", action: "persisted_new" };
  return gate.maxCoreLikeness > gate.threshold
    ? { ring: "connective", action: "hebbian_reinforce_existing" }
    : { ring: "core", action: "persisted_new" };
}

export * from "./document-import.ts";
export * from "./governance.ts";
export * from "./projection.ts";
export * from "./projection-example.ts";
export * from "./merkle.ts";
export * from "./observability.ts";
export * from "./recall.ts";
export * from "./token-savings.ts";
