/**
 * LFC-3 REST routes: external context-graph projection (ADR-0006 D3, D5).
 *
 *   GET  /api/v1/projections        projection sources with last result (any member)
 *   POST /api/v1/projections/sync   project one `zgres.process_graph.v1` export
 *                                   (owner/admin, or an admin-scoped API key)
 *
 * The graph is untrusted input (ADR-0005 D5): it is validated strictly in
 * @zgres/core before anything is written, and a 400 lists every issue.
 */
import { ProjectionValidationError } from "@zgres/core";
import { listExternalGraphSources, syncExternalGraph } from "@zgres/store";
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
}
