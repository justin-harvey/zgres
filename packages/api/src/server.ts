/**
 * zettel-api (doc 04 §1). M2: POST /v1/memories/ingest. M3: POST
 * /v1/memories/recall (SSE) and GET /v1/graph/neighborhood/{note_id}. M5:
 * POST /v1/workers/sleep-cycle/trigger, GET /v1/workers/sleep-cycle/{id},
 * GET /v1/governance/audit, POST /v1/governance/audit/{id}/resolve.
 */
import { randomUUID } from "node:crypto";
import {
  buildContext,
  type FinalCheck,
  finalChecks,
  type GateRule,
  gateOutcome,
  MAX_FORKS,
  MAX_HOPS,
  MEMORY_RINGS,
  OutputGate,
  parseCitations,
  recallMessages,
  redraftInstruction,
  type SemanticVerifier,
  TOKEN_BUDGET,
} from "@zgres/core";
import { type ChatModel, type Embedder, StubChat } from "@zgres/llm";
import {
  AuditResolveError,
  DEFAULT_SLEEP_JOBS,
  type FrictionFlag,
  finishRecall,
  getSleepRun,
  ingestNote,
  listAudit,
  NEIGHBORHOOD_MAX_DEPTH,
  NEIGHBORHOOD_MAX_NODES,
  neighborhood,
  openTouch,
  recall,
  requestSleepRun,
  resolveAudit,
  SLEEP_JOBS,
  type TxRunner,
  UUID_RE,
} from "@zgres/store";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import type { Caller } from "./auth.ts";

export * from "./auth.ts";

export const MAX_CONTENT_CHARS = 100_000;

export const IngestRequest = z.strictObject({
  content: z
    .string()
    .min(1)
    .max(MAX_CONTENT_CHARS)
    .refine((s) => s.trim().length > 0, "content must not be blank")
    // Postgres text cannot hold NUL; reject loudly rather than alter the input.
    .refine((s) => !s.includes("\u0000"), "content must not contain NUL characters"),
  source_uri: z.string().min(1).max(2048).optional(),
  initial_tags: z
    .array(z.string().trim().min(1).max(64))
    .max(32)
    .transform((tags) => [...new Set(tags)])
    .optional(),
  tier_hint: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  ring_hint: z.enum(MEMORY_RINGS).optional(),
});
export type IngestRequest = z.infer<typeof IngestRequest>;

export const MAX_QUERY_CHARS = 4000;

const bounded = (b: { min: number; max: number; default: number }) =>
  z.number().int().min(b.min).max(b.max).default(b.default);

export const RecallRequest = z.strictObject({
  query: z
    .string()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .refine((s) => s.trim().length > 0, "query must not be blank")
    .refine((s) => !s.includes("\u0000"), "query must not contain NUL characters"),
  max_hops: bounded(MAX_HOPS),
  max_forks: bounded(MAX_FORKS),
  token_budget: bounded(TOKEN_BUDGET),
  // include_governance_trace adds rule details to governance_status (M4).
  // Interactive routing is M7; until then recall runs non-interactively.
  include_governance_trace: z.boolean().optional(),
  interactive: z.boolean().optional(),
  route_session_id: z.string().max(128).optional(),
  selected_branch_id: z.string().max(128).optional(),
});
export type RecallRequest = z.infer<typeof RecallRequest>;

export const NeighborhoodQuery = z.strictObject({
  depth: z.coerce.number().int().min(1).max(NEIGHBORHOOD_MAX_DEPTH).default(1),
  max_nodes: z.coerce
    .number()
    .int()
    .min(1)
    .max(NEIGHBORHOOD_MAX_NODES)
    .default(NEIGHBORHOOD_MAX_NODES),
});

export const SleepTriggerRequest = z.strictObject({
  jobs: z
    .array(z.enum(SLEEP_JOBS))
    .min(1)
    .max(SLEEP_JOBS.length)
    .transform((j) => [...new Set(j)])
    .default(DEFAULT_SLEEP_JOBS),
  dry_run: z.boolean().default(false),
  // The cycle is always incremental (watermark batching); false is refused
  // rather than silently ignored.
  incremental: z.literal(true).optional(),
  batch_limit: z.number().int().min(1).max(10_000).optional(),
  confidence_threshold: z.number().min(0).max(1).optional(),
});

export const AuditListQuery = z.strictObject({
  status: z.enum(["open", "resolved", "all"]).default("open"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z
    .string()
    .regex(/^[0-9]{1,18}$/)
    .optional(),
});

export const AuditResolveRequest = z.strictObject({
  action: z.enum(["approve_mutation", "reject_mutation", "acknowledge"]),
  reason: z.string().trim().min(1).max(2000),
  // Recorded for doc 04 compatibility; the actor is always the key's actor.
  reviewer_id: z.string().max(128).optional(),
});

export interface ServerDeps {
  tx: TxRunner;
  embedder: Embedder;
  /** Synthesis model for recall; defaults to the deterministic stub. */
  chat?: ChatModel;
  /** Upper bound on generated answer tokens. */
  maxAnswerTokens?: number;
  /** Maps the Authorization header to a caller, or null for 401. */
  authenticate: (authorization: string | undefined) => Caller | null;
  /** SET LOCAL ROLE for request transactions (e.g. zg_api when the login role is broader). */
  dbRole?: string | undefined;
  /** Judge for semantic_veto rules with no deterministic predicate (never the answering model). */
  verifier?: SemanticVerifier;
  /** anchor:online_latency_budget: time the semantic verifier may take (default 250 ms). */
  semanticBudgetMs?: number;
  /** Publish reconsolidation touches (default true; the M4 bench turns it off for a baseline). */
  publishTouches?: boolean;
}

export const NO_CONTEXT_ANSWER = "The stored memory does not cover this question.";

export function buildServer(deps: ServerDeps, opts: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify({ bodyLimit: 1_048_576, ...opts });
  const chat = deps.chat ?? new StubChat();
  const maxAnswerTokens = deps.maxAnswerTokens ?? 512;
  const publishTouches = deps.publishTouches ?? true;

  app.get("/healthz", async () => ({
    ok: true,
    embedder: deps.embedder.model,
    chat: chat.model,
  }));

  app.post("/v1/memories/ingest", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const parsed = IngestRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const result = await ingestNote(
        { tx: deps.tx, embedder: deps.embedder },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        parsed.data,
      );
      return reply.code(201).send(result);
    } catch (err) {
      req.log.error({ err }, "ingest failed before the note was persisted");
      return reply.code(503).send({ error: "ingest_unavailable" });
    }
  });

  app.post("/v1/memories/recall", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const parsed = RecallRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const body = parsed.data;
    const t0 = performance.now();

    let found: Awaited<ReturnType<typeof recall>>;
    try {
      found = await recall(
        { tx: deps.tx, embedder: deps.embedder },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        { query: body.query, maxHops: body.max_hops, maxForks: body.max_forks },
      );
    } catch (err) {
      req.log.error({ err }, "recall failed before streaming");
      return reply.code(503).send({ error: "recall_unavailable" });
    }
    const context = buildContext(found.notes, body.token_budget);
    const contextIds = context.refs.map((r) => r.id);

    // From here the response is a Server-Sent Events stream.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const ctrl = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) ctrl.abort();
    });
    const send = (event: string, data: unknown) => {
      if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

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
        req.log.error({ err }, "touch publish failed");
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
      ctrl.signal.addEventListener("abort", onClose, { once: true });
      try {
        for await (const token of source(draft.signal)) {
          modelTtftMs ??= performance.now() - t0;
          emit(gate.push(token));
          if (gate.blocked) {
            draft.abort();
            return "blocked";
          }
        }
        if (ctrl.signal.aborted) return "client_closed";
        emit(gate.flush());
        return gate.blocked ? "blocked" : "stop";
      } catch (err) {
        if (ctrl.signal.aborted) return "client_closed";
        req.log.error({ err }, "recall synthesis failed");
        // What the model produced before failing still goes out, gated.
        emit(gate.flush());
        if (gate.blocked) return "blocked";
        // Details stay in the server log: they can name internal hosts.
        send("error", { error: "synthesis_unavailable" });
        return "synthesis_error";
      } finally {
        ctrl.signal.removeEventListener("abort", onClose);
      }
    };

    const fromModel = (messages: ReturnType<typeof recallMessages>) => (signal: AbortSignal) =>
      chat.stream(messages, { maxTokens: maxAnswerTokens, signal });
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
      if (!gate.failClosed && context.refs.length > 0 && !ctrl.signal.aborted) {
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
    const finish:
      | "stop"
      | "no_context"
      | "client_closed"
      | "synthesis_error"
      | "governance_blocked" = blocked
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
      req.log.error({ err }, "post-check audit or touch finalisation failed");
    }

    send("governance_status", {
      phase: "final",
      post_check: outcome,
      tier_0_conflicts: violations.filter((v) => v.tier === 0).reduce((a, v) => a + v.count, 0),
      tier_1_flags: violations.filter((v) => v.tier === 1).reduce((a, v) => a + v.count, 0),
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
    res.end();
  });

  app.get<{ Params: { note_id: string }; Querystring: Record<string, string> }>(
    "/v1/graph/neighborhood/:note_id",
    async (req, reply) => {
      const caller = deps.authenticate(req.headers.authorization);
      if (!caller) return reply.code(401).send({ error: "unauthorized" });
      const id = req.params.note_id;
      if (!UUID_RE.test(id)) return reply.code(400).send({ error: "invalid_note_id" });
      const q = NeighborhoodQuery.safeParse(req.query);
      if (!q.success) return reply.code(400).send(invalid(q.error));
      try {
        const hood = await neighborhood(
          deps.tx,
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          id.toLowerCase(),
          { depth: q.data.depth, maxNodes: q.data.max_nodes },
        );
        if (!hood) return reply.code(404).send({ error: "not_found" });
        return hood;
      } catch (err) {
        req.log.error({ err }, "neighborhood read failed");
        return reply.code(503).send({ error: "graph_unavailable" });
      }
    },
  );

  app.post("/v1/workers/sleep-cycle/trigger", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const parsed = SleepTriggerRequest.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const { run, sleep_lag_minutes } = await requestSleepRun(
        deps.tx,
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        parsed.data,
      );
      // Queued for the worker, which claims runs between passes.
      return reply.code(202).send({
        job_id: run.id,
        status: run.status,
        jobs: run.jobs,
        dry_run: run.dry_run,
        sleep_lag_minutes,
        requested_at: run.created_at,
      });
    } catch (err) {
      req.log.error({ err }, "sleep trigger failed");
      return reply.code(503).send({ error: "sleep_unavailable" });
    }
  });

  app.get<{ Params: { id: string } }>("/v1/workers/sleep-cycle/:id", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: "invalid_job_id" });
    try {
      const run = await getSleepRun(
        deps.tx,
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        req.params.id.toLowerCase(),
      );
      if (!run) return reply.code(404).send({ error: "not_found" });
      const { id, tenant_id: _t, ...rest } = run;
      return { job_id: id, ...rest };
    } catch (err) {
      req.log.error({ err }, "sleep status read failed");
      return reply.code(503).send({ error: "sleep_unavailable" });
    }
  });

  app.get<{ Querystring: Record<string, string> }>("/v1/governance/audit", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const q = AuditListQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send(invalid(q.error));
    try {
      const items = await listAudit(
        deps.tx,
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        q.data,
      );
      const last = items.at(-1);
      return {
        status: q.data.status,
        // doc 04 field name; holds every row matching `status`.
        pending_escalations: items.map((a) => ({
          ...a,
          conflicted_note_id: a.target_table === "atomic_notes" ? a.target_id : null,
        })),
        next_before: items.length === q.data.limit && last ? last.audit_id : null,
      };
    } catch (err) {
      req.log.error({ err }, "audit list failed");
      return reply.code(503).send({ error: "audit_unavailable" });
    }
  });

  app.post<{ Params: { id: string } }>("/v1/governance/audit/:id/resolve", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    if (!caller.admin) return reply.code(403).send({ error: "admin_scope_required" });
    if (!/^[0-9]{1,18}$/.test(req.params.id))
      return reply.code(400).send({ error: "invalid_audit_id" });
    const parsed = AuditResolveRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const r = await resolveAudit(
        deps.tx,
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        req.params.id,
        parsed.data.action,
        parsed.data.reason,
      );
      return reply.code(201).send({ ...r, reviewer: caller.actor });
    } catch (err) {
      if (err instanceof AuditResolveError)
        return reply
          .code(err.code === "not_found" ? 404 : 409)
          .send({ error: err.code, message: err.message });
      req.log.error({ err }, "audit resolve failed");
      return reply.code(503).send({ error: "audit_unavailable" });
    }
  });

  return app;
}

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}
