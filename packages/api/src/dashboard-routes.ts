/**
 * CC-6 Control Center dashboard routes (read-only, any workspace member):
 *   GET /api/v1/dashboards/morning-diff?since_hours=24
 * Audit history uses GET /v1/governance/audit?status=all; the KPI view uses
 * GET /api/v1/metrics/deflection (with its CC-6 by_platform and daily fields).
 */
import { getMorningDiff, MORNING_DIFF_MAX_HOURS } from "@zgres/store";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { resolveCaller, type ServerDeps } from "./server.ts";

export const MorningDiffQuery = z.strictObject({
  tenant_id: z.string().uuid().optional(),
  since_hours: z.coerce.number().int().min(1).max(MORNING_DIFF_MAX_HOURS).default(24),
});

export function registerDashboardRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get<{ Querystring: Record<string, string> }>(
    "/api/v1/dashboards/morning-diff",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok)
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      const { caller } = resolved;
      const q = MorningDiffQuery.safeParse(req.query);
      if (!q.success)
        return reply.code(400).send({
          error: "invalid_request",
          issues: q.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        });
      if (q.data.tenant_id && q.data.tenant_id !== caller.tenant)
        return reply.code(403).send({ error: "tenant_mismatch" });
      try {
        return await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          (db) => getMorningDiff(db, q.data.since_hours),
        );
      } catch (err) {
        req.log.error({ err }, "morning diff failed");
        return reply.code(503).send({ error: "dashboard_unavailable" });
      }
    },
  );
}
