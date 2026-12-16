/**
 * Opt-in Multi-Channel SME REST routes (doc 06 §6; ADR-0003 D4, D5).
 *
 * SME-1: POST /api/v1/events/ingest, GET /api/v1/memory/graph
 * SME-2: GET /api/v1/escalations, POST /api/v1/escalations/:id/resolve
 */
import {
  type AdapterRegistry,
  ChannelEvent,
  ESCALATION_STATUSES,
  EscalationConflictError,
  EscalationForbiddenError,
  EscalationNotFoundError,
  type EscalationStatus,
  EscalationValidationError,
  getMemoryGraph,
  ingestChannelEvent,
  listEscalations,
  resolveEscalation,
  SimulatorAdapter,
  SME_RING_TIERS,
  type SmeRingTier,
} from "@zgres/sme";
import { UUID_RE } from "@zgres/store";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerDeps } from "./server.ts";

export interface SmeRouteOptions {
  /** When true, Flow A passive messages persist inline instead of queueing. */
  processPassiveInline?: boolean;
  /** Optional channel adapters for outbound dispatch (simulator is registered by default). */
  adapters?: AdapterRegistry;
  /** Sync latency budget in ms for direct_query before returning accepted_async (default 1500). */
  syncBudgetMs?: number;
  /** Override deterministic confidence gate threshold (default 0.85). */
  confidenceThreshold?: number;
}

const VALID_TIERS = new Set<string>(SME_RING_TIERS);

const MemoryGraphQuerySchema = z.strictObject({
  tenant_id: z.string().uuid().optional(),
  tier: z
    .string()
    .optional()
    .transform((raw) => {
      if (!raw) return undefined;
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    })
    .refine(
      (tiers) => !tiers || tiers.every((t) => VALID_TIERS.has(t)),
      `tier must be a comma-separated list of ${SME_RING_TIERS.join(", ")}`,
    ),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const EscalationsListQuerySchema = z.strictObject({
  tenant_id: z.string().uuid().optional(),
  status: z.enum(ESCALATION_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
});

const EscalationResolveBodySchema = z.strictObject({
  action: z.enum(["approve", "edit", "reject"]),
  content: z
    .string()
    .max(100_000)
    .refine((s) => !s.includes("\u0000"), "content must not contain NUL characters")
    .optional(),
  title: z.string().trim().min(1).max(255).optional(),
  resolver_identity_id: z.string().uuid().optional(),
});

export function registerSmeRoutes(
  app: FastifyInstance,
  deps: ServerDeps,
  opts: SmeRouteOptions = {},
): void {
  const simulator =
    (opts.adapters?.simulator as SimulatorAdapter | undefined) ?? new SimulatorAdapter();
  const adapters: AdapterRegistry = { simulator, ...opts.adapters };
  const envBudget = process.env.ZG_SME_SYNC_BUDGET_MS
    ? Number(process.env.ZG_SME_SYNC_BUDGET_MS)
    : undefined;
  const syncBudgetMs = opts.syncBudgetMs ?? envBudget;

  app.post("/api/v1/events/ingest", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;

    // Caller's authenticated tenant is authoritative; reject cross-tenant payloads.
    if (typeof body.tenant_id === "string" && body.tenant_id !== caller.tenant) {
      return reply.code(403).send({ error: "tenant_mismatch" });
    }

    let event: ChannelEvent;
    try {
      const withTenant: Record<string, unknown> = { ...body, tenant_id: caller.tenant };
      if (withTenant.platform === undefined || withTenant.platform === "simulator") {
        event = await simulator.normalizeInbound({
          headers: req.headers,
          rawBody: "",
          body: withTenant,
          url: req.url,
        });
      } else {
        event = ChannelEvent.parse(withTenant);
      }
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply.code(400).send({
          error: "invalid_request",
          issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        });
      }
      return reply.code(400).send({ error: "invalid_request" });
    }

    try {
      const result = await ingestChannelEvent(
        {
          tx: deps.tx,
          embedder: deps.embedder,
          chat: deps.chat,
          adapters,
          syncBudgetMs,
          confidenceThreshold: opts.confidenceThreshold,
          processPassiveInline: opts.processPassiveInline,
          onAsyncError: (err, ev) => {
            req.log.error({ err, event_id: ev.event_id }, "sme async direct_query failed");
          },
        },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        event,
      );
      return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
    } catch (err) {
      req.log.error({ err }, "sme event ingest failed");
      return reply.code(503).send({ error: "sme_ingest_unavailable" });
    }
  });

  app.get<{ Querystring: Record<string, string> }>("/api/v1/memory/graph", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });

    const parsed = MemoryGraphQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    if (parsed.data.tenant_id && parsed.data.tenant_id !== caller.tenant) {
      return reply.code(403).send({ error: "tenant_mismatch" });
    }

    try {
      const graph = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) =>
          getMemoryGraph(db, {
            tiers: parsed.data.tier as SmeRingTier[] | undefined,
            limit: parsed.data.limit,
          }),
      );
      return reply.code(200).send(graph);
    } catch (err) {
      req.log.error({ err }, "sme memory graph query failed");
      return reply.code(503).send({ error: "sme_graph_unavailable" });
    }
  });

  app.get<{ Querystring: Record<string, string> }>("/api/v1/escalations", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });

    const parsed = EscalationsListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    if (parsed.data.tenant_id && parsed.data.tenant_id !== caller.tenant) {
      return reply.code(403).send({ error: "tenant_mismatch" });
    }

    try {
      const rows = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) =>
          listEscalations(db, {
            status: parsed.data.status as EscalationStatus | undefined,
            limit: parsed.data.limit,
          }),
      );
      return reply.code(200).send({
        escalations: rows.map((e) => ({
          ...e,
          question: e.employee_question,
        })),
      });
    } catch (err) {
      req.log.error({ err }, "sme escalations list failed");
      return reply.code(503).send({ error: "sme_escalations_unavailable" });
    }
  });

  app.post<{ Params: { id: string } }>("/api/v1/escalations/:id/resolve", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });

    if (!UUID_RE.test(req.params.id)) {
      return reply.code(400).send({ error: "invalid_request", message: "id must be a UUID" });
    }

    const parsed = EscalationResolveBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }

    try {
      const result = await resolveEscalation(
        { tx: deps.tx, embedder: deps.embedder, adapters },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        {
          escalationId: req.params.id,
          action: parsed.data.action,
          content: parsed.data.content,
          title: parsed.data.title,
          resolverIdentityId: parsed.data.resolver_identity_id,
          resolverInternalUserId: caller.actor,
        },
      );
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof EscalationValidationError) {
        return reply.code(400).send({ error: "invalid_request", message: err.message });
      }
      if (err instanceof EscalationForbiddenError) {
        return reply.code(403).send({ error: "forbidden", message: err.message });
      }
      if (err instanceof EscalationNotFoundError) {
        return reply.code(404).send({ error: "not_found", message: err.message });
      }
      if (err instanceof EscalationConflictError) {
        return reply.code(409).send({ error: "conflict", message: err.message });
      }
      req.log.error({ err }, "sme escalation resolve failed");
      return reply.code(503).send({ error: "sme_resolve_unavailable" });
    }
  });
}
