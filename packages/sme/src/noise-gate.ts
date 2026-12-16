/**
 * Flow A passive eavesdropping noise gate (doc 06 §5 Flow A, ADR-0003 D3, D7).
 *
 * Only leadership roles (founder, admin) may passively seed operational
 * perimeter notes; employee and external chatter is dropped here to block
 * prompt injection into organizational memory.
 */
import { type ChannelEvent, normalizeExplicitPriority } from "./contracts.ts";

const TRIVIAL_PHRASES = new Set([
  "ok",
  "okay",
  "k",
  "kk",
  "yes",
  "yep",
  "yeah",
  "no",
  "nope",
  "thanks",
  "thx",
  "ty",
  "thank you",
  "sounds good",
  "lgtm",
  "looks good",
  "got it",
  "cool",
  "nice",
  "great",
  "awesome",
  "agreed",
  "will do",
  "on it",
  "sure",
  "lol",
  "haha",
  "+1",
  "👍",
]);

const OPERATIONAL_KEYWORDS =
  /\b(policy|rule|sop|always|never|must|require[sd]?|approve[sd]?|approval|refund|escalat\w+|cap|limit|deadline|sla|process|procedure|exception|override|blocked|priority|urgent|critical)\b/i;

const HASHTAG_RE = /#([a-z][a-z0-9_-]{1,48})/gi;

export interface PassiveGateResult {
  capture: boolean;
  reason: string;
  extractedTags: string[];
  explicitPriority: 1 | 2 | 3 | 4 | null;
}

/** Evaluates whether a passive_message should enter the Flow A ingest queue. */
export function evaluatePassiveMessage(event: ChannelEvent): PassiveGateResult {
  const explicitPriority = normalizeExplicitPriority(event.artifact_context);

  if (event.event_type !== "passive_message") {
    return { capture: false, reason: "not_passive_message", extractedTags: [], explicitPriority };
  }

  if (event.resolved_role !== "founder" && event.resolved_role !== "admin") {
    return {
      capture: false,
      reason: "non_leadership_role",
      extractedTags: [],
      explicitPriority,
    };
  }

  const trimmed = event.text.trim();
  if (!trimmed) {
    return { capture: false, reason: "empty_text", extractedTags: [], explicitPriority };
  }

  const normalized = trimmed.toLowerCase().replace(/[.!?]+$/g, "");
  if (TRIVIAL_PHRASES.has(normalized)) {
    return {
      capture: false,
      reason: "trivial_acknowledgment",
      extractedTags: [],
      explicitPriority,
    };
  }

  const hasCodeBlock = trimmed.includes("```") || trimmed.includes("`");
  const hasOperationalKeyword = OPERATIONAL_KEYWORDS.test(trimmed);
  const hasWorkflowArtifact = event.artifact_context != null;

  if (trimmed.length < 24 && !hasCodeBlock && !hasOperationalKeyword && !hasWorkflowArtifact) {
    return {
      capture: false,
      reason: "too_short_non_substantive",
      extractedTags: [],
      explicitPriority,
    };
  }

  const tags = new Set<string>([`platform:${event.platform}`]);
  for (const match of trimmed.matchAll(HASHTAG_RE)) {
    const tag = match[1]?.toLowerCase();
    if (tag) tags.add(tag);
  }
  if (event.artifact_context?.list_or_folder) {
    const folderTag = event.artifact_context.list_or_folder
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (folderTag) tags.add(`folder:${folderTag}`);
  }
  if (event.artifact_context?.artifact_type) {
    tags.add(`artifact:${event.artifact_context.artifact_type}`);
  }
  if (event.artifact_context?.custom_fields) {
    for (const [rawKey, rawVal] of Object.entries(event.artifact_context.custom_fields)) {
      if (typeof rawVal !== "string" && typeof rawVal !== "number" && typeof rawVal !== "boolean") {
        continue;
      }
      const key = rawKey
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24);
      const val = String(rawVal)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24);
      if (key && val) tags.add(`cf:${key}:${val}`);
    }
  }
  if (explicitPriority !== null && explicitPriority >= 3) {
    tags.add(explicitPriority === 4 ? "priority:urgent" : "priority:high");
  }

  return {
    capture: true,
    reason: "substantive_leadership_directive",
    extractedTags: [...tags].slice(0, 16),
    explicitPriority,
  };
}
