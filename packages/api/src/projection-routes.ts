/**
 * LFC-3 REST routes: external context-graph projection (ADR-0006 D3, D5).
 *
 *   GET  /api/v1/projections        projection sources with last result (any member)
 *   POST /api/v1/projections/sync   project one `zgres.process_graph.v1` export
 *                                   (owner/admin, or an admin-scoped API key)
 *   PUT  /api/v1/projections/:id/federation
 *                                   LFC-4 federation proxy config for one source
 *                                   (owner/admin, or an admin-scoped API key)
 *
 * The graph is untrusted input (ADR-0005 D5): it is validated strictly in
 * @zgres/core before anything is written, and a 400 lists every issue.
 */
import { ProjectionValidationError } from "@zgres/core";
import {
  FederationConfigError,
  listExternalGraphSources,
  setFederationConfig,
  syncExternalGraph,
} from "@zgres/store";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type Caller, hasWorkspaceAdminRole } from "./auth.ts";
import { resolveCaller, type ServerDeps } from "./server.ts";

const SyncBody = z.strictObject({
  graph: z.unknown(),
  fetch_url: z
    .string()
    .trim()
    .max(2048)
    .regex(/^https:\/\//, "fetch_url must be https")
    .nullable()
    .optional(),
  sync_interval_min: z.number().int().min(5).max(10_080).optional(),
  force: z.boolean().default(false),
});

const FederationBody = z
  .strictObject({
    url: z
      .string()
      .trim()
      .max(2048)
      .regex(/^https?:\/\//, "url must be http(s); http is accepted for local endpoints only")
      .nullable()
      .optional(),
    tool: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,64}$/)
      .optional(),
    secret_name: z.string().trim().min(1).max(128).nullable().optional(),
    timeout_ms: z.number().int().min(500).max(60_000).optional(),
    enabled: z.boolean().optional(),
    external_egress_consent: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "nothing to change");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function zgDenied(err: unknown): string | null {
  if (!(err instanceof Error) || (err as { code?: string }).code !== "ZG000") return null;
  const m = /^(ERR-[A-Z0-9-]+)/.exec(err.message);
  return m?.[1] ?? "ERR-DENIED";
}

export function registerProjectionRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const caller = async (
    req: FastifyRequest,
    reply: FastifyReply,
    adminOnly: boolean,
  ): Promise<Caller | null> => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
      return null;
    }
    if (adminOnly && !hasWorkspaceAdminRole(resolved.caller, true)) {
      reply.code(403).send({
        error: "forbidden",
        message:
          "Only workspace owners and admins (or an admin-scoped API key) can project graphs.",
      });
      return null;
    }
    return resolved.caller;
  };
  const ctxOf = (c: Caller) => ({ tenant: c.tenant, actor: c.actor, role: deps.dbRole });

  app.get("/api/v1/projections", async (req, reply) => {
    const c = await caller(req, reply, false);
    if (!c) return;
    const sources = await deps.tx(ctxOf(c), (db) => listExternalGraphSources(db));
    return reply.send({ sources });
  });

  app.post("/api/v1/projections/sync", { bodyLimit: 6 * 1024 * 1024 }, async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    const parsed = SyncBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    try {
      const result = await syncExternalGraph(deps, ctxOf(c), parsed.data.graph, {
        fetchUrl: parsed.data.fetch_url,
        syncIntervalMin: parsed.data.sync_interval_min,
        force: parsed.data.force,
      });
      return reply.send(result);
    } catch (err) {
      if (err instanceof ProjectionValidationError) {
        return reply.code(400).send({ error: "invalid_graph", issues: err.issues });
      }
      throw err;
    }
  });

  app.put<{ Params: { id: string } }>("/api/v1/projections/:id/federation", async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(404).send({ error: "not_found" });
    const parsed = FederationBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    try {
      const cfg = await deps.tx(ctxOf(c), (db) =>
        setFederationConfig(db, req.params.id, parsed.data),
      );
      return reply.send(cfg);
    } catch (err) {
      if (err instanceof FederationConfigError) {
        return reply.code(err.code === "not_found" ? 404 : 400).send({ error: err.code });
      }
      const denied = zgDenied(err);
      if (denied === "ERR-EGRESS-CONSENT") {
        return reply.code(409).send({
          error: "egress_consent_required",
          message:
            "Record external_egress_consent before enabling federation to a hosted endpoint.",
        });
      }
      if (denied) return reply.code(400).send({ error: "invalid_federation_config", code: denied });
      if ((err as { code?: string }).code === "23514") {
        return reply.code(400).send({ error: "invalid_federation_config" });
      }
      throw err;
    }
  });
}
