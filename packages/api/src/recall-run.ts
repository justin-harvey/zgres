/**
 * The recall pipeline (doc 04 §1.3, doc 03 §3), transport-neutral. The REST
 * route streams its events as SSE; the MCP tool (M6) collects them into one
 * result. Both run exactly this code, so the post-check gate, friction flags,
 * touch events and audit rows behave the same whichever door a caller uses.
 *
 * Events, in order: traversal_trace, delta*, governance_status (redraft and
 * blocked phases, then final), error (synthesis failure only), complete.
 */
import { randomUUID } from "node:crypto";
import {
  buildContext,
  type FinalCheck,
  finalChecks,
  type GateRule,
  gateOutcome,
  OutputGate,
  parseCitations,
  recallMessages,
  redraftInstruction,
} from "@zgres/core";
import { StubChat } from "@zgres/llm";
import { type FrictionFlag, finishRecall, openTouch, recall } from "@zgres/store";
import type { Caller } from "./auth.ts";
import type { RecallRequest, ServerDeps } from "./server.ts";

export const NO_CONTEXT_ANSWER = "The stored memory does not cover this question.";

export type RecallFinish =
  | "stop"
  | "no_context"
  | "client_closed"
  | "synthesis_error"
  | "governance_blocked";

export interface RecallSink {
  /** Called once, after retrieval succeeded and before the first event. */
  open(): void;
  send(event: string, data: unknown): void;
}

export interface RecallLog {
  error(obj: unknown, msg: string): void;
}

/** Thrown when retrieval fails before any event was sent (REST answers 503). */
export class RecallUnavailable extends Error {
  constructor(cause: unknown) {
    super("recall_unavailable", { cause });
  }
}

export type RecallDeps = Pick<
  ServerDeps,
  | "tx"
  | "embedder"
  | "chat"
  | "maxAnswerTokens"
  | "dbRole"
  | "verifier"
  | "semanticBudgetMs"
  | "publishTouches"
  | "readOnly"
>;

/**
 * Runs one recall for `caller`. `signal` aborts synthesis when the client goes
 * away (finish_reason client_closed). Throws RecallUnavailable only before
 * `sink.open()`; after that every failure is reported through events.
 */
export async function runRecall(
  deps: RecallDeps,
  caller: Caller,
  body: RecallRequest,
  sink: RecallSink,
  signal: AbortSignal,
  log: RecallLog,
): Promise<void> {
  const chat = deps.chat ?? new StubChat();
  const maxAnswerTokens = deps.maxAnswerTokens ?? 512;
  // Read-only (the public demo): no touch events, friction flags or audit
  // rows; the answer is the same, nothing is recorded.
  const readOnly = deps.readOnly ?? false;
  const publishTouches = !readOnly && (deps.publishTouches ?? true);
  const t0 = performance.now();

  let found: Awaited<ReturnType<typeof recall>>;
  try {
    found = await recall(
      { tx: deps.tx, embedder: deps.embedder },
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      { query: body.query, maxHops: body.max_hops, maxForks: body.max_forks },
    );
  } catch (err) {
    throw new RecallUnavailable(err);
  }
  const context = buildContext(found.notes, body.token_budget);
  const contextIds = context.refs.map((r) => r.id);

  sink.open();
  const send = sink.send;

  send("traversal_trace", {
    ...found.trace,
    context_notes: context.refs.length,
    context_tokens: context.tokens,
    omitted_notes: context.omitted,
    ...(body.interactive ? { interactive: "unavailable" } : {}),
  });

  const recallId = randomUUID();
  const ctxNotes = found.notes.filter((n) => contextIds.includes(n.id));
  const inContext = new Set(contextIds);
  const contradictions = ctxNotes
    .filter((n) => n.relation_type === "contradicts")
    .map((n) => ({
      id: n.id,
      parent_id: n.parent_id && inContext.has(n.parent_id) ? n.parent_id : null,
    }));
  const gateCtx = { refs: context.refs, contradictions };
  const ownNote = ctxNotes.find((n) => !n.system);
  const ctxEdges = ctxNotes.filter((n) => n.edge_id && !n.system);
  const txCtx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };

  // Touch event (doc 03 §3): published once the first chunk is out, off the
  // streaming path, then finalised with the cited ids at the end.
  let touch: Promise<string | null> | null = null;
  const openTouchOnce = () => {
    if (touch || !ownNote || !publishTouches) return;
    touch = openTouch(deps.tx, txCtx, ownNote.id, {
      state: "open",
      recall_id: recallId,
      retrieved_node_ids: contextIds,
      edge_ids: ctxEdges.map((n) => n.edge_id as string),
    }).catch((err) => {
      log.error({ err }, "touch publish failed");
      return null;
    });
  };

  let ttftMs: number | null = null;
  let modelTtftMs: number | null = null;
  const emit = (text: string) => {
    if (!text) return;
    ttftMs ??= performance.now() - t0;
    send("delta", { token: text });
    openTouchOnce();
  };

  type DraftEnd = "stop" | "client_closed" | "synthesis_error" | "blocked";
  const runDraft = async (
    gate: OutputGate,
    source: (signal: AbortSignal) => AsyncIterable<string>,
  ): Promise<DraftEnd> => {
    const draft = new AbortController();
    const onClose = () => draft.abort();
    signal.addEventListener("abort", onClose, { once: true });
    try {
      for await (const token of source(draft.signal)) {
        modelTtftMs ??= performance.now() - t0;
        emit(gate.push(token));
        if (gate.blocked) {
          draft.abort();
          return "blocked";
        }
      }
      if (signal.aborted) return "client_closed";
      emit(gate.flush());
      return gate.blocked ? "blocked" : "stop";
    } catch (err) {
      if (signal.aborted) return "client_closed";
      log.error({ err }, "recall synthesis failed");
      // What the model produced before failing still goes out, gated.
      emit(gate.flush());
      if (gate.blocked) return "blocked";
      // Details stay in the server log: they can name internal hosts.
      send("error", { error: "synthesis_unavailable" });
      return "synthesis_error";
    } finally {
      signal.removeEventListener("abort", onClose);
    }
  };

  const fromModel = (messages: ReturnType<typeof recallMessages>) => (s: AbortSignal) =>
    chat.stream(messages, { maxTokens: maxAnswerTokens, signal: s });
  async function* fixed(text: string) {
    yield text;
  }

  const messages = recallMessages(body.query, context);
  let gate = new OutputGate(found.rules, gateCtx);
  const gates = [gate];
  let end: DraftEnd;
  if (context.refs.length === 0) {
    end = await runDraft(gate, () => fixed(NO_CONTEXT_ANSWER));
  } else {
    end = await runDraft(gate, fromModel(messages));
  }
  let redrafted = false;
  let blocked = false;
  if (end === "blocked") {
    const rule = gate.blocked as GateRule;
    // doc 03 §3 step 3: one redraft under a strict fallback prompt, unless
    // the block is a Tier 0 rule the gate could not evaluate.
    if (!gate.failClosed && context.refs.length > 0 && !signal.aborted) {
      send("governance_status", {
        phase: "redraft",
        rule: rule.name,
        discard_streamed: gate.released.length > 0,
      });
      gate = new OutputGate(found.rules, gateCtx);
      gates.push(gate);
      const strict = [
        {
          role: "system" as const,
          content: `${messages[0]?.content ?? ""} ${redraftInstruction(rule)}`,
        },
        ...messages.slice(1),
      ];
      end = await runDraft(gate, fromModel(strict));
      redrafted = end !== "blocked";
    }
    if (end === "blocked") {
      blocked = true;
      const last = (gate.blocked ?? rule) as GateRule;
      send("governance_status", {
        phase: "blocked",
        rule: last.name,
        discard_streamed: gates.some((g) => g.released.length > 0),
      });
      const fallback = last.expr.fallback_instruction;
      gate = new OutputGate([], { refs: [] });
      gates.push(gate);
      await runDraft(gate, () => fixed(fallback));
    }
  }
  const finish: RecallFinish = blocked
    ? "governance_blocked"
    : context.refs.length === 0 && end === "stop"
      ? "no_context"
      : (end as Exclude<DraftEnd, "blocked">);

  let answer = gate.released;
  const citationIds = blocked ? [] : parseCitations(answer, context.refs);
  let semantic: FinalCheck["semantic"] = { checked: [], skipped: [] };
  if (!blocked && finish !== "client_closed" && answer.trim().length > 0) {
    const checks = await finalChecks(gate, {
      citedIds: citationIds,
      verifier: deps.verifier,
      semanticBudgetMs: deps.semanticBudgetMs,
    });
    semantic = checks.semantic;
    if (checks.disclosures.length) {
      const text = `\n\n${checks.disclosures.join("\n")}`;
      emit(text);
      answer += text;
    }
  }

  const violations = gates.flatMap((g) => [...g.violations.values()]);
  const outcome = gateOutcome(violations, redrafted, blocked);
  const cited = new Set(citationIds);
  const contradictionSurfaced =
    contradictions.length > 0 &&
    contradictions.some((c) => cited.has(c.id) && c.parent_id !== null && cited.has(c.parent_id));

  // Friction flags (doc 03 §3 step 4): one per friction rule that fired,
  // and one per contradiction the answer surfaced.
  const friction: FrictionFlag[] = [];
  if (ownNote) {
    for (const v of violations) {
      if (v.severity !== "friction" || v.action === "rule_error") continue;
      friction.push({
        note_id: ownNote.id,
        payload: {
          source: "post_check",
          rule: v.rule,
          action: v.action,
          recall_id: recallId,
          query_context: body.query.slice(0, 500),
        },
      });
    }
  }
  for (const c of contradictions) {
    if (!cited.has(c.id) || c.parent_id === null || !cited.has(c.parent_id)) continue;
    const n = ctxNotes.find((x) => x.id === c.id);
    if (n?.system) continue;
    friction.push({
      note_id: c.id,
      related_note_id: c.parent_id,
      payload: { source: "recall", kind: "contradiction_surfaced", recall_id: recallId },
    });
  }

  if (ownNote && publishTouches && !touch) openTouchOnce();
  const touchId = touch ? await touch : null;
  const citedEdges = ctxEdges.filter((n) => cited.has(n.id)).map((n) => n.edge_id as string);
  const uncitedEdges = ctxEdges.filter((n) => !cited.has(n.id)).map((n) => n.edge_id as string);
  let auditId: string | null = null;
  let auditFailed = false;
  if (!readOnly)
    try {
      auditId = await finishRecall(deps.tx, txCtx, {
        touch: touchId
          ? {
              id: touchId,
              payload: {
                state: "final",
                recall_id: recallId,
                retrieved_node_ids: contextIds,
                edge_ids: ctxEdges.map((n) => n.edge_id as string),
                cited_node_ids: citationIds,
                cited_edge_ids: citedEdges,
                uncited_edge_ids: uncitedEdges,
                contradiction_detected: contradictionSurfaced,
              },
            }
          : undefined,
        friction,
        audit: violations.length
          ? {
              recall_id: recallId,
              outcome,
              violations,
              model: chat.model,
              context_note_ids: contextIds,
            }
          : undefined,
      });
    } catch (err) {
      auditFailed = true;
      log.error({ err }, "post-check audit or touch finalisation failed");
    }

  send("governance_status", {
    phase: "final",
    post_check: outcome,
    tier_0_conflicts: violations.filter((v) => v.tier === 0).reduce((a, v) => a + v.count, 0),
    tier_1_flags: violations.filter((v) => v.tier === 1).reduce((a, v) => a + v.count, 0),
    violations: violations.map(({ rule, tier, check_type, severity, action, count, details }) => ({
      rule,
      tier,
      check_type,
      severity,
      action,
      count,
      ...(body.include_governance_trace ? { details } : {}),
    })),
    audit_id: auditId,
    ...(auditFailed ? { audit: "failed" } : {}),
    ...(readOnly ? { audit: "skipped_read_only" } : {}),
    ...(body.include_governance_trace
      ? {
          recall_id: recallId,
          rules_evaluated: found.rules.map((r) => r.name),
          semantic,
          verifier: deps.verifier?.model ?? null,
        }
      : {}),
  });
  send("complete", {
    citation_ids: citationIds,
    context_note_ids: contextIds,
    finish_reason: finish,
    model: chat.model,
    ttft_ms: ttftMs === null ? null : Math.round(ttftMs),
    model_ttft_ms: modelTtftMs === null ? null : Math.round(modelTtftMs),
    total_ms: Math.round(performance.now() - t0),
    queue_touch_id: touchId,
  });
}
