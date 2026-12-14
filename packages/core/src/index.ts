/**
 * Shared domain types for Zettel-Gress. Names follow ADR-0001 D1.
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
