/**
 * CC-1 Human Auth, SME Workspace, and Tenant Member REST routes (ADR-0005 D1, D6).
 *
 * - GET    /api/v1/auth/config                           (public auth/Supabase config for SPA)
 * - GET    /api/v1/auth/me                               (authenticated user + SME memberships)
 * - GET    /api/v1/tenants                               (list caller's SMEs)
 * - POST   /api/v1/tenants                               (create new SME with caller as owner)
 * - GET    /api/v1/tenants/:tenant_id/members            (list members of active SME)
 * - POST   /api/v1/tenants/:tenant_id/members            (add member: owner/admin)
 * - PATCH  /api/v1/tenants/:tenant_id/members/:member_id (update role: owner/admin)
 * - DELETE /api/v1/tenants/:tenant_id/members/:member_id (remove member: owner/admin)
 */
import {
  addTenantMember,
  createTenantWithOwner,
  listTenantMembers,
  listUserTenants,
  removeTenantMember,
  TENANT_MEMBER_ROLES,
  UUID_RE,
  updateTenantMemberRole,
} from "@zgres/store";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hasWorkspaceAdminRole } from "./auth.ts";
import { resolveCaller, resolveJwtUser, type ServerDeps } from "./server.ts";

function isZgError(err: unknown, prefix: string): boolean {
  return (
    err instanceof Error &&
    (err as { code?: string }).code === "ZG000" &&
    err.message.includes(prefix)
  );
}

const CHANNELS = ["discord", "slack", "sms", "email", "simulator", "clickup"] as const;

const CreateTenantBody = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((s) => !s.includes("\u0000"), "name must not contain NUL"),
  founder_preferred_channel: z.enum(CHANNELS).default("simulator"),
});

const AddMemberBody = z.strictObject({
  user_id: z.string().trim().min(1).max(128),
  email: z.string().trim().email().max(255),
  display_name: z.string().trim().min(1).max(120).optional(),
  role: z.enum(TENANT_MEMBER_ROLES).default("member"),
});

const UpdateMemberRoleBody = z.strictObject({
  role: z.enum(TENANT_MEMBER_ROLES),
});

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

export function registerAuthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // Public endpoint so the SPA knows whether Supabase Auth sign-in is enabled.
  app.get("/api/v1/auth/config", async () => ({
    supabase_auth_enabled: Boolean(deps.jwtVerifier?.configured),
    supabase_url: deps.supabaseConfig?.url ?? null,
    supabase_anon_key: deps.supabaseConfig?.anonKey ?? null,
    read_only: Boolean(deps.readOnly),
  }));

  app.get("/api/v1/auth/me", async (req, reply) => {
    const apiCaller = deps.authenticate(req.headers.authorization);
    if (apiCaller) {
      let tenantName: string | null = null;
      try {
        tenantName = await deps.tx(
          { tenant: apiCaller.tenant, actor: apiCaller.actor, role: deps.dbRole },
          async (db) => {
            const { rows } = await db.query<{ name: string }>(
              "SELECT name FROM tenants WHERE id = $1",
              [apiCaller.tenant],
            );
            return rows[0]?.name ?? null;
          },
        );
      } catch {
        // Fallback when tenant has no row in `tenants` table yet.
      }
      return {
        auth_kind: "api_key",
        user: {
          id: apiCaller.actor,
          email: null,
          display_name: apiCaller.actor,
        },
        tenants: [
          {
            tenant_id: apiCaller.tenant,
            tenant_name: tenantName ?? `SME ${apiCaller.tenant.slice(0, 8)}`,
            role: apiCaller.admin ? "admin" : "member",
          },
        ],
      };
    }

    const jwtUser = await resolveJwtUser(deps, req);
    if (!jwtUser) return reply.code(401).send({ error: "unauthorized" });
    try {
      const memberships = await deps.tx(
        { tenant: null, actor: `user:${jwtUser.userId}`, role: deps.dbRole },
        (db) => listUserTenants(db, jwtUser.userId),
      );
      return {
        auth_kind: "jwt",
        user: {
          id: jwtUser.userId,
          email: jwtUser.email,
          display_name: jwtUser.displayName,
        },
        tenants: memberships,
      };
    } catch (err) {
      req.log.error({ err }, "auth/me lookup failed");
      return reply.code(503).send({ error: "auth_unavailable" });
    }
  });

  app.get("/api/v1/tenants", async (req, reply) => {
    const apiCaller = deps.authenticate(req.headers.authorization);
    if (apiCaller) {
      try {
        const name = await deps.tx(
          { tenant: apiCaller.tenant, actor: apiCaller.actor, role: deps.dbRole },
          async (db) => {
            const { rows } = await db.query<{ name: string; founder_preferred_channel: string }>(
              "SELECT name, founder_preferred_channel FROM tenants WHERE id = $1",
              [apiCaller.tenant],
            );
            return rows[0] ?? null;
          },
        );
        return {
          tenants: [
            {
              tenant_id: apiCaller.tenant,
              tenant_name: name?.name ?? `SME ${apiCaller.tenant.slice(0, 8)}`,
              role: apiCaller.admin ? "admin" : "member",
              founder_preferred_channel: name?.founder_preferred_channel ?? "simulator",
            },
          ],
        };
      } catch (err) {
        req.log.error({ err }, "tenants list failed");
        return reply.code(503).send({ error: "tenants_unavailable" });
      }
    }

    const jwtUser = await resolveJwtUser(deps, req);
    if (!jwtUser) return reply.code(401).send({ error: "unauthorized" });
    try {
      const tenants = await deps.tx(
        { tenant: null, actor: `user:${jwtUser.userId}`, role: deps.dbRole },
        (db) => listUserTenants(db, jwtUser.userId),
      );
      return { tenants };
    } catch (err) {
      req.log.error({ err }, "tenants list failed");
      return reply.code(503).send({ error: "tenants_unavailable" });
    }
  });

  app.post("/api/v1/tenants", async (req, reply) => {
    const jwtUser = await resolveJwtUser(deps, req);
    if (!jwtUser) {
      const apiCaller = deps.authenticate(req.headers.authorization);
      if (apiCaller) {
        return reply.code(403).send({
          error: "human_auth_required",
          message: "Creating a new SME workspace requires a signed-in user session.",
        });
      }
      return reply.code(401).send({ error: "unauthorized" });
    }
    if (!jwtUser.email) {
      return reply.code(400).send({
        error: "missing_email",
        message: "Authenticated user token must include an email claim.",
      });
    }
    const parsed = CreateTenantBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    try {
      const created = await deps.tx(
        { tenant: null, actor: `user:${jwtUser.userId}`, role: deps.dbRole },
        (db) =>
          createTenantWithOwner(db, {
            name: parsed.data.name,
            userId: jwtUser.userId,
            email: jwtUser.email,
            displayName: jwtUser.displayName,
            founderPreferredChannel: parsed.data.founder_preferred_channel,
          }),
      );
      return reply.code(201).send(created);
    } catch (err) {
      if (isZgError(err, "ERR-TENANT-INVALID")) {
        return reply.code(400).send({ error: "invalid_request", message: (err as Error).message });
      }
      req.log.error({ err }, "tenant creation failed");
      return reply.code(503).send({ error: "tenants_unavailable" });
    }
  });

  app.get<{ Params: { tenant_id: string } }>(
    "/api/v1/tenants/:tenant_id/members",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      }
      const { caller } = resolved;
      const targetTenant = req.params.tenant_id.toLowerCase();
      if (!UUID_RE.test(targetTenant)) {
        return reply.code(400).send({ error: "invalid_tenant_id" });
      }
      if (targetTenant !== caller.tenant) {
        return reply.code(403).send({ error: "tenant_forbidden" });
      }
      try {
        const members = await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          (db) => listTenantMembers(db),
        );
        return { tenant_id: caller.tenant, members };
      } catch (err) {
        req.log.error({ err }, "list members failed");
        return reply.code(503).send({ error: "members_unavailable" });
      }
    },
  );

  app.post<{ Params: { tenant_id: string } }>(
    "/api/v1/tenants/:tenant_id/members",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      }
      const { caller } = resolved;
      const targetTenant = req.params.tenant_id.toLowerCase();
      if (!UUID_RE.test(targetTenant)) {
        return reply.code(400).send({ error: "invalid_tenant_id" });
      }
      if (targetTenant !== caller.tenant) {
        return reply.code(403).send({ error: "tenant_forbidden" });
      }
      if (!hasWorkspaceAdminRole(caller)) {
        return reply.code(403).send({ error: "insufficient_role" });
      }
      const parsed = AddMemberBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
      if (
        parsed.data.role === "owner" &&
        caller.authKind === "jwt" &&
        caller.memberRole !== "owner"
      ) {
        return reply.code(403).send({
          error: "owner_role_required",
          message: "Only an owner can grant the owner role.",
        });
      }

      try {
        const member = await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          (db) =>
            addTenantMember(db, {
              tenantId: caller.tenant,
              userId: parsed.data.user_id,
              email: parsed.data.email,
              displayName: parsed.data.display_name,
              role: parsed.data.role,
            }),
        );
        return reply.code(201).send(member);
      } catch (err) {
        const pgCode = (err as { code?: string }).code;
        if (pgCode === "23505") {
          return reply.code(409).send({
            error: "member_already_exists",
            message: "This user or email is already a member of the SME.",
          });
        }
        req.log.error({ err }, "add member failed");
        return reply.code(503).send({ error: "members_unavailable" });
      }
    },
  );

  app.patch<{ Params: { tenant_id: string; member_id: string } }>(
    "/api/v1/tenants/:tenant_id/members/:member_id",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      }
      const { caller } = resolved;
      const targetTenant = req.params.tenant_id.toLowerCase();
      const memberId = req.params.member_id.toLowerCase();
      if (!UUID_RE.test(targetTenant)) return reply.code(400).send({ error: "invalid_tenant_id" });
      if (!UUID_RE.test(memberId)) return reply.code(400).send({ error: "invalid_member_id" });
      if (targetTenant !== caller.tenant)
        return reply.code(403).send({ error: "tenant_forbidden" });
      if (!hasWorkspaceAdminRole(caller)) {
        return reply.code(403).send({ error: "insufficient_role" });
      }
      const parsed = UpdateMemberRoleBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

      if (
        parsed.data.role === "owner" &&
        caller.authKind === "jwt" &&
        caller.memberRole !== "owner"
      ) {
        return reply.code(403).send({
          error: "owner_role_required",
          message: "Only an owner can grant the owner role.",
        });
      }

      try {
        const updated = await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          async (db) => {
            if (caller.authKind === "jwt" && caller.memberRole !== "owner") {
              const existing = await db.query<{ role: string }>(
                "SELECT role FROM tenant_members WHERE id = $1",
                [memberId],
              );
              if (existing.rows[0]?.role === "owner") {
                return "owner_protected" as const;
              }
            }
            return updateTenantMemberRole(db, memberId, parsed.data.role);
          },
        );
        if (updated === "owner_protected") {
          return reply.code(403).send({
            error: "owner_role_required",
            message: "Only an owner can modify another owner.",
          });
        }
        if (!updated) return reply.code(404).send({ error: "member_not_found" });
        return updated;
      } catch (err) {
        if (isZgError(err, "ERR-LAST-OWNER")) {
          return reply.code(409).send({
            error: "last_owner",
            message: "Cannot demote the last owner of this SME.",
          });
        }
        req.log.error({ err }, "update member role failed");
        return reply.code(503).send({ error: "members_unavailable" });
      }
    },
  );

  app.delete<{ Params: { tenant_id: string; member_id: string } }>(
    "/api/v1/tenants/:tenant_id/members/:member_id",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      }
      const { caller } = resolved;
      const targetTenant = req.params.tenant_id.toLowerCase();
      const memberId = req.params.member_id.toLowerCase();
      if (!UUID_RE.test(targetTenant)) return reply.code(400).send({ error: "invalid_tenant_id" });
      if (!UUID_RE.test(memberId)) return reply.code(400).send({ error: "invalid_member_id" });
      if (targetTenant !== caller.tenant)
        return reply.code(403).send({ error: "tenant_forbidden" });
      if (!hasWorkspaceAdminRole(caller)) {
        return reply.code(403).send({ error: "insufficient_role" });
      }

      try {
        const result = await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          async (db) => {
            if (caller.authKind === "jwt" && caller.memberRole !== "owner") {
              const existing = await db.query<{ role: string }>(
                "SELECT role FROM tenant_members WHERE id = $1",
                [memberId],
              );
              if (existing.rows[0]?.role === "owner") {
                return "owner_protected" as const;
              }
            }
            return removeTenantMember(db, memberId);
          },
        );
        if (result === "owner_protected") {
          return reply.code(403).send({
            error: "owner_role_required",
            message: "Only an owner can remove an owner.",
          });
        }
        if (!result) return reply.code(404).send({ error: "member_not_found" });
        return { deleted: true, member_id: memberId };
      } catch (err) {
        if (isZgError(err, "ERR-LAST-OWNER")) {
          return reply.code(409).send({
            error: "last_owner",
            message: "Cannot remove the last owner of this SME.",
          });
        }
        req.log.error({ err }, "remove member failed");
        return reply.code(503).send({ error: "members_unavailable" });
      }
    },
  );
}
