/**
 * Opt-in Multi-Channel SME REST routes (doc 06 §6; ADR-0003 D4).
 *
 * SME-1 ships POST /api/v1/events/ingest and GET /api/v1/memory/graph.
 */
import {
  ChannelEvent,
  getMemoryGraph,
  ingestChannelEvent,
  SimulatorAdapter,
  SME_RING_TIERS,
  type SmeRingTier,
} from "@zgres/sme";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerDeps } from "./server.ts";

export interface SmeRouteOptions {
  /** When true, Flow A passive messages persist inline instead of queueing. */
  processPassiveInline?: boolean;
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

export function registerSmeRoutes(
  app: FastifyInstance,
  deps: ServerDeps,
  opts: SmeRouteOptions = {},
): void {
  const simulator = new SimulatorAdapter();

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
          processPassiveInline: opts.processPassiveInline,
        },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        event,
      );
      return reply.code(200).send(result);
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
}
