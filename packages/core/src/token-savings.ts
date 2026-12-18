/**
 * LFC-5 scoring helpers (ADR-0006 LFC-5): token distributions, reduction
 * against a baseline, and Tier 1 rule accuracy. Pure and deterministic, shared
 * by `bench/token-savings.ts` and its unit tests.
 */
import { estimateTokens } from "./recall.ts";

/** Nearest-rank percentile, the same rule as Postgres percentile_disc. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  if (!(p >= 0 && p <= 1)) throw new RangeError("p must be in [0, 1]");
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(p * s.length) - 1);
  return s[idx] as number;
}

export interface Distribution {
  n: number;
  p50: number | null;
  p95: number | null;
  mean: number | null;
  total: number;
}

export function distribution(xs: readonly number[]): Distribution {
  const total = xs.reduce((a, b) => a + b, 0);
  return {
    n: xs.length,
    p50: percentile(xs, 0.5),
    p95: percentile(xs, 0.95),
    mean: xs.length ? Math.round((total / xs.length) * 10) / 10 : null,
    total,
  };
}

/** 1 - candidate / baseline over totals (0 when the baseline is empty). */
export function reduction(baselineTotal: number, candidateTotal: number): number {
  if (baselineTotal <= 0) return 0;
  return Math.round((1 - candidateTotal / baselineTotal) * 10_000) / 10_000;
}

/** Token cost of what an agent actually reads: the JSON it is handed. */
export function wireTokens(payload: unknown): number {
  if (payload === undefined || payload === null) return 0;
  return estimateTokens(typeof payload === "string" ? payload : JSON.stringify(payload));
}

export interface RuleCase {
  /** Tier 1 rule keys that apply to the query (may be empty). */
  expected: readonly string[];
  /** Tier 1 rule keys the method put in front of the model. */
  delivered: readonly string[];
}

export interface RuleScore {
  /** Queries with at least one applicable rule. */
  rule_queries: number;
  /** Share of rule queries where every applicable rule was delivered. */
  accuracy: number | null;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

/**
 * Tier 1 rule accuracy. `accuracy` is per query (all applicable rules reached
 * the model, the regression gate); precision / recall / F1 are over
 * (query, rule) pairs, so delivering every rule on every turn costs precision.
 */
export function scoreRules(cases: readonly RuleCase[]): RuleScore {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let ruleQueries = 0;
  let allHit = 0;
  for (const c of cases) {
    const exp = new Set(c.expected);
    const del = new Set(c.delivered);
    for (const r of del) {
      if (exp.has(r)) tp += 1;
      else fp += 1;
    }
    let missed = 0;
    for (const r of exp) if (!del.has(r)) missed += 1;
    fn += missed;
    if (exp.size > 0) {
      ruleQueries += 1;
      if (missed === 0) allHit += 1;
    }
  }
  const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : null;
  return {
    rule_queries: ruleQueries,
    accuracy: ruleQueries > 0 ? r4(allHit / ruleQueries) : null,
    precision: precision === null ? null : r4(precision),
    recall: recall === null ? null : r4(recall),
    f1: f1 === null ? null : r4(f1),
  };
}

/** LFC-5 exit targets (ADR-0006 LFC-5). */
export const TOKEN_SAVINGS_TARGETS = {
  /** Input-token reduction on the mixed workload against raw graph prompting. */
  minReduction: 0.6,
  /** Largest allowed drop in Tier 1 rule accuracy against that baseline. */
  maxRuleAccuracyRegression: 0.01,
} as const;
