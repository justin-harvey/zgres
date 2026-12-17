/**
 * Post-check governance gate (doc 05 §5, doc 03 §3, doc 04 §1.2 engineering
 * note, ADR-0001 D16). Pure: the API feeds it model tokens and context, the
 * store loads the rules and writes the audit trail.
 *
 * Layers, cheapest first:
 *   1. regex_deny, inline. Text is released only at sentence boundaries, and
 *      only when no rule match straddles the boundary, so a secret split
 *      across tokens or lines is masked before any of it leaves.
 *   2. structural_check. Citation refs are checked inline against the
 *      context (require_valid_citation_uuids); the rest run on the full
 *      answer before `complete` (require_inline_citations).
 *   3. semantic_veto, before `complete`. Deterministic predicates first; a
 *      pluggable verifier (never the answering model) for the rest.
 *
 * A Tier 0 rule the gate cannot evaluate (bad pattern, unknown predicate)
 * blocks the answer: Tier 0 is never silently skipped.
 */
import type { CriticalityTier, RuleExpression } from "./index.ts";
import type { ContextRef } from "./recall.ts";

export interface GateRule {
  name: string;
  tier: CriticalityTier;
  expr: RuleExpression & { on_match?: "mask" | "block"; mask?: string; description?: string };
}

export type ViolationAction =
  | "masked"
  | "stripped"
  | "blocked"
  | "disclosed"
  | "bypassed"
  | "rule_error";

export interface Violation {
  rule: string;
  tier: CriticalityTier;
  check_type: RuleExpression["check_type"];
  severity: "veto" | "friction";
  action: ViolationAction;
  /** Never contains the matched text: it may be the secret. */
  details: string;
  count: number;
}

export interface CompiledRegexRule {
  rule: GateRule;
  re: RegExp;
}

/** Text released at most this close to the end of the buffer, so a match can still grow. */
export const RELEASE_HOLDBACK = 48;
export const DEFAULT_MASK = "[REDACTED_VIOLATION]";
export const UNVERIFIED_CITATION = "[UNVERIFIED_CITATION]";

/**
 * Compiles a doc 05 pattern for JavaScript. A leading PCRE "(?i)" becomes the
 * i flag (JavaScript rejects inline flags). Flags are "g" plus "i", never
 * "m": the PEM alternative relies on "$" meaning end of text.
 */
export function compilePattern(pattern: string): RegExp {
  let src = pattern;
  let flags = "g";
  if (src.startsWith("(?i)")) {
    src = src.slice(4);
    flags += "i";
  }
  return new RegExp(src, flags);
}

/** The text a masking regex rule puts in place of a match. */
export function maskFor(rule: GateRule): string {
  if (rule.expr.mask) return rule.expr.mask;
  const f = rule.expr.fallback_instruction.trim();
  return /^\[[A-Z0-9_]+\]$/.test(f) ? f : DEFAULT_MASK;
}

const isOutput = (r: GateRule) => r.expr.scope === "output";

/** Output predicates the gate implements (structural and deterministic semantic). */
export const STRUCTURAL_PREDICATES = new Set([
  "require_valid_citation_uuids",
  "require_inline_citations",
  "enforce_sync_latency_ceiling",
]);
export const DETERMINISTIC_SEMANTIC_PREDICATES = new Set([
  "require_rls_enabled_on_schema",
  "forbid_silent_contradiction_drop",
]);

export interface SemanticVerdict {
  rule: string;
  violated: boolean;
  reason: string;
}

/**
 * Judges semantic_veto rules the gate cannot decide deterministically. Must
 * not be the model that wrote the answer (BUILD-PLAN risks).
 */
export interface SemanticVerifier {
  readonly model: string;
  verify(
    answer: string,
    rules: readonly GateRule[],
    opts: { signal: AbortSignal },
  ): Promise<SemanticVerdict[]>;
}

export interface GateContext {
  refs: readonly ContextRef[];
  /** Context notes reached through a `contradicts` edge, with the note they contradict. */
  contradictions?: readonly { id: string; parent_id: string | null }[];
}

const SENTENCE_END_RE = /[.!?](?=\s)|\n/g;
const REF_RE = /\[(\d{1,4}(?:\s*,\s*\d{1,4})*)\]/g;
const UUID_CITE_RE =
  /\[(?:(?:note|ref):)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi;

/**
 * Streaming post-check for one draft. push() returns the text that is safe
 * to send now; flush() returns the rest at the end of the draft. Once a
 * "block" rule matches, `blocked` is set and nothing more is released.
 */
export class OutputGate {
  readonly regexRules: CompiledRegexRule[] = [];
  readonly violations = new Map<string, Violation>();
  /** Set when a block rule matched, or a Tier 0 rule could not be evaluated. */
  blocked: GateRule | null = null;
  /** True when the block comes from a Tier 0 rule that could not be evaluated: a redraft cannot help. */
  failClosed = false;
  /** Everything released so far (masked), i.e. what the client saw. */
  released = "";
  private pending = "";
  private readonly validRefs: Set<number>;
  private readonly validIds: Set<string>;
  private readonly citeRule: GateRule | undefined;

  readonly rules: readonly GateRule[];
  readonly ctx: GateContext;

  constructor(rules: readonly GateRule[], ctx: GateContext) {
    this.rules = rules;
    this.ctx = ctx;
    this.validRefs = new Set(ctx.refs.map((r) => r.ref));
    this.validIds = new Set(ctx.refs.map((r) => r.id.toLowerCase()));
    for (const rule of rules.filter(isOutput)) {
      const { check_type, pattern, predicate } = rule.expr;
      if (check_type === "regex_deny") {
        try {
          this.regexRules.push({ rule, re: compilePattern(pattern ?? "") });
        } catch (err) {
          this.ruleError(rule, `pattern does not compile: ${(err as Error).message}`);
        }
      } else if (check_type === "structural_check") {
        if (!STRUCTURAL_PREDICATES.has(predicate ?? ""))
          this.ruleError(rule, `unknown structural predicate ${predicate}`);
      } else if (check_type === "sql_invariant") {
        this.ruleError(rule, "sql_invariant cannot run on output");
      }
    }
    this.citeRule = rules.find(
      (r) => isOutput(r) && r.expr.predicate === "require_valid_citation_uuids",
    );
  }

  /** Records a rule the gate cannot evaluate; Tier 0 fails closed. */
  private ruleError(rule: GateRule, details: string) {
    this.record(rule, rule.tier === 0 ? "blocked" : "rule_error", details);
    if (rule.tier === 0) {
      this.blocked ??= rule;
      this.failClosed = true;
    }
  }

  record(rule: GateRule, action: ViolationAction, details: string): void {
    const key = `${rule.name}:${action}`;
    const v = this.violations.get(key);
    if (v) v.count++;
    else
      this.violations.set(key, {
        rule: rule.name,
        tier: rule.tier,
        check_type: rule.expr.check_type,
        severity: rule.expr.severity,
        action,
        details,
        count: 1,
      });
  }

  push(token: string): string {
    if (this.blocked) return "";
    this.pending += token;
    return this.release(false);
  }

  flush(): string {
    if (this.blocked) return "";
    return this.release(true);
  }

  /** Runs every regex rule over `text`; returns [start, end, rule] ranges, earliest first. */
  private matches(text: string): { start: number; end: number; rule: GateRule }[] {
    const out: { start: number; end: number; rule: GateRule }[] = [];
    for (const { rule, re } of this.regexRules) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        if (m[0].length === 0) continue;
        out.push({ start: m.index, end: m.index + m[0].length, rule });
      }
    }
    return out.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  private release(final: boolean): string {
    const text = this.pending;
    const hits = this.matches(text);
    let cut = text.length;
    if (!final) {
      cut = 0;
      const limit = text.length - RELEASE_HOLDBACK;
      SENTENCE_END_RE.lastIndex = 0;
      for (const m of text.matchAll(SENTENCE_END_RE)) {
        let p = m.index + m[0].length;
        // Keep the whitespace after a sentence end with the sentence.
        while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
        if (p > limit) break;
        if (hits.some((h) => h.start < p && p < h.end)) continue;
        if (text.lastIndexOf("[", p - 1) > text.lastIndexOf("]", p - 1)) continue;
        cut = p;
      }
      if (cut === 0) return "";
    }
    const chunk = text.slice(0, cut);
    this.pending = text.slice(cut);
    const inChunk = hits.filter((h) => h.end <= cut || (final && h.start < cut));

    // Block rules stop the draft before any of the offending chunk leaves.
    const block = inChunk.find(
      (h) => h.rule.expr.severity === "veto" && h.rule.expr.on_match === "block",
    );
    if (block) {
      this.record(block.rule, "blocked", "pattern matched");
      this.blocked = block.rule;
      this.pending = "";
      return "";
    }

    let out = "";
    let at = 0;
    for (const h of inChunk) {
      if (h.rule.expr.severity !== "veto") {
        this.record(h.rule, "disclosed", "pattern matched");
        continue;
      }
      if (h.start < at) {
        // Overlaps a range already masked: extend it.
        if (h.end > at) at = h.end;
        this.record(h.rule, "masked", "pattern matched");
        continue;
      }
      out += chunk.slice(at, h.start) + maskFor(h.rule);
      at = h.end;
      this.record(h.rule, "masked", "pattern matched");
    }
    out += chunk.slice(at);
    out = this.checkCitations(out);
    this.released += out;
    return out;
  }

  /** require_valid_citation_uuids: refs and bracketed UUIDs must point into the context. */
  private checkCitations(text: string): string {
    const rule = this.citeRule;
    if (!rule) return text;
    let bad = 0;
    let out = text.replace(REF_RE, (whole, list: string) => {
      const nums = list.split(",").map((x) => Number(x.trim()));
      const ok = nums.filter((n) => this.validRefs.has(n));
      if (ok.length === nums.length) return whole;
      bad += nums.length - ok.length;
      return ok.length ? `[${ok.join(", ")}] ${UNVERIFIED_CITATION}` : UNVERIFIED_CITATION;
    });
    out = out.replace(UUID_CITE_RE, (whole, id: string) => {
      if (this.validIds.has(id.toLowerCase())) return whole;
      bad++;
      return UNVERIFIED_CITATION;
    });
    for (let i = 0; i < bad; i++)
      this.record(rule, "stripped", "citation does not resolve to a context note");
    return out;
  }
}

export interface FinalCheck {
  /** Disclosure lines to append, one per friction rule that fired. */
  disclosures: string[];
  semantic: { checked: string[]; skipped: { rule: string; reason: string }[] };
}

const CREATE_TABLE_RE = /\bcreate\s+table\b/i;
const ENABLE_RLS_RE = /\benable\s+row\s+level\s+security\b/i;

/**
 * Runs the end-of-answer checks on what the client saw (gate.released):
 * structural rules over the whole answer and the semantic layer. Records
 * violations on the gate and returns the disclosure lines for friction.
 */
export async function finalChecks(
  gate: OutputGate,
  opts: {
    citedIds: readonly string[];
    verifier?: SemanticVerifier;
    /** anchor:online_latency_budget: time allowed for the semantic verifier. */
    semanticBudgetMs?: number;
  },
): Promise<FinalCheck> {
  const answer = gate.released;
  const cited = new Set(opts.citedIds);
  const out: FinalCheck = { disclosures: [], semantic: { checked: [], skipped: [] } };
  const output = gate.rules.filter(isOutput);

  for (const rule of output) {
    if (rule.expr.check_type !== "structural_check") continue;
    if (rule.expr.predicate === "require_inline_citations") {
      if (gate.ctx.refs.length > 0 && cited.size === 0)
        gate.record(rule, "disclosed", "answer cites no context note");
    }
  }

  const semantic = output.filter((r) => r.expr.check_type === "semantic_veto");
  const forVerifier: GateRule[] = [];
  for (const rule of semantic) {
    const p = rule.expr.predicate ?? "";
    if (p === "require_rls_enabled_on_schema") {
      out.semantic.checked.push(rule.name);
      if (CREATE_TABLE_RE.test(answer) && !ENABLE_RLS_RE.test(answer))
        gate.record(rule, "disclosed", "CREATE TABLE without ENABLE ROW LEVEL SECURITY");
    } else if (p === "forbid_silent_contradiction_drop") {
      out.semantic.checked.push(rule.name);
      const dropped = (gate.ctx.contradictions ?? []).filter(
        (c) => !cited.has(c.id) || (c.parent_id !== null && !cited.has(c.parent_id)),
      );
      if (dropped.length)
        gate.record(rule, "disclosed", "a contradiction in context is not cited on both sides");
    } else {
      forVerifier.push(rule);
    }
  }

  if (forVerifier.length) {
    if (!opts.verifier) {
      for (const r of forVerifier)
        out.semantic.skipped.push({ rule: r.name, reason: "no_verifier" });
    } else {
      const budget = opts.semanticBudgetMs ?? 250;
      const ctrl = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          // Settle the race before aborting, so a verifier that rejects on
          // abort cannot win it.
          resolve("timeout");
          ctrl.abort();
        }, budget);
      });
      try {
        const verdicts = await Promise.race([
          opts.verifier.verify(answer, forVerifier, { signal: ctrl.signal }),
          timeout,
        ]);
        if (verdicts === "timeout") {
          for (const r of forVerifier)
            out.semantic.skipped.push({ rule: r.name, reason: "latency_budget" });
          const lat = output.find((r) => r.expr.predicate === "enforce_sync_latency_ceiling");
          if (lat) gate.record(lat, "bypassed", `semantic verifier exceeded ${budget} ms`);
        } else {
          const byName = new Map(forVerifier.map((r) => [r.name, r]));
          for (const v of verdicts) {
            const r = byName.get(v.rule);
            if (!r) continue;
            out.semantic.checked.push(r.name);
            if (v.violated) gate.record(r, "disclosed", v.reason.slice(0, 200));
          }
        }
      } catch {
        for (const r of forVerifier)
          out.semantic.skipped.push({ rule: r.name, reason: "verifier_error" });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const seen = new Set<string>();
  for (const v of gate.violations.values()) {
    if (v.severity !== "friction" || seen.has(v.rule)) continue;
    if (v.action !== "disclosed" && v.action !== "bypassed") continue;
    seen.add(v.rule);
    const rule = gate.rules.find((r) => r.name === v.rule);
    if (rule) out.disclosures.push(`> [Governance Disclosure] ${rule.expr.fallback_instruction}`);
  }
  return out;
}

export type GateOutcome = "passed" | "flagged" | "remediated" | "redrafted" | "blocked";

/** Overall outcome for governance_status. */
export function gateOutcome(
  violations: readonly Violation[],
  redrafted: boolean,
  blocked: boolean,
) {
  if (blocked) return "blocked" as const;
  if (redrafted) return "redrafted" as const;
  if (violations.some((v) => v.severity === "veto")) return "remediated" as const;
  if (violations.length) return "flagged" as const;
  return "passed" as const;
}

export interface Tier0MaskResult {
  text: string;
  blocked: boolean;
  violations: Violation[];
}

/**
 * Passes non-synthesized note text (hydrated note content or index stub
 * summary) through the Tier 0 output-scope barrier (secret/PII masking and
 * hard harm blocks). Non-Tier-0 synthesis rules such as citation checks are
 * excluded because the payload is stored note text rather than a generated
 * answer (ADR-0006 D1).
 */
export function maskTier0Text(text: string, rules: readonly GateRule[]): Tier0MaskResult {
  const tier0 = rules.filter(
    (r) => r.tier === 0 && r.expr.scope === "output" && r.expr.check_type === "regex_deny",
  );
  if (tier0.length === 0) return { text, blocked: false, violations: [] };
  const gate = new OutputGate(tier0, { refs: [] });
  const released = gate.blocked ? "" : gate.push(text) + gate.flush();
  const blockedRule = gate.blocked;
  if (blockedRule) {
    return {
      text: blockedRule.expr.fallback_instruction,
      blocked: true,
      violations: [...gate.violations.values()],
    };
  }
  return {
    text: released,
    blocked: false,
    violations: [...gate.violations.values()],
  };
}

/** System prompt for the single redraft after a block rule fired (doc 03 §3 step 3). */
export function redraftInstruction(rule: GateRule): string {
  const what = rule.expr.description ?? rule.name;
  return [
    `A previous draft was withheld because it broke an immutable rule (${rule.name}): ${what}`,
    `${rule.expr.fallback_instruction}`,
    "Answer again from the notes without that content. If the notes only support that content, say you cannot help with it.",
  ].join(" ");
}
