/**
 * zettel-api (doc 04 §1). M2: POST /v1/memories/ingest. M3: POST
 * /v1/memories/recall (SSE) and GET /v1/graph/neighborhood/{note_id}. M5:
 * POST /v1/workers/sleep-cycle/trigger, GET /v1/workers/sleep-cycle/{id},
 * GET /v1/governance/audit, POST /v1/governance/audit/{id}/resolve.
 */
import type { ServerResponse } from "node:http";
import {
  defaultMetrics,
  defaultTracer,
  formatTraceparent,
  MAX_EXTERNAL_TARGETS,
  MAX_FORKS,
  MAX_HOPS,
  MEMORY_RINGS,
  type MetricsRegistry,
  parseTraceparent,
  RECALL_FIDELITIES,
  type SemanticVerifier,
  TOKEN_BUDGET,
  type Tracer,
} from "@zgres/core";
import {
  type ChatModel,
  type Embedder,
  type EscalationModel,
  type InterviewAgent,
  type KnowledgeExtractor,
  StubChat,
} from "@zgres/llm";
import type { BackfillSourceFactory } from "@zgres/sme";
import {
  AuditResolveError,
  CONTEXT_EFFICIENCY_MAX_DAYS,
  contextEfficiencySummary,
  createAuditCheckpoint,
  DEFAULT_SLEEP_JOBS,
  getGovernanceHealth,
  getSleepRun,
  ingestNote,
  listAudit,
  listAuditCheckpoints,
  listUserTenants,
  NEIGHBORHOOD_MAX_DEPTH,
  NEIGHBORHOOD_MAX_NODES,
  neighborhood,
  RouteSessionError,
  requestSleepRun,
  resolveAudit,
  SLEEP_JOBS,
  type TxRunner,
  UUID_RE,
} from "@zgres/store";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { z } from "zod";
import { type Caller, extractBearerToken, hasWorkspaceAdminRole } from "./auth.ts";
import { registerAuthRoutes } from "./auth-routes.ts";
import { registerConnectionRoutes } from "./connection-routes.ts";
import { registerDashboardRoutes } from "./dashboard-routes.ts";
import { runExternalHydrate } from "./external-hydration.ts";
import { registerImportRoutes } from "./import-routes.ts";
import { registerInterviewRoutes } from "./interview-routes.ts";
import type { JwtUser, SupabaseJwtVerifier } from "./jwt.ts";
import { registerProjectionRoutes } from "./projection-routes.ts";
import { type RecallSink, RecallUnavailable, runHydrate, runRecall } from "./recall-run.ts";
import { registerSettingsRoutes } from "./settings-routes.ts";
import { registerSmeRoutes, type SmeRouteOptions } from "./sme-routes.ts";

export * from "./auth.ts";
export * from "./external-hydration.ts";
export * from "./jwt.ts";
export * from "./recall-run.ts";

export const MAX_CONTENT_CHARS = 100_000;

export const IngestRequest = z.strictObject({
  content: z
    .string()
    .min(1)
    .max(MAX_CONTENT_CHARS)
    .refine((s) => s.trim().length > 0, "content must not be blank")
    // Postgres text cannot hold NUL; reject loudly rather than alter the input.
    .refine((s) => !s.includes("\u0000"), "content must not contain NUL characters"),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((s) => !s.includes("\u0000"), "summary must not contain NUL characters")
    .optional(),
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

export const RecallRequest = z
  .strictObject({
    query: z
      .string()
      .min(1)
      .max(MAX_QUERY_CHARS)
      .refine((s) => s.trim().length > 0, "query must not be blank")
      .refine((s) => !s.includes("\u0000"), "query must not contain NUL characters"),
    max_hops: bounded(MAX_HOPS),
    max_forks: bounded(MAX_FORKS),
    token_budget: bounded(TOKEN_BUDGET),
    // Low-fidelity recall mode (ADR-0006 D1): default "full" for backward compatibility.
    fidelity: z.enum(RECALL_FIDELITIES).default("full"),
    // include_governance_trace adds rule details to governance_status (M4).
    include_governance_trace: z.boolean().optional(),
    // Interactive decision-tree routing (M7, ADR-0001 D24).
    interactive: z.boolean().optional(),
    route_session_id: z.string().regex(UUID_RE, "route_session_id must be a UUID").optional(),
    selected_branch_id: z.string().regex(UUID_RE, "selected_branch_id must be a UUID").optional(),
    // LFC-4: the caller says it will execute a procedure (else inferred from the query).
    procedural_detail_required: z.boolean().optional(),
    // LFC-4: "pointer" (default) returns upstream pointers; "federate" (index
    // fidelity only) also fetches the 1-2 targeted upstream nodes through the
    // governed federation proxy.
    external_hydration: z.enum(["pointer", "federate"]).optional(),
  })
  .refine(
    (r) => Boolean(r.route_session_id) === Boolean(r.selected_branch_id),
    "route_session_id and selected_branch_id must be provided together",
  )
  .refine(
    (r) => r.external_hydration !== "federate" || r.fidelity === "index",
    'external_hydration "federate" requires fidelity "index"',
  );
export type RecallRequest = z.infer<typeof RecallRequest>;

export const MAX_HYDRATE_NOTES = 50;

export const HydrateRequest = z.strictObject({
  note_ids: z
    .array(z.string().regex(UUID_RE, "note_ids must contain UUIDs"))
    .min(1)
    .max(MAX_HYDRATE_NOTES)
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
  token_budget: bounded(TOKEN_BUDGET),
});
export type HydrateRequest = z.infer<typeof HydrateRequest>;

/** LFC-4 federation proxy: 1 to MAX_EXTERNAL_TARGETS projected cards per call. */
export const HydrateExternalRequest = z.strictObject({
  note_ids: z
    .array(z.string().regex(UUID_RE, "note_ids must contain UUIDs"))
    .min(1)
    .max(MAX_EXTERNAL_TARGETS)
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
  token_budget: bounded(TOKEN_BUDGET),
});
export type HydrateExternalRequest = z.infer<typeof HydrateExternalRequest>;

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

export const ContextEfficiencyQuery = z.strictObject({
  days: z.coerce.number().int().min(1).max(CONTEXT_EFFICIENCY_MAX_DAYS).default(7),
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
  /** Optional escalation model for the two-tier online cascade (ADR-0004 ESC-1). */
  escalation?: EscalationModel | null;
  /** Optional knowledge extractor override for CC-3 document imports (tests). */
  extractor?: KnowledgeExtractor | null;
  /** Optional onboarding interviewer override for CC-4 interview mode (tests). */
  interviewer?: InterviewAgent | null;
  /** Per-call timeout for escalation before falling back to `chat` (default 15 000 ms). */
  escalationTimeoutMs?: number;
  /** 32-byte master key for AES-256-GCM envelope encryption of tenant_secrets (ZG_SECRETS_KEY). */
  secretsMasterKey?: Buffer | null;
  /** Allowed hostnames for per-tenant escalation endpoints (ZG_ESCALATION_ALLOWED_HOSTS). */
  escalationAllowedHosts?: readonly string[];
  /** Optional fetch implementation for escalation connection tests and calls (tests). */
  escalationFetch?: typeof fetch;
  /** Optional hook invoked with background shadow-escalation promises (deterministic tests). */
  shadowExecHook?: (promise: Promise<void>) => void;
  /** Optional hook invoked with background platform backfill promises (deterministic tests). */
  backfillHook?: (promise: Promise<unknown>) => void;
  /** Optional backfill source factory override for CC-5 platform connections (tests). */
  backfillSourceFactory?: BackfillSourceFactory;
  /** Hosts the LFC-4 federation proxy may call (ZG_FEDERATION_ALLOWED_HOSTS; empty = off). */
  federationAllowedHosts?: readonly string[];
  /** Optional fetch for upstream MCP calls (tests). */
  federationFetch?: typeof fetch;
  /** Observes every upstream MCP call the federation proxy makes (tests, metrics). */
  federationCallHook?: (call: { url: string; tool: string; node_id: string }) => void;
  /** Upper bound on generated answer tokens. */
  maxAnswerTokens?: number;
  /** Maps the Authorization header to a caller, or null for 401. */
  authenticate: (authorization: string | undefined) => Caller | null;
  /** Optional Supabase Auth JWT verifier for human sign-in (CC-1, ADR-0005 D6). */
  jwtVerifier?: SupabaseJwtVerifier | null;
  /** Public Supabase client config exposed by GET /api/v1/auth/config (never secrets). */
  supabaseConfig?: { url?: string; anonKey?: string };
  /** SET LOCAL ROLE for request transactions (e.g. zg_api when the login role is broader). */
  dbRole?: string | undefined;
  /** Judge for semantic_veto rules with no deterministic predicate (never the answering model). */
  verifier?: SemanticVerifier;
  /** anchor:online_latency_budget: time the semantic verifier may take (default 250 ms). */
  semanticBudgetMs?: number;
  /** Publish reconsolidation touches (default true; the M4 bench turns it off for a baseline). */
  publishTouches?: boolean;
  /**
   * Public-demo mode: only reads and recall are served, recall records
   * nothing, and every other method is refused with 403 read_only. Pair it
   * with a READ ONLY TxRunner so Postgres enforces the same.
   */
  readOnly?: boolean;
  /**
   * Browser origins allowed to call this API cross-origin (ZG_CORS_ORIGINS),
   * e.g. a hosted Control Center pointed at a self-hosted server.
   */
  corsOrigins?: readonly string[];
  /** Opt-in Multi-Channel SME routes (/api/v1/*, ADR-0003 D4). */
  sme?: ({ enabled?: boolean } & SmeRouteOptions) | undefined;
  /** Optional Prometheus metrics registry (defaults to defaultMetrics). */
  metrics?: MetricsRegistry;
  /** Optional OpenTelemetry-compatible tracer (defaults to defaultTracer). */
  tracer?: Tracer;
}

export function buildServer(deps: ServerDeps, opts: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify({ bodyLimit: 1_048_576, ...opts });
  const chat = deps.chat ?? new StubChat();
  const metrics = deps.metrics ?? defaultMetrics;
  const tracer = deps.tracer ?? defaultTracer;

  app.addHook("onRequest", async (req, reply) => {
    const incoming = parseTraceparent(
      typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
    );
    const span = tracer.startSpan(`http ${req.method} ${req.url.split("?")[0]}`, {
      parent: incoming,
      attributes: { "http.method": req.method, "http.target": req.url.split("?")[0] ?? "/" },
    });
    (req as FastifyRequest & { _zgSpan?: ReturnType<Tracer["startSpan"]> })._zgSpan = span;
    reply.header("traceparent", formatTraceparent(span.context));
  });

  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url ?? req.url.split("?")[0] ?? "/";
    metrics.httpRequests.inc({
      method: req.method,
      route,
      status: String(reply.statusCode),
    });
    const span = (req as FastifyRequest & { _zgSpan?: ReturnType<Tracer["startSpan"]> })._zgSpan;
    if (span) {
      span.setAttribute("http.status_code", reply.statusCode);
      span.setStatus(reply.statusCode >= 500 ? "ERROR" : "OK");
      span.end();
    }
  });

  const cors = new Set(deps.corsOrigins ?? []);
  if (cors.size > 0) {
    app.addHook("onRequest", async (req, reply) => {
      const origin = req.headers.origin;
      if (!origin || !cors.has(origin)) return;
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "Origin");
      if (req.method !== "OPTIONS" || !req.headers["access-control-request-method"]) return;
      reply.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      reply.header(
        "access-control-allow-headers",
        "authorization, content-type, accept, x-tenant-id",
      );
      reply.header("access-control-max-age", "600");
      // Chrome Private Network Access: a public page calling localhost.
      if (req.headers["access-control-request-private-network"] === "true")
        reply.header("access-control-allow-private-network", "true");
      return reply.code(204).send();
    });
  }

  if (deps.readOnly) {
    app.addHook("onRequest", async (req, reply) => {
      const m = req.method;
      if (m === "GET" || m === "HEAD" || m === "OPTIONS") return;
      const path = req.url.split("?")[0];
      if (m === "POST" && (path === "/v1/memories/recall" || path === "/v1/memories/hydrate"))
        return;
      return reply.code(403).send({
        error: "read_only",
        message:
          "This is a read-only public demo. Connect your own server under Setup to add knowledge.",
      });
    });
  }

  app.get("/healthz", async () => ({
    ok: true,
    embedder: deps.embedder.model,
    chat: chat.model,
    ...(deps.readOnly ? { read_only: true } : {}),
  }));

  app.get("/metrics", async (_req, reply) => {
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return metrics.renderPrometheus();
  });

  app.post("/v1/memories/ingest", async (req, reply) => {
    const t0 = performance.now();
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    const parsed = IngestRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const result = await ingestNote(
        { tx: deps.tx, embedder: deps.embedder },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        parsed.data,
      );
      metrics.ingestDurationMs.observe(performance.now() - t0);
      return reply.code(201).send(result);
    } catch (err) {
      req.log.error({ err }, "ingest failed before the note was persisted");
      return reply.code(503).send({ error: "ingest_unavailable" });
    }
  });

  app.post("/v1/memories/recall", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    const parsed = RecallRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const ctrl = new AbortController();
    const out: { res: ServerResponse | null } = { res: null };
    const sink: RecallSink = {
      open() {
        // From here the response is a Server-Sent Events stream.
        reply.hijack();
        const r = reply.raw;
        out.res = r;
        // hijack() bypasses Fastify's header writing: carry over what hooks
        // set (CORS) by hand.
        const carried: Record<string, string | number | string[]> = {};
        for (const [k, v] of Object.entries(reply.getHeaders()))
          if (v !== undefined) carried[k] = v;
        r.writeHead(200, {
          ...carried,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        r.on("close", () => {
          if (!r.writableFinished) ctrl.abort();
        });
      },
      send(event, data) {
        if (
          event === "governance_status" &&
          data &&
          typeof data === "object" &&
          "post_check" in data &&
          typeof (data as { post_check?: unknown }).post_check === "string"
        ) {
          metrics.gateVerdicts.inc({ outcome: (data as { post_check: string }).post_check });
        }
        const r = out.res;
        if (r && !r.destroyed) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      },
    };
    const recallT0 = performance.now();
    try {
      await runRecall(deps, caller, parsed.data, sink, ctrl.signal, req.log);
      metrics.recallDurationMs.observe(performance.now() - recallT0);
    } catch (err) {
      if (!out.res && err instanceof RouteSessionError) {
        return reply.code(err.httpStatus).send({ error: err.code });
      }
      if (!out.res && err instanceof RecallUnavailable) {
        req.log.error({ err: err.cause }, "recall failed before streaming");
        return reply.code(503).send({ error: "recall_unavailable" });
      }
      req.log.error({ err }, "recall failed while streaming");
    }
    out.res?.end();
  });

  app.post("/v1/memories/hydrate", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    const parsed = HydrateRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      return await runHydrate(deps, caller, parsed.data, req.log);
    } catch (err) {
      req.log.error({ err }, "hydrate failed");
      return reply.code(503).send({ error: "hydrate_unavailable" });
    }
  });

  app.post("/v1/memories/hydrate-external", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    const parsed = HydrateExternalRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      return await runExternalHydrate(
        deps,
        caller,
        { ...parsed.data, trigger: "explicit" },
        req.log,
      );
    } catch (err) {
      req.log.error({ err }, "external hydrate failed");
      return reply.code(503).send({ error: "external_hydrate_unavailable" });
    }
  });

  app.get<{ Params: { note_id: string }; Querystring: Record<string, string> }>(
    "/v1/graph/neighborhood/:note_id",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok)
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      const { caller } = resolved;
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
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) return reply.code(403).send({ error: "insufficient_role" });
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
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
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

  // LFC-5: token telemetry summary for the caller's tenant (ADR-0006 LFC-5).
  app.get<{ Querystring: Record<string, string> }>(
    "/v1/metrics/context-efficiency",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok)
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      const { caller } = resolved;
      const q = ContextEfficiencyQuery.safeParse(req.query);
      if (!q.success) return reply.code(400).send(invalid(q.error));
      try {
        return await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          (db) => contextEfficiencySummary(db, { days: q.data.days }),
        );
      } catch (err) {
        req.log.error({ err }, "context efficiency read failed");
        return reply.code(503).send({ error: "metrics_unavailable" });
      }
    },
  );

  app.get<{ Querystring: Record<string, string> }>("/v1/governance/audit", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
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
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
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

  app.get("/v1/governance/health", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    try {
      const health = await getGovernanceHealth(deps.tx, {
        tenant: caller.tenant,
        actor: caller.actor,
        role: deps.dbRole,
      });
      for (const ring of MEMORY_RINGS) {
        metrics.ringNotes.set(health.rings.counts[ring], { tenant: caller.tenant, ring });
        metrics.ringRatio.set(health.rings.ratios[ring], { tenant: caller.tenant, ring });
      }
      metrics.groundTruthRatio.set(health.ground_truth.overall_verified_ratio, {
        tenant: caller.tenant,
      });
      metrics.sleepLagMinutes.set(health.sleep.sleep_lag_minutes, { tenant: caller.tenant });
      return health;
    } catch (err) {
      req.log.error({ err }, "governance health read failed");
      return reply.code(503).send({ error: "health_unavailable" });
    }
  });

  app.get<{ Querystring: { limit?: string } }>(
    "/v1/governance/audit/checkpoints",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok)
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      const { caller } = resolved;
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return reply.code(400).send({ error: "invalid_limit" });
      }
      try {
        const checkpoints = await listAuditCheckpoints(
          deps.tx,
          { actor: caller.actor, role: deps.dbRole },
          limit,
        );
        metrics.merkleCheckpoints.set(checkpoints.length);
        return { checkpoints };
      } catch (err) {
        req.log.error({ err }, "audit checkpoints list failed");
        return reply.code(503).send({ error: "audit_unavailable" });
      }
    },
  );

  app.post("/v1/governance/audit/checkpoints", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok)
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    const { caller } = resolved;
    if (!caller.admin) return reply.code(403).send({ error: "admin_scope_required" });
    try {
      const checkpoint = await createAuditCheckpoint(deps.tx, {
        actor: caller.actor,
        role: deps.dbRole,
      });
      return reply.code(201).send(checkpoint);
    } catch (err) {
      req.log.error({ err }, "audit checkpoint creation failed");
      return reply.code(503).send({ error: "audit_unavailable" });
    }
  });

  registerAuthRoutes(app, deps);
  registerSettingsRoutes(app, deps);
  registerImportRoutes(app, deps);
  registerDashboardRoutes(app, deps);
  registerInterviewRoutes(app, deps);
  registerConnectionRoutes(app, deps);
  registerProjectionRoutes(app, deps);

  const smeEnabled = deps.sme?.enabled ?? process.env.ZG_SME_ENABLED === "true";
  if (smeEnabled) {
    registerSmeRoutes(app, deps, deps.sme);
  }

  return app;
}

export type CallerResolution =
  | { ok: true; caller: Caller }
  | { ok: false; status: number; error: string; message?: string };

/** Verifies a Supabase Auth JWT on the request without requiring an active tenant. */
export async function resolveJwtUser(
  deps: ServerDeps,
  req: FastifyRequest,
): Promise<JwtUser | null> {
  if (!deps.jwtVerifier?.configured) return null;
  const token = extractBearerToken(req.headers.authorization);
  if (!token) return null;
  return deps.jwtVerifier.verifyToken(token);
}

/**
 * Authenticates a request via API key (sync) or Supabase Auth JWT (async + tenant_members lookup).
 * For JWT callers, honors `X-Tenant-Id` only when the user is a member of that tenant.
 */
export async function resolveCaller(
  deps: ServerDeps,
  req: FastifyRequest,
): Promise<CallerResolution> {
  const apiCaller = deps.authenticate(req.headers.authorization);
  if (apiCaller) return { ok: true, caller: { authKind: "api_key", ...apiCaller } };

  const jwtUser = await resolveJwtUser(deps, req);
  if (!jwtUser) return { ok: false, status: 401, error: "unauthorized" };

  const rawTenantHeader = req.headers["x-tenant-id"];
  const requestedTenant =
    typeof rawTenantHeader === "string" ? rawTenantHeader.trim().toLowerCase() : "";
  if (requestedTenant && !UUID_RE.test(requestedTenant)) {
    return { ok: false, status: 400, error: "invalid_tenant_id" };
  }

  try {
    const memberships = await deps.tx(
      { tenant: null, actor: `user:${jwtUser.userId}`, role: deps.dbRole },
      (db) => listUserTenants(db, jwtUser.userId),
    );
    const chosen = requestedTenant
      ? memberships.find((m) => m.tenant_id.toLowerCase() === requestedTenant)
      : ((jwtUser.appMetadataTenantId
          ? memberships.find((m) => m.tenant_id.toLowerCase() === jwtUser.appMetadataTenantId)
          : undefined) ?? memberships[0]);

    if (!chosen) {
      if (requestedTenant) {
        return {
          ok: false,
          status: 403,
          error: "tenant_forbidden",
          message: "You are not a member of the requested SME.",
        };
      }
      return {
        ok: false,
        status: 403,
        error: "no_tenant_membership",
        message: "Create or join an SME workspace first.",
      };
    }

    return {
      ok: true,
      caller: {
        tenant: chosen.tenant_id.toLowerCase(),
        actor: `user:${jwtUser.userId}`,
        admin: chosen.role === "owner" || chosen.role === "admin",
        authKind: "jwt",
        userId: jwtUser.userId,
        email: jwtUser.email || chosen.email,
        displayName: jwtUser.displayName ?? chosen.display_name,
        memberRole: chosen.role,
      },
    };
  } catch (err) {
    req.log.error({ err }, "tenant membership lookup failed");
    return { ok: false, status: 503, error: "auth_unavailable" };
  }
}

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}
