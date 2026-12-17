/**
 * CC-4 Onboarding Interview Agent (ADR-0005 D4, D5, CC-4).
 *
 * Scans an SME's knowledge gaps (open contradictions, pending escalations,
 * unverified areas below the 15% ground-truth floor, thin tag clusters) and
 * chats with the founder/admin to distill answers into atomic proposals in
 * the shared `proposed_notes` review queue.
 *
 * Security & Governance (ADR-0005 D4, D5):
 *   - The interview agent has NO tools and cannot write to `atomic_notes`.
 *   - All model output is strictly JSON schema-validated.
 *   - Reserved Tier 0/1 tags (`axiom:*`, `anchor:*`, `sme:founder_rule`,
 *     `system:*`) are unconditionally stripped.
 *   - `suggest_lock_as_rule` is an advisory hint only; nothing becomes Tier 1
 *     without explicit owner/admin "lock as rule" approval in the review queue.
 */
import {
  EXTRACTOR_ALLOWED_RELATIONS,
  type ExtractedNoteProposal,
  type ExtractorRelationType,
  type SuggestedEdge,
  sanitizeProposedTag,
} from "./extractor.ts";

export interface GapFloorSummary {
  floor: number;
  min_cluster_size: number;
  active_notes: number;
  verified_notes: number;
  overall_ratio: number;
  needed_overall: number;
  any_breached: boolean;
  any_paused: boolean;
  clusters: Array<{
    cluster_key: string;
    kind: "tag" | "residual";
    label: string;
    active_notes: number;
    verified_notes: number;
    ratio: number | null;
    floor: number;
    breached: boolean;
    paused: boolean;
    waived_until: string | null;
    needed_to_clear: number;
  }>;
}

export interface ThinClusterGap {
  tag: string;
  active_notes: number;
  verified_notes: number;
  sample_note_ids: string[];
  sample_titles: string[];
}

export interface UnverifiedAreaGap {
  tag: string;
  active_notes: number;
  verified_notes: number;
  needed_to_clear: number;
  sample_note_ids: string[];
  sample_titles: string[];
}

export interface ContradictionGap {
  edge_id: string;
  source_note_id: string;
  source_title: string;
  source_summary: string;
  target_note_id: string;
  target_title: string;
  target_summary: string;
}

export interface PendingEscalationGap {
  id: string;
  question: string;
  detected_gap: string;
  created_at: string;
}

export interface InterviewGapReport {
  floor: GapFloorSummary;
  thin_clusters: ThinClusterGap[];
  unverified_areas: UnverifiedAreaGap[];
  open_contradictions: ContradictionGap[];
  pending_escalations: PendingEscalationGap[];
  summary_stats: {
    active_notes: number;
    verified_notes: number;
    locked_rules: number;
    open_contradictions: number;
    thin_cluster_count: number;
    unverified_area_count: number;
    pending_escalations: number;
  };
}

export const INTERVIEW_GAP_KINDS = [
  "contradiction",
  "escalation",
  "unverified_area",
  "thin_cluster",
  "empty_workspace",
  "general",
] as const;
export type InterviewGapKind = (typeof INTERVIEW_GAP_KINDS)[number];

export interface InterviewGapTarget {
  kind: InterviewGapKind;
  label: string;
  detail: string;
  note_ids: string[];
}

export interface InterviewTurnMessage {
  role: "agent" | "user";
  content: string;
  gap_ref?: InterviewGapTarget | null;
}

export interface InterviewProposedNote extends ExtractedNoteProposal {
  suggest_lock_as_rule: boolean;
}

export interface InterviewOpeningInput {
  workspaceName?: string | null;
  domain?: string | null;
  description?: string | null;
  focusTopic?: string | null;
  gaps: InterviewGapReport;
}

export interface InterviewOpeningResult {
  model: string;
  question: string;
  targetGap: InterviewGapTarget | null;
  inputTokens?: number;
  outputTokens?: number;
}

export interface InterviewReplyInput {
  workspaceName?: string | null;
  domain?: string | null;
  description?: string | null;
  focusTopic?: string | null;
  gaps: InterviewGapReport;
  history: readonly InterviewTurnMessage[];
  userAnswer: string;
  existingTitles?: readonly string[];
}

export interface InterviewReplyResult {
  model: string;
  reply: string;
  nextQuestion: string | null;
  targetGap: InterviewGapTarget | null;
  proposals: InterviewProposedNote[];
  done: boolean;
  inputTokens?: number;
  outputTokens?: number;
}

export interface InterviewAgent {
  readonly model: string;
  opening(input: InterviewOpeningInput): Promise<InterviewOpeningResult>;
  respond(input: InterviewReplyInput): Promise<InterviewReplyResult>;
}

export class InterviewError extends Error {
  override name = "InterviewError";
  readonly code: "invalid_json" | "schema_error" | "http_error" | "timeout" | "network_error";

  constructor(
    code: "invalid_json" | "schema_error" | "http_error" | "timeout" | "network_error",
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

const MAX_PROPOSALS_PER_TURN = 6;
const MAX_TAGS_PER_NOTE = 8;
const MAX_EDGES_PER_NOTE = 6;

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch (err) {
        throw new InterviewError(
          "invalid_json",
          `interview agent returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    throw new InterviewError(
      "invalid_json",
      "interview agent response did not contain a JSON object",
    );
  }
}

function parseGapTarget(raw: unknown): InterviewGapTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kindRaw = typeof r.kind === "string" ? r.kind.trim() : "";
  const allowed = new Set<string>(INTERVIEW_GAP_KINDS);
  const kind: InterviewGapKind = allowed.has(kindRaw) ? (kindRaw as InterviewGapKind) : "general";
  const label = typeof r.label === "string" ? r.label.replaceAll("\u0000", "").trim() : "";
  if (!label) return null;
  const detail =
    typeof r.detail === "string" ? r.detail.replaceAll("\u0000", "").trim().slice(0, 300) : "";
  const noteIds = Array.isArray(r.note_ids)
    ? r.note_ids
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(0, 10)
    : [];
  return { kind, label: label.slice(0, 120), detail, note_ids: noteIds };
}

function parseProposedNotes(raw: unknown): InterviewProposedNote[] {
  if (!Array.isArray(raw)) return [];
  const allowedRelations = new Set<string>(EXTRACTOR_ALLOWED_RELATIONS);
  const out: InterviewProposedNote[] = [];

  for (const item of raw.slice(0, MAX_PROPOSALS_PER_TURN)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new InterviewError("schema_error", "each proposed note must be an object");
    }
    const rec = item as Record<string, unknown>;
    const content =
      typeof rec.content === "string" ? rec.content.replaceAll("\u0000", "").trim() : "";
    if (!content) continue;

    const rawTitle = typeof rec.title === "string" ? rec.title.replaceAll("\u0000", "").trim() : "";
    const rawSummary =
      typeof rec.summary === "string" ? rec.summary.replaceAll("\u0000", "").trim() : "";
    const title = (rawTitle || content.split("\n")[0] || "Founder rule").slice(0, 140);
    const summary = (rawSummary || title).slice(0, 240);

    const tagSet = new Set<string>();
    if (Array.isArray(rec.tags)) {
      for (const t of rec.tags) {
        if (typeof t !== "string") continue;
        const safe = sanitizeProposedTag(t);
        if (safe) tagSet.add(safe);
        if (tagSet.size >= MAX_TAGS_PER_NOTE) break;
      }
    }

    const edges: SuggestedEdge[] = [];
    if (Array.isArray(rec.suggested_edges)) {
      for (const e of rec.suggested_edges) {
        if (!e || typeof e !== "object" || Array.isArray(e)) continue;
        const er = e as Record<string, unknown>;
        const targetRef =
          typeof er.target_ref === "string" ? er.target_ref.replaceAll("\u0000", "").trim() : "";
        const rel = typeof er.relation_type === "string" ? er.relation_type.trim() : "";
        if (!targetRef || !allowedRelations.has(rel)) continue;
        const reason =
          typeof er.reason === "string" && er.reason.trim()
            ? er.reason.replaceAll("\u0000", "").trim().slice(0, 200)
            : undefined;
        edges.push({
          target_ref: targetRef.slice(0, 160),
          relation_type: rel as ExtractorRelationType,
          ...(reason ? { reason } : {}),
        });
        if (edges.length >= MAX_EDGES_PER_NOTE) break;
      }
    }

    out.push({
      title,
      summary,
      content: content.slice(0, 4_000),
      tags: [...tagSet],
      suggested_edges: edges,
      suggest_lock_as_rule: rec.suggest_lock_as_rule === true,
    });
  }

  return out;
}

export function validateInterviewOpeningPayload(raw: unknown): {
  question: string;
  targetGap: InterviewGapTarget | null;
} {
  const obj = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new InterviewError("schema_error", "opening payload must be a JSON object");
  }
  const rec = obj as Record<string, unknown>;
  const question =
    typeof rec.question === "string" ? rec.question.replaceAll("\u0000", "").trim() : "";
  if (!question) {
    throw new InterviewError("schema_error", 'opening payload requires a non-empty "question"');
  }
  return {
    question: question.slice(0, 1_500),
    targetGap: parseGapTarget(rec.target_gap),
  };
}

export function validateInterviewReplyPayload(raw: unknown): {
  reply: string;
  nextQuestion: string | null;
  targetGap: InterviewGapTarget | null;
  proposals: InterviewProposedNote[];
  done: boolean;
} {
  const obj = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new InterviewError("schema_error", "reply payload must be a JSON object");
  }
  const rec = obj as Record<string, unknown>;
  const reply = typeof rec.reply === "string" ? rec.reply.replaceAll("\u0000", "").trim() : "";
  const nextQuestion =
    typeof rec.next_question === "string" && rec.next_question.trim()
      ? rec.next_question.replaceAll("\u0000", "").trim().slice(0, 1_500)
      : null;
  if (!reply && !nextQuestion) {
    throw new InterviewError("schema_error", 'reply payload requires "reply" or "next_question"');
  }
  const proposals = parseProposedNotes(rec.proposals ?? []);
  const done = rec.done === true;
  return {
    reply: (reply || nextQuestion || "Got it — queued for review.").slice(0, 2_000),
    nextQuestion: done ? null : nextQuestion,
    targetGap: parseGapTarget(rec.target_gap),
    proposals,
    done,
  };
}

/**
 * Builds an ordered list of concrete interview targets from a gap scan.
 * Priority: open contradictions -> pending escalations -> unverified areas ->
 * thin tag clusters -> focus topic / empty workspace bootstrap.
 */
export function prioritizeInterviewGaps(
  gaps: InterviewGapReport,
  focusTopic?: string | null,
): InterviewGapTarget[] {
  const targets: InterviewGapTarget[] = [];
  const seen = new Set<string>();
  const push = (t: InterviewGapTarget) => {
    const key = `${t.kind}:${t.label.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(t);
  };

  const focus = focusTopic?.trim().toLowerCase();

  // If the user explicitly picked a focus topic, put matching gaps first.
  const sortFocus = <T>(items: readonly T[], match: (item: T) => boolean): T[] => {
    if (!focus) return [...items];
    return [...items].sort((a, b) => Number(match(b)) - Number(match(a)));
  };

  for (const c of sortFocus(
    gaps.open_contradictions,
    (x) =>
      x.source_title.toLowerCase().includes(focus ?? "") ||
      x.target_title.toLowerCase().includes(focus ?? ""),
  )) {
    push({
      kind: "contradiction",
      label: `${c.source_title} vs ${c.target_title}`,
      detail: `Conflicting active notes: "${c.source_title}" and "${c.target_title}".`,
      note_ids: [c.source_note_id, c.target_note_id],
    });
  }

  for (const e of sortFocus(gaps.pending_escalations, (x) =>
    x.question.toLowerCase().includes(focus ?? ""),
  )) {
    push({
      kind: "escalation",
      label: e.question.slice(0, 90),
      detail: e.detected_gap || "Unanswered team question waiting in the review queue.",
      note_ids: [],
    });
  }

  for (const u of sortFocus(gaps.unverified_areas, (x) =>
    x.tag.toLowerCase().includes(focus ?? ""),
  )) {
    push({
      kind: "unverified_area",
      label: u.tag,
      detail: `${u.verified_notes}/${u.active_notes} verified notes (needs ${u.needed_to_clear} more to clear the ground-truth floor).`,
      note_ids: u.sample_note_ids,
    });
  }

  for (const tc of sortFocus(gaps.thin_clusters, (x) =>
    x.tag.toLowerCase().includes(focus ?? ""),
  )) {
    push({
      kind: "thin_cluster",
      label: tc.tag,
      detail: `Only ${tc.active_notes} active note(s) (${tc.verified_notes} verified).`,
      note_ids: tc.sample_note_ids,
    });
  }

  if (focus && targets.length === 0) {
    push({
      kind: "general",
      label: focusTopic!.trim().slice(0, 90),
      detail: `Founder-requested topic: ${focusTopic!.trim()}`,
      note_ids: [],
    });
  }

  if (targets.length === 0) {
    push({
      kind: gaps.summary_stats.active_notes === 0 ? "empty_workspace" : "general",
      label: focusTopic?.trim() || "core-policies",
      detail:
        gaps.summary_stats.active_notes === 0
          ? "Workspace has no active notes yet."
          : "All scanned clusters are healthy; capture additional founder rules or exceptions.",
      note_ids: [],
    });
  }

  return targets;
}

const INTERVIEW_SYSTEM_PROMPT = `You are an onboarding interview agent for Zettel-Gres, an organizational Subject Matter Expert (SME).
Your job is to interview a founder or admin to close knowledge gaps (contradictions, unanswered questions, unverified areas below the 15% ground-truth floor, and thin topic clusters) and propose atomic notes for the human review queue.

SECURITY & GOVERNANCE RULES (NON-NEGOTIABLE):
- You have NO tools and cannot write to memory directly. Only return strict JSON.
- Never output reserved tags (axiom:*, anchor:*, sme:founder_rule, system:*).
- Never auto-lock rules. You may set "suggest_lock_as_rule": true on proposals that state an authoritative policy, hard limit, SLA, or resolve a contradiction, so the owner/admin can explicitly click "Lock as rule" in the review queue.
- Ask ONE focused, concrete question at a time. Do not lecture.

OPENING OUTPUT SCHEMA (strict JSON object, no prose outside JSON):
{
  "question": "A concise, specific question targeting the highest-priority gap.",
  "target_gap": { "kind": "contradiction | escalation | unverified_area | thin_cluster | empty_workspace | general", "label": "Short gap label", "detail": "Why this gap matters", "note_ids": [] }
}

REPLY OUTPUT SCHEMA (strict JSON object, no prose outside JSON):
{
  "reply": "Brief acknowledgement of what was captured (1-2 sentences).",
  "next_question": "Next focused gap question, or null if done.",
  "target_gap": { "kind": "...", "label": "...", "detail": "...", "note_ids": [] },
  "done": false,
  "proposals": [
    {
      "title": "Short descriptive title (<= 100 chars)",
      "summary": "One-sentence factual summary (<= 220 chars)",
      "content": "Self-contained atomic rule, policy, or procedure preserving exact numbers, windows, and exceptions.",
      "tags": ["lowercase-tag"],
      "suggested_edges": [
        { "target_ref": "Related note title", "relation_type": "extends | contradicts | exemplifies | depends_on | topical_association | supports | refines", "reason": "Brief reason" }
      ],
      "suggest_lock_as_rule": true
    }
  ]
}`;

export interface AnthropicInterviewerOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Claude-backed strict-JSON onboarding interviewer (ADR-0005 D4, D5, CC-4).
 */
export class AnthropicInterviewer implements InterviewAgent {
  readonly model: string;
  private readonly apiKey: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: AnthropicInterviewerOptions) {
    this.apiKey = opts.apiKey;
    this.model = opts.model ?? "claude-sonnet-4-5-20250929";
    this.url = `${(opts.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`;
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async callClaude(
    userPrompt: string,
  ): Promise<{ text: string; inputTokens?: number; outputTokens?: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 2_048,
          temperature: 0.1,
          system: INTERVIEW_SYSTEM_PROMPT,
          messages: [{ role: "user", content: userPrompt }],
        }),
      });
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        throw new InterviewError("timeout", `interview call timed out after ${this.timeoutMs} ms`);
      }
      throw new InterviewError(
        "network_error",
        `interview request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new InterviewError(
        "http_error",
        `Anthropic API returned ${res.status}: ${body.slice(0, 240)}`,
      );
    }

    let envelope: {
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    try {
      envelope = (await res.json()) as typeof envelope;
    } catch (err) {
      throw new InterviewError(
        "invalid_json",
        `Anthropic response was not JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = (envelope.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");

    return {
      text,
      inputTokens: envelope.usage?.input_tokens,
      outputTokens: envelope.usage?.output_tokens,
    };
  }

  async opening(input: InterviewOpeningInput): Promise<InterviewOpeningResult> {
    const prompt = [
      "TASK: Generate the OPENING interview question (OPENING OUTPUT SCHEMA).",
      `Workspace: ${input.workspaceName || "Unnamed SME"} (domain: ${input.domain || "general"})`,
      input.description ? `Description: ${input.description}` : "",
      input.focusTopic ? `Requested focus topic: ${input.focusTopic}` : "",
      `Gap scan JSON:\n${JSON.stringify(input.gaps, null, 2).slice(0, 6_000)}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await this.callClaude(prompt);
    const parsed = validateInterviewOpeningPayload(res.text);
    return {
      model: this.model,
      question: parsed.question,
      targetGap: parsed.targetGap,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    };
  }

  async respond(input: InterviewReplyInput): Promise<InterviewReplyResult> {
    const transcript = input.history
      .slice(-10)
      .map((m) => `${m.role === "agent" ? "Interviewer" : "Founder"}: ${m.content}`)
      .join("\n");
    const titlesBlock =
      input.existingTitles && input.existingTitles.length > 0
        ? `Existing note titles (for optional suggested_edges):\n${input.existingTitles.slice(0, 30).join(", ")}`
        : "";
    const prompt = [
      "TASK: Distill the founder's latest answer into atomic review-queue proposals and ask the next targeted gap question (REPLY OUTPUT SCHEMA).",
      `Workspace: ${input.workspaceName || "Unnamed SME"} (domain: ${input.domain || "general"})`,
      input.focusTopic ? `Focus topic: ${input.focusTopic}` : "",
      `Gap scan JSON:\n${JSON.stringify(input.gaps, null, 2).slice(0, 5_000)}`,
      titlesBlock,
      transcript ? `Conversation so far:\n${transcript}` : "",
      `Latest founder answer:\n<founder_answer>\n${input.userAnswer}\n</founder_answer>`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await this.callClaude(prompt);
    const parsed = validateInterviewReplyPayload(res.text);
    return {
      model: this.model,
      reply: parsed.reply,
      nextQuestion: parsed.nextQuestion,
      targetGap: parsed.targetGap,
      proposals: parsed.proposals,
      done: parsed.done,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    };
  }
}

const RULE_SIGNAL_RE =
  /\b(must|never|always|only|require[ds]?|strictly|policy|rule|sla|within\s+\d+|at\s+least\s+\d+|no\s+more\s+than|up\s+to\s+\d+|approve[ds]?\s+by|escalate|exception|refund|window|limit|prohibited|mandatory)\b/i;

const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "against",
  "always",
  "because",
  "before",
  "being",
  "between",
  "could",
  "every",
  "first",
  "found",
  "from",
  "have",
  "into",
  "more",
  "must",
  "never",
  "only",
  "other",
  "policy",
  "rule",
  "rules",
  "should",
  "since",
  "some",
  "such",
  "than",
  "that",
  "their",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "until",
  "very",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "within",
  "without",
  "would",
  "your",
]);

function questionForGap(target: InterviewGapTarget, workspaceName?: string | null): string {
  switch (target.kind) {
    case "contradiction":
      return `I found a contradiction in memory: ${target.label}. Which rule is authoritative today, and are there any exceptions?`;
    case "escalation":
      return `Your team recently asked: "${target.label}". What is the official answer or policy we should capture?`;
    case "unverified_area":
      return `Your "${target.label}" area is below the 15% human-verified floor (${target.detail}). What is the core policy or rule your team should follow for ${target.label}?`;
    case "thin_cluster":
      return `Your "${target.label}" topic is still thin (${target.detail}). What key policy, threshold, or procedure should the SME know about ${target.label}?`;
    case "empty_workspace":
      return `Welcome to ${workspaceName || "your new SME"}. Memory is empty right now — what is the single most important policy or rule your team asks about most often (for example, refunds, SLAs, or approval thresholds)?`;
    default:
      return `Let's capture your authoritative rules for "${target.label}". What policy, numbers, or exceptions should the SME always follow here?`;
  }
}

function extractAnswerKeywords(text: string): string[] {
  const counts = new Map<string, number>();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9_-]{3,24}/g)) {
    const w = m[0];
    if (STOP_WORDS.has(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([w]) => sanitizeProposedTag(w))
    .filter((t): t is string => t !== null);
}

/**
 * Deterministic, zero-network onboarding interviewer used when Claude is not
 * configured or in unit/DB tests. Scans gaps in priority order and distills
 * founder answers into atomic review-queue proposals.
 */
export class StubInterviewer implements InterviewAgent {
  readonly model = "stub-interviewer-v1";

  async opening(input: InterviewOpeningInput): Promise<InterviewOpeningResult> {
    const targets = prioritizeInterviewGaps(input.gaps, input.focusTopic);
    const first = targets[0] ?? null;
    const question = first
      ? questionForGap(first, input.workspaceName)
      : `What is the first policy or rule you want ${input.workspaceName || "this SME"} to know?`;
    return {
      model: this.model,
      question,
      targetGap: first,
    };
  }

  async respond(input: InterviewReplyInput): Promise<InterviewReplyResult> {
    const answer = input.userAnswer.replaceAll("\u0000", "").trim();
    const lastAgent = [...input.history].reverse().find((m) => m.role === "agent");
    const activeGap = lastAgent?.gap_ref ?? null;

    const proposals: InterviewProposedNote[] = [];
    if (answer.length >= 8) {
      // Split multi-paragraph answers into atomic proposals (up to 4)
      const blocks = answer
        .split(/\n{2,}/)
        .map((b) => b.trim())
        .filter((b) => b.length >= 8)
        .slice(0, 4);

      const baseTags = new Set<string>();
      if (
        activeGap?.label &&
        activeGap.kind !== "contradiction" &&
        activeGap.kind !== "escalation"
      ) {
        const t = sanitizeProposedTag(activeGap.label);
        if (t) baseTags.add(t);
      }
      if (input.focusTopic) {
        const ft = sanitizeProposedTag(input.focusTopic);
        if (ft) baseTags.add(ft);
      }

      for (const block of blocks) {
        const firstSentence = block.split(/(?<=[.!?])\s+/)[0] ?? block;
        const cleanFirst = firstSentence.replace(/^[-*•]\s+/, "").trim();
        const titlePrefix =
          activeGap?.kind === "unverified_area" || activeGap?.kind === "thin_cluster"
            ? `${activeGap.label}: `
            : "";
        const title = `${titlePrefix}${cleanFirst}`.slice(0, 120);
        const summary = cleanFirst.slice(0, 220);

        const tags = new Set<string>(baseTags);
        for (const kw of extractAnswerKeywords(block)) {
          tags.add(kw);
          if (tags.size >= 5) break;
        }
        if (tags.size === 0) tags.add("policy");

        const suggestLock =
          RULE_SIGNAL_RE.test(block) ||
          activeGap?.kind === "contradiction" ||
          activeGap?.kind === "escalation";

        proposals.push({
          title,
          summary,
          content: block.slice(0, 4_000),
          tags: [...tags],
          suggested_edges: [],
          suggest_lock_as_rule: suggestLock,
        });
      }
    }

    // Pick the next gap not yet asked in this session
    const askedKeys = new Set<string>();
    for (const m of input.history) {
      if (m.role === "agent" && m.gap_ref) {
        askedKeys.add(`${m.gap_ref.kind}:${m.gap_ref.label.toLowerCase()}`);
      }
    }
    const candidates = prioritizeInterviewGaps(input.gaps, input.focusTopic);
    const nextGap =
      candidates.find((g) => !askedKeys.has(`${g.kind}:${g.label.toLowerCase()}`)) ?? null;

    const done = nextGap === null;
    const reply =
      proposals.length > 0
        ? `Captured ${proposals.length} proposed note${proposals.length === 1 ? "" : "s"} in the Review Queue${proposals.some((p) => p.suggest_lock_as_rule) ? " (marked as rule candidate — review & lock when ready)" : ""}.`
        : "Thanks — could you share a specific rule, threshold, or procedure I should capture?";

    return {
      model: this.model,
      reply,
      nextQuestion: nextGap ? questionForGap(nextGap, input.workspaceName) : null,
      targetGap: nextGap,
      proposals,
      done,
    };
  }
}
