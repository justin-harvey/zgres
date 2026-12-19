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
  buildExternalHandoff,
  buildIndex,
  type CriticalityTier,
  estimateTokens,
  evaluateProceduralDetailRequired,
  explainHydration,
  type FinalCheck,
  finalChecks,
  type GateOutcome,
  type GateRule,
  gateOutcome,
  type HydrationHint,
  maskTier0Text,
  OutputGate,
  type PackedHydratedNote,
  parseCitations,
  type RecallFidelity,
  type RuleExpression,
  recallMessages,
  redraftInstruction,
  type Violation,
  type ViolationAction,
} from "@zgres/core";
import {
  buildEscalationModel,
  EscalationError,
  type EscalationModel,
  isLocalEscalationEndpoint,
  parseAllowedEscalationHosts,
  StubChat,
  validateEscalationEndpoint,
} from "@zgres/llm";
import {
  type ContextEfficiencyEvent,
  type EscalationTriggersConfig,
  type FrictionFlag,
  finishRecall,
  getEscalationUsageSummary,
  getTenantEscalationPolicy,
  hydrateNotesByIds,
  insertEscalationShadowResult,
  openTouch,
  type RecallSystemEvent,
  RouteSessionError,
  RULE_RAIL_MAX,
  recall,
  recordContextEfficiency,
  recordEscalationUsage,
  recordHydrateAudit,
  resolveTenantSecret,
  resumeRecall,
  type TenantEscalationPolicyRecord,
  walkPathIds,
} from "@zgres/store";
import type { Caller } from "./auth.ts";
import { runExternalHydrate } from "./external-hydration.ts";
import type { HydrateRequest, RecallRequest, ServerDeps } from "./server.ts";

export const NO_CONTEXT_ANSWER = "The stored memory does not cover this question.";

export type RecallFinish =
  | "stop"
  | "no_context"
  | "client_closed"
  | "synthesis_error"
  | "governance_blocked"
  | "awaiting_clarification";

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

export type EscalationTriggerReason = "contradictions" | "max_hops" | "ambiguity";

export interface EscalationDisclosure {
  reason: EscalationTriggerReason;
  model_id: string;
  family: string;
  latency_ms: number;
}

export interface EscalationSkippedDisclosure {
  reason: "timeout" | "error" | "cap" | "missing_key" | "host_disallowed";
}

export const DEFAULT_ESCALATION_TIMEOUT_MS = 15_000;

/**
 * Evaluates the three two-tier cascade triggers (ADR-0004 ESC-1, BUILD-PLAN M7):
 * contradictions > 0, hops == 3 (max depth >= 3), or high branch ambiguity.
 */
export function evaluateEscalationTrigger(
  input: {
    contradictions: number;
    maxDepth: number;
    ambiguous: boolean;
  },
  triggers?: Partial<EscalationTriggersConfig>,
): EscalationTriggerReason | null {
  const onContradictions = triggers?.on_contradictions ?? true;
  const onMaxHops = triggers?.on_max_hops ?? true;
  const onAmbiguity = triggers?.on_ambiguity ?? true;
  if (onContradictions && input.contradictions > 0) return "contradictions";
  if (onMaxHops && input.maxDepth >= 3) return "max_hops";
  if (onAmbiguity && input.ambiguous) return "ambiguity";
  return null;
}

export type RecallDeps = Pick<
  ServerDeps,
  | "tx"
  | "embedder"
  | "chat"
  | "escalation"
  | "escalationTimeoutMs"
  | "secretsMasterKey"
  | "escalationAllowedHosts"
  | "escalationFetch"
  | "shadowExecHook"
  | "maxAnswerTokens"
  | "dbRole"
  | "verifier"
  | "semanticBudgetMs"
  | "publishTouches"
  | "readOnly"
  | "federationAllowedHosts"
  | "federationFetch"
  | "federationCallHook"
>;

export type HydrateDeps = Pick<ServerDeps, "tx" | "dbRole" | "readOnly">;

export interface HydrateResponse {
  notes: PackedHydratedNote[];
  missing_note_ids: string[];
  omitted_note_ids: string[];
  estimated_tokens: number;
  tokens_saved_vs_full: number;
  governance: {
    post_check: GateOutcome;
    tier_0_conflicts: number;
    violations: {
      rule: string;
      tier: CriticalityTier;
      check_type: RuleExpression["check_type"];
      severity: "veto" | "friction";
      action: ViolationAction;
      count: number;
    }[];
    audit_id: string | null;
    audit?: "failed" | "skipped_read_only";
  };
}

/**
 * LFC-5 telemetry (migration 0032): one token-count row per recall/hydrate,
 * no text. Best effort and skipped in read-only mode; a failure never
 * changes the response.
 */
async function trackEfficiency(
  deps: { tx: ServerDeps["tx"]; readOnly?: boolean | undefined },
  txCtx: { tenant: string; actor: string; role?: string | undefined },
  ev: ContextEfficiencyEvent,
  log: RecallLog,
): Promise<void> {
  if (deps.readOnly) return;
  try {
    await recordContextEfficiency(
      deps.tx,
      { tenant: txCtx.tenant, actor: txCtx.actor, ...(txCtx.role ? { role: txCtx.role } : {}) },
      ev,
    );
  } catch (err) {
    log.error({ err }, "context efficiency telemetry failed");
  }
}

/**
 * Fetches full `content` only for caller-selected notes inside a caller-scoped
 * RLS transaction with Tier 0 secret/PII masking and `token_budget` enforcement
 * (ADR-0006 D1). Shared between REST POST /v1/memories/hydrate and MCP
 * tool_memory_hydrate.
 */
export async function runHydrate(
  deps: HydrateDeps,
  caller: Caller,
  body: HydrateRequest,
  log: RecallLog,
): Promise<HydrateResponse> {
  const readOnly = deps.readOnly ?? false;
  const txCtx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
  const hydrated = await hydrateNotesByIds(deps.tx, txCtx, {
    noteIds: body.note_ids,
    tokenBudget: body.token_budget,
  });
  const outcome = gateOutcome(hydrated.violations, false, hydrated.blocked);
  let auditId: string | null = null;
  let auditFailed = false;
  if (!readOnly && hydrated.violations.length > 0) {
    try {
      auditId = await recordHydrateAudit(deps.tx, txCtx, {
        hydrate_id: randomUUID(),
        outcome,
        violations: hydrated.violations,
        note_ids: hydrated.notes.map((n) => n.note_id),
      });
    } catch (err) {
      auditFailed = true;
      log.error({ err }, "hydrate governance audit failed");
    }
  }
  await trackEfficiency(
    deps,
    txCtx,
    {
      kind: "hydrate",
      delivered_tokens: hydrated.estimated_tokens,
      full_tokens: hydrated.estimated_tokens,
      notes: hydrated.notes.length,
    },
    log,
  );
  return {
    notes: hydrated.notes,
    missing_note_ids: hydrated.missing_note_ids,
    omitted_note_ids: hydrated.omitted_note_ids,
    estimated_tokens: hydrated.estimated_tokens,
    tokens_saved_vs_full: hydrated.tokens_saved_vs_full,
    governance: {
      post_check: outcome,
      tier_0_conflicts: hydrated.violations
        .filter((v) => v.tier === 0)
        .reduce((a, v) => a + v.count, 0),
      violations: hydrated.violations.map(
        ({ rule, tier, check_type, severity, action, count }) => ({
          rule,
          tier,
          check_type,
          severity,
          action,
          count,
        }),
      ),
      audit_id: auditId,
      ...(auditFailed ? { audit: "failed" as const } : {}),
      ...(readOnly ? { audit: "skipped_read_only" as const } : {}),
    },
  };
}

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
  const fidelity: RecallFidelity = body.fidelity ?? "full";
  const chat = deps.chat ?? new StubChat();
  const maxAnswerTokens = deps.maxAnswerTokens ?? 512;
  // Read-only (the public demo): no touch events, friction flags or audit
  // rows; the answer is the same, nothing is recorded.
  const readOnly = deps.readOnly ?? false;
  const publishTouches = !readOnly && (deps.publishTouches ?? true);
  const t0 = performance.now();

  const txCtx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };

  // ADR-0004 ESC-2: load per-tenant escalation policy (skipped in index mode since no synthesis runs).
  let tenantPolicy: TenantEscalationPolicyRecord | null = null;
  if (fidelity !== "index") {
    try {
      const loaded = await deps.tx(txCtx, (db) => getTenantEscalationPolicy(db, caller.tenant));
      if (!loaded.is_default) tenantPolicy = loaded;
    } catch {
      // Graceful fallback when running against unit-test mock tx or pre-0025 schema.
    }
  }

  const isResume = Boolean(body.route_session_id && body.selected_branch_id);
  let queryText = body.query;
  let found: Awaited<ReturnType<typeof recall>>;
  try {
    if (isResume) {
      const resumed = await resumeRecall({ tx: deps.tx }, txCtx, {
        routeSessionId: body.route_session_id as string,
        selectedBranchId: body.selected_branch_id as string,
        maxHops: body.max_hops,
        maxForks: body.max_forks,
      });
      queryText = resumed.queryText;
      found = resumed;
    } else {
      found = await recall({ tx: deps.tx, embedder: deps.embedder }, txCtx, {
        query: body.query,
        maxHops: body.max_hops,
        maxForks: body.max_forks,
        interactive: body.interactive,
        // Always check ambiguity on non-interactive recall for deterministic hydration_hint + cascade triggers.
        checkAmbiguity: !body.interactive,
        // LFC-5 decision 2: the index carries matching Tier 0/1 rules the walk missed.
        ...(fidelity === "index" ? { ruleRail: RULE_RAIL_MAX } : {}),
      });
    }
  } catch (err) {
    if (err instanceof RouteSessionError) throw err;
    throw new RecallUnavailable(err);
  }

  if (found.qualifying_question) {
    const qTokens = estimateTokens(found.qualifying_question.question);
    sink.open();
    sink.send("traversal_trace", {
      ...found.trace,
      fidelity,
      context_notes: 0,
      context_tokens: 0,
      omitted_notes: 0,
      interactive: "paused",
      hub_note_id: found.qualifying_question.hub_note_id,
    });
    sink.send("qualifying_question", found.qualifying_question);
    sink.send("complete", {
      citation_ids: [],
      context_note_ids: [],
      finish_reason: "awaiting_clarification" satisfies RecallFinish,
      fidelity,
      hydration_hint: "hydrate_local_notes" satisfies HydrationHint,
      estimated_tokens: qTokens,
      tokens_saved_vs_full: 0,
      route_session_id: found.qualifying_question.route_session_id,
      model: null,
      ttft_ms: null,
      model_ttft_ms: null,
      total_ms: Math.round(performance.now() - t0),
      queue_touch_id: null,
    });
    await trackEfficiency(
      deps,
      txCtx,
      {
        kind: "recall",
        fidelity,
        finish_reason: "awaiting_clarification",
        hydration_hint: "hydrate_local_notes",
        delivered_tokens: qTokens,
        full_tokens: qTokens,
      },
      log,
    );
    return;
  }

  const fullContext = buildContext(found.notes, body.token_budget, { mode: "full" });
  const byIdFound = new Map(found.notes.map((n) => [n.id, n]));

  // ADR-0006 D1/D2: index fidelity skips chat synthesis (0 chat-LLM tokens)
  // and returns compact ranked stubs, edges, token accounting, and hydration_hint.
  if (fidelity === "index") {
    const violationMap = new Map<string, Violation>();
    let anyBlocked = false;
    const index = buildIndex(found.notes, body.token_budget, {
      maskSummary(text) {
        const res = maskTier0Text(text, found.rules);
        if (res.blocked) anyBlocked = true;
        for (const v of res.violations) {
          const key = `${v.rule}:${v.action}`;
          const existing = violationMap.get(key);
          if (existing) existing.count += v.count;
          else violationMap.set(key, { ...v });
        }
        return res.text;
      },
    });
    const indexIds = index.nodes.map((n) => n.note_id);
    const inIdx = new Set(indexIds);
    const idxNotes = found.notes.filter((n) => inIdx.has(n.id));
    const idxContradictions = idxNotes.filter((n) => n.relation_type === "contradicts").length;
    const contradictionCount = Math.max(idxContradictions, found.subgraph_contradictions ?? 0);
    const maxDepth = idxNotes.reduce((m, n) => Math.max(m, n.depth), 0);
    const proceduralRequired = evaluateProceduralDetailRequired(
      queryText,
      idxNotes,
      body.procedural_detail_required,
    );
    const { hint: hydrationHint, reasons: hydrationReasons } = explainHydration({
      notes: idxNotes,
      contradictions: contradictionCount,
      maxDepth,
      ambiguous: Boolean(found.ambiguity),
      proceduralDetailRequired: proceduralRequired,
    });
    const handoff = buildExternalHandoff({
      notes: idxNotes,
      hint: hydrationHint,
      reasons: hydrationReasons,
      contradictionPairs: found.contradiction_pairs,
      proceduralDetailRequired: proceduralRequired,
    });
    const tokensSavedVsFull = Math.max(0, fullContext.tokens - index.tokens);
    const violations = [...violationMap.values()];
    const outcome = gateOutcome(violations, false, anyBlocked);
    const recallId = randomUUID();

    let auditId: string | null = null;
    let auditFailed = false;
    if (!readOnly && violations.length > 0) {
      try {
        auditId = await finishRecall(deps.tx, txCtx, {
          friction: [],
          audit: {
            recall_id: recallId,
            outcome,
            violations,
            model: "index",
            context_note_ids: indexIds,
          },
        });
      } catch (err) {
        auditFailed = true;
        log.error({ err }, "index governance audit failed");
      }
    }

    sink.open();
    sink.send("traversal_trace", {
      ...found.trace,
      fidelity,
      context_notes: index.nodes.length,
      context_tokens: index.tokens,
      omitted_notes: index.omitted,
      context_path: indexIds.map((id) => {
        const n = byIdFound.get(id);
        const parent = n?.parent_id ?? null;
        return { id, depth: n?.depth ?? 0, parent_id: parent && inIdx.has(parent) ? parent : null };
      }),
      ...(isResume
        ? {
            interactive: "resumed",
            route_session_id: body.route_session_id,
            selected_branch_id: body.selected_branch_id,
          }
        : body.interactive
          ? { interactive: "clear" }
          : {}),
    });
    sink.send("index", {
      nodes: index.nodes,
      edges: index.edges,
      hydration_hint: hydrationHint,
      hydration_reasons: hydrationReasons,
      ...(handoff ? { external_hydration: handoff } : {}),
      estimated_tokens: index.tokens,
      tokens_saved_vs_full: tokensSavedVsFull,
      omitted_notes: index.omitted,
    });
    // LFC-4 federation (opt-in): fetch only the 1-2 targeted upstream nodes.
    let upstreamCalls = 0;
    if (body.external_hydration === "federate" && handoff) {
      const federable = handoff.targets.filter((t) => t.federable).map((t) => t.note_id);
      if (federable.length > 0) {
        try {
          const fed = await runExternalHydrate(
            deps,
            caller,
            {
              note_ids: federable,
              token_budget: body.token_budget,
              reasons: hydrationReasons,
              trigger: "recall",
            },
            log,
          );
          upstreamCalls = fed.upstream_calls;
          sink.send("external_hydration", fed);
        } catch (err) {
          log.error({ err }, "recall federation failed");
          sink.send("external_hydration", { error: "external_hydrate_unavailable" });
        }
      }
    }
    sink.send("governance_status", {
      phase: "final",
      post_check: outcome,
      tier_0_conflicts: violations.filter((v) => v.tier === 0).reduce((a, v) => a + v.count, 0),
      tier_1_flags: 0,
      violations: violations.map(
        ({ rule, tier, check_type, severity, action, count, details }) => ({
          rule,
          tier,
          check_type,
          severity,
          action,
          count,
          ...(body.include_governance_trace ? { details } : {}),
        }),
      ),
      audit_id: auditId,
      ...(auditFailed ? { audit: "failed" } : {}),
      ...(readOnly ? { audit: "skipped_read_only" } : {}),
      ...(body.include_governance_trace
        ? {
            recall_id: recallId,
            rules_evaluated: found.rules.filter((r) => r.tier === 0).map((r) => r.name),
          }
        : {}),
    });
    sink.send("complete", {
      citation_ids: [],
      context_note_ids: indexIds,
      finish_reason: (index.nodes.length === 0 ? "no_context" : "stop") satisfies RecallFinish,
      fidelity,
      hydration_hint: hydrationHint,
      hydration_reasons: hydrationReasons,
      procedural_detail_required: proceduralRequired,
      ...(handoff ? { external_hydration: handoff } : {}),
      upstream_calls: upstreamCalls,
      estimated_tokens: index.tokens,
      tokens_saved_vs_full: tokensSavedVsFull,
      model: null,
      ttft_ms: null,
      model_ttft_ms: null,
      total_ms: Math.round(performance.now() - t0),
      queue_touch_id: null,
    });
    await trackEfficiency(
      deps,
      txCtx,
      {
        kind: "recall",
        fidelity,
        finish_reason: index.nodes.length === 0 ? "no_context" : "stop",
        hydration_hint: hydrationHint,
        delivered_tokens: index.tokens,
        full_tokens: index.tokens + tokensSavedVsFull,
        notes: index.nodes.length,
      },
      log,
    );
    return;
  }

  const context =
    fidelity === "summary"
      ? buildContext(found.notes, body.token_budget, { mode: "summary" })
      : fullContext;
  const contextIds = context.refs.map((r) => r.id);
  const estimatedTokens = context.tokens;
  const tokensSavedVsFull =
    fidelity === "summary" ? Math.max(0, fullContext.tokens - context.tokens) : 0;

  sink.open();
  const send = sink.send;

  // How each context note was reached (depth 0 = anchor), so a client can draw the walk.
  const inCtx = new Set(contextIds);
  send("traversal_trace", {
    ...found.trace,
    fidelity,
    context_notes: context.refs.length,
    context_tokens: context.tokens,
    omitted_notes: context.omitted,
    context_path: contextIds.map((id) => {
      const n = byIdFound.get(id);
      const parent = n?.parent_id ?? null;
      return { id, depth: n?.depth ?? 0, parent_id: parent && inCtx.has(parent) ? parent : null };
    }),
    ...(isResume
      ? {
          interactive: "resumed",
          route_session_id: body.route_session_id,
          selected_branch_id: body.selected_branch_id,
        }
      : body.interactive
        ? { interactive: "clear" }
        : {}),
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

  const maxDepth = found.notes.reduce((m, n) => Math.max(m, n.depth), 0);
  const contradictionCount = Math.max(contradictions.length, found.subgraph_contradictions ?? 0);
  const proceduralRequired = evaluateProceduralDetailRequired(
    queryText,
    ctxNotes,
    body.procedural_detail_required,
  );
  const { hint: hydrationHint, reasons: hydrationReasons } = explainHydration({
    notes: ctxNotes,
    contradictions: contradictionCount,
    maxDepth,
    ambiguous: Boolean(found.ambiguity),
    proceduralDetailRequired: proceduralRequired,
  });
  const handoff = buildExternalHandoff({
    notes: ctxNotes,
    hint: hydrationHint,
    reasons: hydrationReasons,
    contradictionPairs: found.contradiction_pairs,
    proceduralDetailRequired: proceduralRequired,
  });

  let escalation: EscalationModel | null = null;
  let escalationMode: "none" | "shadow" | "live" = "none";
  let escalationTimeoutMs = deps.escalationTimeoutMs ?? DEFAULT_ESCALATION_TIMEOUT_MS;
  let escalationMaxTokens = maxAnswerTokens;
  let escalated: EscalationDisclosure | null = null;
  let escalationSkipped: EscalationSkippedDisclosure | null = null;
  let triggerReason: EscalationTriggerReason | null = null;

  if (tenantPolicy) {
    escalationMode = tenantPolicy.mode;
    escalationTimeoutMs = tenantPolicy.timeout_ms;
    escalationMaxTokens = Math.min(maxAnswerTokens, tenantPolicy.max_output_tokens);
    if (escalationMode !== "none" && context.refs.length > 0) {
      triggerReason = evaluateEscalationTrigger(
        {
          contradictions: contradictionCount,
          maxDepth,
          ambiguous: Boolean(found.ambiguity),
        },
        tenantPolicy.triggers,
      );
    }
    if (triggerReason && escalationMode !== "none") {
      // Check caps, host allow-list, and credentials before building the client (ADR-0004 D5, D7).
      const allowedHosts = deps.escalationAllowedHosts
        ? [...deps.escalationAllowedHosts]
        : parseAllowedEscalationHosts(process.env.ZG_ESCALATION_ALLOWED_HOSTS);
      const effectiveUrl =
        tenantPolicy.endpoint_url ??
        (tenantPolicy.endpoint_kind === "anthropic" ? "https://api.anthropic.com" : null);

      if (tenantPolicy.endpoint_kind !== "stub") {
        if (!effectiveUrl || !validateEscalationEndpoint(effectiveUrl, allowedHosts).ok) {
          escalationSkipped = { reason: "host_disallowed" };
        }
      }

      if (!escalationSkipped && !readOnly) {
        try {
          const usage = await deps.tx(txCtx, (db) => getEscalationUsageSummary(db, caller.tenant));
          if (
            (tenantPolicy.max_escalations_per_hour >= 0 &&
              usage.escalations_last_hour >= tenantPolicy.max_escalations_per_hour) ||
            (tenantPolicy.monthly_token_cap >= 0 &&
              usage.tokens_this_month >= tenantPolicy.monthly_token_cap)
          ) {
            escalationSkipped = { reason: "cap" };
          }
        } catch {
          // If usage check fails, do not block recall.
        }
      }

      if (!escalationSkipped) {
        let apiKey: string | undefined;
        try {
          if (tenantPolicy.secret_name) {
            apiKey =
              (await deps.tx(txCtx, (db) =>
                resolveTenantSecret(
                  db,
                  tenantPolicy.secret_name as string,
                  deps.secretsMasterKey ?? null,
                ),
              )) ?? undefined;
          }
          if (!apiKey && tenantPolicy.credential_ref) {
            apiKey = process.env[tenantPolicy.credential_ref]?.trim() || undefined;
          }
        } catch {
          apiKey = undefined;
        }
        const isLocal =
          tenantPolicy.endpoint_kind === "stub" || isLocalEscalationEndpoint(effectiveUrl);
        const needsKey =
          tenantPolicy.endpoint_kind === "anthropic" ||
          (!isLocal && tenantPolicy.endpoint_kind !== "stub");
        if (needsKey && !apiKey) {
          escalationSkipped = { reason: "missing_key" };
        } else if (tenantPolicy.model_id && tenantPolicy.model_family) {
          escalation = buildEscalationModel({
            endpointKind: tenantPolicy.endpoint_kind,
            endpointUrl: effectiveUrl,
            modelId: tenantPolicy.model_id,
            modelFamily: tenantPolicy.model_family,
            apiKey,
            timeoutMs: escalationTimeoutMs,
            maxTokens: escalationMaxTokens,
            fetch: deps.escalationFetch,
          });
        } else if (tenantPolicy.endpoint_kind === "stub") {
          escalation = buildEscalationModel({
            endpointKind: "stub",
            modelId: tenantPolicy.model_id || "stub-escalation-v1",
            modelFamily: tenantPolicy.model_family || "stub",
            timeoutMs: escalationTimeoutMs,
          });
        } else {
          escalationSkipped = { reason: "error" };
        }
      }
    }
  } else if (deps.escalation) {
    escalation = deps.escalation;
    escalationMode = "live";
    escalationTimeoutMs =
      deps.escalationTimeoutMs ?? escalation.timeoutMs ?? DEFAULT_ESCALATION_TIMEOUT_MS;
    if (context.refs.length > 0) {
      triggerReason = evaluateEscalationTrigger({
        contradictions: contradictionCount,
        maxDepth,
        ambiguous: Boolean(found.ambiguity),
      });
    }
  }

  let activeModel = chat.model;

  type EscalationDraftResult =
    | { ok: true; end: DraftEnd; latencyMs: number }
    | { ok: false; skipped: "timeout" | "error" };

  /**
   * Attempts synthesis on the escalation model within `escalationTimeoutMs`.
   * If the model times out or errors before any token has been released to the
   * client, returns `{ ok: false, skipped }` so the caller falls back to the
   * fast model without emitting an error event (ADR-0004 D7).
   */
  const tryEscalationDraft = async (
    g: OutputGate,
    msgs: ReturnType<typeof recallMessages>,
  ): Promise<EscalationDraftResult> => {
    const escModel = escalation as EscalationModel;
    const draft = new AbortController();
    let timedOut = false;
    const onClose = () => draft.abort();
    signal.addEventListener("abort", onClose, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      draft.abort(
        new EscalationError("timeout", `escalation timed out after ${escalationTimeoutMs} ms`),
      );
    }, escalationTimeoutMs);
    const tEsc = performance.now();
    try {
      for await (const token of escModel.stream(msgs, {
        maxTokens: escalationMaxTokens,
        signal: draft.signal,
      })) {
        modelTtftMs ??= performance.now() - t0;
        emit(g.push(token));
        if (g.blocked) {
          draft.abort();
          return { ok: true, end: "blocked", latencyMs: performance.now() - tEsc };
        }
      }
      if (signal.aborted) {
        return { ok: true, end: "client_closed", latencyMs: performance.now() - tEsc };
      }
      if (timedOut) {
        log.error({ escalation_model: escModel.model }, "escalation synthesis timed out");
        if (g.released.length === 0) {
          return { ok: false, skipped: "timeout" };
        }
        emit(g.flush());
        if (g.blocked) {
          return { ok: true, end: "blocked", latencyMs: performance.now() - tEsc };
        }
        send("error", { error: "synthesis_unavailable" });
        return { ok: true, end: "synthesis_error", latencyMs: performance.now() - tEsc };
      }
      emit(g.flush());
      return {
        ok: true,
        end: g.blocked ? "blocked" : "stop",
        latencyMs: performance.now() - tEsc,
      };
    } catch (err) {
      if (signal.aborted) {
        return { ok: true, end: "client_closed", latencyMs: performance.now() - tEsc };
      }
      const isTimeout = timedOut || (err instanceof EscalationError && err.code === "timeout");
      log.error({ err, escalation_model: escModel.model }, "escalation synthesis failed");
      if (g.released.length === 0) {
        return { ok: false, skipped: isTimeout ? "timeout" : "error" };
      }
      // Mid-stream failure after tokens were already emitted: flush and report.
      emit(g.flush());
      if (g.blocked) {
        return { ok: true, end: "blocked", latencyMs: performance.now() - tEsc };
      }
      send("error", { error: "synthesis_unavailable" });
      return { ok: true, end: "synthesis_error", latencyMs: performance.now() - tEsc };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onClose);
    }
  };

  const fromModel = (messages: ReturnType<typeof recallMessages>) => (s: AbortSignal) =>
    chat.stream(messages, { maxTokens: maxAnswerTokens, signal: s });
  async function* fixed(text: string) {
    yield text;
  }

  const messages = recallMessages(queryText, context);
  let gate = new OutputGate(found.rules, gateCtx);
  const gates = [gate];
  let end: DraftEnd;
  let useEscalationForRedraft = false;
  if (context.refs.length === 0) {
    end = await runDraft(gate, () => fixed(NO_CONTEXT_ANSWER));
  } else if (escalation && triggerReason && escalationMode === "live") {
    const attempt = await tryEscalationDraft(gate, messages);
    if (attempt.ok) {
      end = attempt.end;
      activeModel = escalation.model;
      useEscalationForRedraft = true;
      escalated = {
        reason: triggerReason,
        model_id: escalation.model,
        family: escalation.family,
        latency_ms: Math.round(attempt.latencyMs),
      };
    } else {
      escalationSkipped = { reason: attempt.skipped };
      // Fresh gate for the fast-model fallback.
      gate = new OutputGate(found.rules, gateCtx);
      gates[0] = gate;
      end = await runDraft(gate, fromModel(messages));
    }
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
      if (useEscalationForRedraft && escalation) {
        const retry = await tryEscalationDraft(gate, strict);
        if (retry.ok) {
          end = retry.end;
          if (escalated) {
            escalated = {
              ...escalated,
              latency_ms: escalated.latency_ms + Math.round(retry.latencyMs),
            };
          }
        } else {
          gate = new OutputGate(found.rules, gateCtx);
          gates[gates.length - 1] = gate;
          activeModel = chat.model;
          escalated = null;
          escalationSkipped = { reason: retry.skipped };
          end = await runDraft(gate, fromModel(strict));
        }
      } else {
        end = await runDraft(gate, fromModel(strict));
      }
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
          query_context: queryText.slice(0, 500),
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
  const pathNodeIds = walkPathIds(found.notes, cited, contextIds);
  const events: RecallSystemEvent[] = [];
  if (escalated) {
    events.push({
      event_type: "recall_escalated",
      severity: "info",
      payload: { recall_id: recallId, ...escalated },
    });
  } else if (escalationSkipped && escalation) {
    events.push({
      event_type: "recall_escalation_skipped",
      severity: "warn",
      payload: {
        recall_id: recallId,
        trigger: triggerReason,
        model_id: escalation.model,
        family: escalation.family,
        ...escalationSkipped,
      },
    });
  }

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
                path_node_ids: pathNodeIds,
                contradiction_detected: contradictionSurfaced,
              },
            }
          : undefined,
        friction,
        events,
        audit: violations.length
          ? {
              recall_id: recallId,
              outcome,
              violations,
              model: activeModel,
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
  const totalMs = Math.round(performance.now() - t0);

  // Record live escalation usage for hourly/monthly caps (best-effort, non-fatal).
  if (!readOnly && escalated && tenantPolicy) {
    const approxTokens = Math.max(1, Math.ceil((context.tokens * 4 + answer.length) / 4));
    await deps
      .tx(txCtx, (db) =>
        recordEscalationUsage(db, {
          tenantId: caller.tenant,
          recallId,
          mode: "live",
          triggerReason: escalated.reason,
          modelId: escalated.model_id,
          modelFamily: escalated.family,
          estimatedTokens: approxTokens,
          latencyMs: escalated.latency_ms,
        }),
      )
      .catch((err) => log.error({ err }, "escalation usage record failed"));
  }

  // ADR-0004 ESC-3: shadow mode executes off the request path so serving latency is unchanged.
  if (
    !readOnly &&
    escalationMode === "shadow" &&
    escalation &&
    triggerReason &&
    !escalationSkipped &&
    context.refs.length > 0 &&
    finish !== "client_closed"
  ) {
    const shadowModel = escalation;
    const shadowTrigger = triggerReason;
    const shadowFastAnswer = answer;
    const shadowFastCitations = citationIds.length;
    const shadowFastLatency = totalMs;
    const shadowPromise = (async () => {
      const tShadow = performance.now();
      const ctrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort(
          new EscalationError("timeout", `shadow timed out after ${escalationTimeoutMs} ms`),
        );
      }, escalationTimeoutMs);
      let shadowOut = "";
      let status: "ok" | "timeout" | "error" = "ok";
      let errorMessage: string | null = null;
      try {
        for await (const chunk of shadowModel.stream(messages, {
          maxTokens: escalationMaxTokens,
          signal: ctrl.signal,
        })) {
          shadowOut += chunk;
        }
        if (timedOut) {
          status = "timeout";
          errorMessage = `timed out after ${escalationTimeoutMs} ms`;
        }
      } catch (err) {
        status =
          timedOut || (err instanceof EscalationError && err.code === "timeout")
            ? "timeout"
            : "error";
        errorMessage = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      } finally {
        clearTimeout(timer);
      }
      const shadowLatency = Math.round(performance.now() - tShadow);
      const shadowCitations = status === "ok" ? parseCitations(shadowOut, context.refs).length : 0;
      const approxTokens =
        status === "ok" ? Math.max(1, Math.ceil((context.tokens * 4 + shadowOut.length) / 4)) : 0;
      await deps
        .tx(txCtx, async (db) => {
          await insertEscalationShadowResult(db, {
            tenantId: caller.tenant,
            recallId,
            triggerReason: shadowTrigger,
            fastModel: chat.model,
            fastAnswer: shadowFastAnswer,
            fastLatencyMs: shadowFastLatency,
            fastCitationCount: shadowFastCitations,
            escalationModel: shadowModel.model,
            escalationFamily: shadowModel.family,
            escalationAnswer: status === "ok" ? shadowOut : null,
            escalationLatencyMs: shadowLatency,
            escalationCitationCount: shadowCitations,
            estimatedTokens: approxTokens,
            status,
            errorMessage,
          });
          if (status === "ok") {
            await recordEscalationUsage(db, {
              tenantId: caller.tenant,
              recallId,
              mode: "shadow",
              triggerReason: shadowTrigger,
              modelId: shadowModel.model,
              modelFamily: shadowModel.family,
              estimatedTokens: approxTokens,
              latencyMs: shadowLatency,
            });
          }
        })
        .catch((err) => log.error({ err }, "shadow escalation persist failed"));
    })();
    if (deps.shadowExecHook) {
      deps.shadowExecHook(shadowPromise);
    }
  }

  send("complete", {
    citation_ids: citationIds,
    context_note_ids: contextIds,
    finish_reason: finish,
    fidelity,
    hydration_hint: hydrationHint,
    hydration_reasons: hydrationReasons,
    procedural_detail_required: proceduralRequired,
    ...(handoff ? { external_hydration: handoff } : {}),
    estimated_tokens: estimatedTokens,
    tokens_saved_vs_full: tokensSavedVsFull,
    model: activeModel,
    ttft_ms: ttftMs === null ? null : Math.round(ttftMs),
    model_ttft_ms: modelTtftMs === null ? null : Math.round(modelTtftMs),
    total_ms: totalMs,
    queue_touch_id: touchId,
    ...(escalated ? { escalated } : {}),
    ...(escalationSkipped ? { escalation_skipped: escalationSkipped } : {}),
  });
  await trackEfficiency(
    deps,
    txCtx,
    {
      kind: "recall",
      fidelity,
      finish_reason: finish,
      hydration_hint: hydrationHint,
      delivered_tokens: estimatedTokens,
      full_tokens: estimatedTokens + tokensSavedVsFull,
      notes: contextIds.length,
    },
    log,
  );
}
