/**
 * CC-2 & ADR-0004 ESC-4 REST routes:
 *   Workspace profile, write-only encrypted tenant secrets, teacher policy,
 *   and per-tenant escalation model configuration, connection test, consent,
 *   and shadow report.
 *
 * Workspace routes (authenticated SME member; writes require owner/admin):
 *   GET    /api/v1/settings/profile
 *   PATCH  /api/v1/settings/profile
 *   GET    /api/v1/secrets
 *   PUT    /api/v1/secrets/:name
 *   DELETE /api/v1/secrets/:name
 *   GET    /api/v1/settings/teacher
 *   PUT    /api/v1/settings/teacher
 *   POST   /api/v1/settings/teacher/consent
 *   GET    /api/v1/settings/escalation
 *   PUT    /api/v1/settings/escalation
 *   POST   /api/v1/settings/escalation/consent
 *   POST   /api/v1/settings/escalation/test
 *   GET    /api/v1/settings/escalation/shadow-report
 *
 * Operator admin routes (ADR-0004 ESC-4; require admin API key scope):
 *   GET    /v1/admin/tenants/:id/escalation
 *   PUT    /v1/admin/tenants/:id/escalation
 *   POST   /v1/admin/tenants/:id/escalation/consent
 *   POST   /v1/admin/tenants/:id/escalation/test
 *   GET    /v1/admin/tenants/:id/escalation/shadow-report
 */
import {
  buildEscalationModel,
  checkModelFamilyConsistency,
  isLocalEscalationEndpoint,
  parseAllowedEscalationHosts,
  testEscalationConnection,
  validateEscalationEndpoint,
} from "@zgres/llm";
import {
  checkCredentialStatus,
  deleteTenantSecret,
  ESCALATION_ENDPOINT_KINDS,
  ESCALATION_MODES,
  getEscalationShadowReport,
  getEscalationUsageSummary,
  getTenantEscalationPolicy,
  getTenantProfile,
  getTenantSleepPolicy,
  listEscalationAuditHistory,
  listTenantSecrets,
  recordEscalationTestResult,
  resolveTenantSecret,
  SECRET_PROVIDERS,
  SecretsKeyError,
  type TenantEscalationPolicyRecord,
  UUID_RE,
  updateTenantProfile,
  upsertTenantEscalationPolicy,
  upsertTenantSecret,
  upsertTenantSleepPolicy,
} from "@zgres/store";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { hasWorkspaceAdminRole } from "./auth.ts";
import { resolveCaller, type ServerDeps } from "./server.ts";

const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CHANNELS = ["discord", "slack", "sms", "email", "simulator", "clickup"] as const;

function isZgError(err: unknown, prefix: string): boolean {
  return (
    err instanceof Error &&
    (err as { code?: string }).code === "ZG000" &&
    err.message.includes(prefix)
  );
}

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

const UpdateProfileBody = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((s) => !s.includes("\u0000"), "name must not contain NUL")
    .optional(),
  domain: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  founder_preferred_channel: z.enum(CHANNELS).optional(),
  mark_setup_complete: z.boolean().optional(),
  owner_display_name: z.string().trim().min(1).max(120).optional(),
});

const UpsertSecretBody = z
  .strictObject({
    provider: z.enum(SECRET_PROVIDERS).default("custom"),
    value: z.string().min(1).max(4096).optional(),
    env_var_name: z
      .string()
      .trim()
      .regex(/^[A-Z][A-Z0-9_]{1,63}$/, "env_var_name must be an UPPER_SNAKE_CASE identifier")
      .optional(),
  })
  .refine(
    (b) => Boolean(b.value) !== Boolean(b.env_var_name),
    "provide exactly one of value or env_var_name",
  );

const UpdateTeacherPolicyBody = z.strictObject({
  enabled: z.boolean().optional(),
  teacher_mode: z.enum(["none", "api", "agent", "local"]).optional(),
  teacher_family: z.string().trim().min(1).max(64).optional(),
  stage: z.enum(["shadow", "supervised"]).optional(),
  max_verdicts_per_run: z.number().int().min(1).max(10_000).optional(),
  max_supersedes_per_run: z.number().int().min(0).max(10_000).optional(),
  external_teacher_consent: z.boolean().optional(),
});

const ConsentBody = z.strictObject({
  consent: z.boolean(),
});

const EscalationTriggersBody = z.strictObject({
  on_contradictions: z.boolean().optional(),
  on_max_hops: z.boolean().optional(),
  on_ambiguity: z.boolean().optional(),
  ambiguity_margin: z.number().min(0).max(1).optional(),
});

const UpdateEscalationPolicyBody = z.strictObject({
  mode: z.enum(ESCALATION_MODES).optional(),
  endpoint_kind: z.enum(ESCALATION_ENDPOINT_KINDS).optional(),
  endpoint_url: z.string().trim().max(1024).nullable().optional(),
  model_id: z.string().trim().max(160).nullable().optional(),
  model_family: z.string().trim().max(64).nullable().optional(),
  secret_name: z.string().trim().regex(SECRET_NAME_RE).nullable().optional(),
  credential_ref: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
    .nullable()
    .optional(),
  triggers: EscalationTriggersBody.optional(),
  timeout_ms: z.number().int().min(500).max(120_000).optional(),
  max_output_tokens: z.number().int().min(32).max(8192).optional(),
  max_escalations_per_hour: z.number().int().min(0).max(100_000).optional(),
  monthly_token_cap: z.number().int().min(0).max(1_000_000_000).optional(),
  external_egress_consent: z.boolean().optional(),
});

const TestEscalationBody = z
  .strictObject({
    endpoint_kind: z.enum(ESCALATION_ENDPOINT_KINDS).optional(),
    endpoint_url: z.string().trim().max(1024).nullable().optional(),
    model_id: z.string().trim().max(160).nullable().optional(),
    model_family: z.string().trim().max(64).nullable().optional(),
    secret_name: z.string().trim().regex(SECRET_NAME_RE).nullable().optional(),
    credential_ref: z
      .string()
      .trim()
      .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
      .nullable()
      .optional(),
    timeout_ms: z.number().int().min(500).max(60_000).optional(),
  })
  .optional();

const ShadowReportQuery = z.strictObject({
  days: z.coerce.number().int().min(1).max(365).default(30),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

function allowedHostsFor(deps: ServerDeps): string[] {
  return deps.escalationAllowedHosts
    ? [...deps.escalationAllowedHosts]
    : parseAllowedEscalationHosts(process.env.ZG_ESCALATION_ALLOWED_HOSTS);
}

function defaultEndpointUrl(kind: TenantEscalationPolicyRecord["endpoint_kind"]): string | null {
  if (kind === "anthropic") return "https://api.anthropic.com";
  return null;
}

async function handleGetEscalation(
  deps: ServerDeps,
  tenantId: string,
  actor: string,
  role: string | undefined,
  reply: FastifyReply,
) {
  const allowedHosts = allowedHostsFor(deps);
  try {
    const data = await deps.tx({ tenant: tenantId, actor, role }, async (db) => {
      const policy = await getTenantEscalationPolicy(db, tenantId);
      const usage = await getEscalationUsageSummary(db, tenantId);
      const audit_history = await listEscalationAuditHistory(db, tenantId, 20);
      const effectiveUrl = policy.endpoint_url ?? defaultEndpointUrl(policy.endpoint_kind);
      const isLocal = policy.endpoint_kind === "stub" || isLocalEscalationEndpoint(effectiveUrl);
      const needsKey =
        policy.endpoint_kind === "anthropic" || (!isLocal && policy.endpoint_kind !== "stub");
      let key_status: "found" | "missing" | "not_required" = "not_required";
      if (policy.secret_name || policy.credential_ref) {
        key_status = await checkCredentialStatus(db, {
          secretName: policy.secret_name,
          credentialRef: policy.credential_ref,
          masterKey: deps.secretsMasterKey ?? null,
        });
      } else if (needsKey) {
        key_status = "missing";
      }
      return {
        policy,
        key_status,
        is_local: isLocal,
        usage,
        allowed_hosts: allowedHosts,
        audit_history,
      };
    });
    return data;
  } catch (err) {
    return reply.code(503).send({
      error: "escalation_policy_unavailable",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handlePutEscalation(
  deps: ServerDeps,
  tenantId: string,
  actor: string,
  role: string | undefined,
  rawBody: unknown,
  reply: FastifyReply,
) {
  const parsed = UpdateEscalationPolicyBody.safeParse(rawBody);
  if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
  const body = parsed.data;
  const allowedHosts = allowedHostsFor(deps);

  try {
    const result = await deps.tx({ tenant: tenantId, actor, role }, async (db) => {
      const cur = await getTenantEscalationPolicy(db, tenantId);
      const nextKind = body.endpoint_kind ?? cur.endpoint_kind;
      const nextUrl =
        body.endpoint_url !== undefined
          ? body.endpoint_url
          : (cur.endpoint_url ?? defaultEndpointUrl(nextKind));
      const nextModelId = body.model_id !== undefined ? body.model_id : cur.model_id;
      const nextFamily = body.model_family !== undefined ? body.model_family : cur.model_family;

      if (nextKind !== "stub" && nextUrl) {
        const v = validateEscalationEndpoint(nextUrl, allowedHosts);
        if (!v.ok) {
          return { status: 400 as const, payload: { error: v.reason, message: v.message } };
        }
      }
      if (nextModelId && nextFamily) {
        const famCheck = checkModelFamilyConsistency(nextModelId, nextFamily);
        if (!famCheck.ok) {
          return {
            status: 400 as const,
            payload: { error: "family_mismatch", message: famCheck.message },
          };
        }
      }

      const policy = await upsertTenantEscalationPolicy(db, tenantId, {
        ...body,
        endpoint_url: body.endpoint_url !== undefined ? body.endpoint_url : nextUrl,
        consent_actor: actor,
      });
      return { status: 200 as const, payload: { policy } };
    });

    return reply.code(result.status).send(result.payload);
  } catch (err) {
    if (isZgError(err, "ERR-CROSS-FAMILY")) {
      return reply.code(409).send({
        error: "cross_family_conflict",
        message: (err as Error).message,
      });
    }
    if (isZgError(err, "ERR-EGRESS-CONSENT")) {
      return reply.code(409).send({
        error: "egress_consent_required",
        message: (err as Error).message,
      });
    }
    return reply.code(503).send({ error: "escalation_policy_unavailable" });
  }
}

async function handleEscalationConsent(
  deps: ServerDeps,
  tenantId: string,
  actor: string,
  role: string | undefined,
  rawBody: unknown,
  reply: FastifyReply,
) {
  const parsed = ConsentBody.safeParse(rawBody);
  if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
  try {
    const policy = await deps.tx({ tenant: tenantId, actor, role }, (db) =>
      upsertTenantEscalationPolicy(db, tenantId, {
        external_egress_consent: parsed.data.consent,
        consent_actor: actor,
        // Revoking consent automatically drops a hosted policy back to mode=none if needed
        ...(!parsed.data.consent ? { mode: "none" } : {}),
      }),
    );
    return { policy };
  } catch (err) {
    if (isZgError(err, "ERR-CROSS-FAMILY")) {
      return reply.code(409).send({
        error: "cross_family_conflict",
        message: (err as Error).message,
      });
    }
    return reply.code(503).send({ error: "escalation_policy_unavailable" });
  }
}

async function handleTestEscalation(
  deps: ServerDeps,
  tenantId: string,
  actor: string,
  role: string | undefined,
  rawBody: unknown,
  reply: FastifyReply,
) {
  const parsed = TestEscalationBody.safeParse(rawBody ?? {});
  if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
  const override = parsed.data ?? {};
  const allowedHosts = allowedHostsFor(deps);

  // Step 1: resolve effective config and secret in a short read tx
  let effective: {
    endpoint_kind: TenantEscalationPolicyRecord["endpoint_kind"];
    endpoint_url: string | null;
    model_id: string;
    model_family: string;
    apiKey: string | undefined;
    timeout_ms: number;
    max_output_tokens: number;
  };
  try {
    const prep = await deps.tx({ tenant: tenantId, actor, role }, async (db) => {
      const cur = await getTenantEscalationPolicy(db, tenantId);
      const kind = override.endpoint_kind ?? cur.endpoint_kind;
      const url =
        override.endpoint_url !== undefined
          ? override.endpoint_url
          : (cur.endpoint_url ?? defaultEndpointUrl(kind));
      const modelId = (
        override.model_id ??
        cur.model_id ??
        (kind === "stub" ? "stub-escalation-v1" : "")
      ).trim();
      const modelFamily = (
        override.model_family ??
        cur.model_family ??
        (kind === "stub" ? "stub" : kind === "anthropic" ? "claude" : "")
      )
        .trim()
        .toLowerCase();
      const secretName =
        override.secret_name !== undefined ? override.secret_name : cur.secret_name;
      const credRef =
        override.credential_ref !== undefined ? override.credential_ref : cur.credential_ref;

      if (!modelId || !modelFamily) {
        return {
          ok: false as const,
          status: 400 as const,
          payload: {
            error: "missing_model_config",
            message: "model_id and model_family must be configured before testing.",
          },
        };
      }
      if (kind !== "stub") {
        if (!url) {
          return {
            ok: false as const,
            status: 400 as const,
            payload: {
              error: "missing_endpoint_url",
              message: "endpoint_url is required for non-stub escalation endpoints.",
            },
          };
        }
        const v = validateEscalationEndpoint(url, allowedHosts);
        if (!v.ok) {
          return {
            ok: false as const,
            status: 400 as const,
            payload: { error: v.reason, message: v.message },
          };
        }
      }
      const famCheck = checkModelFamilyConsistency(modelId, modelFamily);
      if (!famCheck.ok) {
        return {
          ok: false as const,
          status: 400 as const,
          payload: { error: "family_mismatch", message: famCheck.message },
        };
      }

      // Check cross-family against tenant teacher families before making an outbound call
      const { rows: tfRows } = await db.query<{ fams: string[] }>(
        "SELECT zg_tenant_teacher_families($1) AS fams",
        [tenantId],
      );
      const teacherFams = tfRows[0]?.fams ?? [];
      for (const tf of teacherFams) {
        if (tf.includes(modelFamily) || modelFamily.includes(tf)) {
          return {
            ok: false as const,
            status: 409 as const,
            payload: {
              error: "cross_family_conflict",
              message: `Escalation family "${modelFamily}" conflicts with tenant teacher "${tf}" (ADR-0004 D3).`,
            },
          };
        }
      }

      let apiKey: string | undefined;
      if (secretName) {
        apiKey =
          (await resolveTenantSecret(db, secretName, deps.secretsMasterKey ?? null)) ?? undefined;
      }
      if (!apiKey && credRef) {
        apiKey = process.env[credRef]?.trim() || undefined;
      }

      return {
        ok: true as const,
        config: {
          endpoint_kind: kind,
          endpoint_url: url,
          model_id: modelId,
          model_family: modelFamily,
          apiKey,
          timeout_ms: override.timeout_ms ?? cur.timeout_ms,
          max_output_tokens: cur.max_output_tokens,
        },
      };
    });

    if (!prep.ok) return reply.code(prep.status).send(prep.payload);
    effective = prep.config;
  } catch (err) {
    return reply.code(503).send({
      error: "escalation_test_unavailable",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // Step 2: run canary outside DB tx so we never hold a DB connection during HTTP streaming
  const model = buildEscalationModel({
    endpointKind: effective.endpoint_kind,
    endpointUrl: effective.endpoint_url,
    modelId: effective.model_id,
    modelFamily: effective.model_family,
    apiKey: effective.apiKey,
    timeoutMs: effective.timeout_ms,
    maxTokens: effective.max_output_tokens,
    fetch: deps.escalationFetch,
  });
  const testResult = await testEscalationConnection(model, {
    timeoutMs: effective.timeout_ms,
    maxTokens: Math.min(48, effective.max_output_tokens),
  });

  // Step 3: record last_test_at & last_test_result
  try {
    const policy = await deps.tx({ tenant: tenantId, actor, role }, (db) =>
      recordEscalationTestResult(db, tenantId, testResult as unknown as Record<string, unknown>),
    );
    return { test: testResult, policy };
  } catch {
    return { test: testResult, policy: null };
  }
}

export function registerSettingsRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const readOnly = deps.readOnly ?? false;
  const blockReadOnly = (reply: FastifyReply) =>
    reply
      .code(403)
      .send({ error: "read_only_demo", message: "Writes are disabled in read-only mode." });

  // -------------------------------------------------------------------------
  // Workspace profile
  // -------------------------------------------------------------------------

  app.get("/api/v1/settings/profile", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    try {
      const profile = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => getTenantProfile(db, caller.tenant),
      );
      return {
        profile: profile ?? {
          id: caller.tenant,
          name: `SME ${caller.tenant.slice(0, 8)}`,
          domain: null,
          description: null,
          founder_preferred_channel: "simulator",
          setup_completed_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        role: caller.memberRole ?? (caller.admin ? "admin" : "member"),
        secrets_encryption_configured: Boolean(deps.secretsMasterKey),
        allowed_escalation_hosts: allowedHostsFor(deps),
        read_only: readOnly,
      };
    } catch (err) {
      req.log.error({ err }, "settings/profile read failed");
      return reply.code(503).send({ error: "settings_unavailable" });
    }
  });

  app.patch("/api/v1/settings/profile", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    const parsed = UpdateProfileBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const b = parsed.data;
    try {
      const profile = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        async (db) => {
          if (b.owner_display_name && caller.userId) {
            await db.query(
              `UPDATE tenant_members SET display_name = $1 WHERE tenant_id = $2 AND user_id = $3`,
              [b.owner_display_name, caller.tenant, caller.userId],
            );
          }
          return updateTenantProfile(db, caller.tenant, {
            name: b.name,
            domain: b.domain,
            description: b.description,
            founderPreferredChannel: b.founder_preferred_channel,
            markSetupComplete: b.mark_setup_complete,
          });
        },
      );
      if (!profile) return reply.code(404).send({ error: "tenant_not_found" });
      return { profile };
    } catch (err) {
      req.log.error({ err }, "settings/profile update failed");
      return reply.code(503).send({ error: "settings_unavailable" });
    }
  });

  // -------------------------------------------------------------------------
  // Encrypted tenant secrets (ADR-0005 D2, write-only)
  // -------------------------------------------------------------------------

  app.get("/api/v1/secrets", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    try {
      const secrets = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => listTenantSecrets(db),
      );
      return {
        secrets,
        encryption_configured: Boolean(deps.secretsMasterKey),
      };
    } catch (err) {
      req.log.error({ err }, "secrets list failed");
      return reply.code(503).send({ error: "secrets_unavailable" });
    }
  });

  app.put<{ Params: { name: string } }>("/api/v1/secrets/:name", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    const name = req.params.name.trim().toLowerCase();
    if (!SECRET_NAME_RE.test(name)) {
      return reply.code(400).send({
        error: "invalid_secret_name",
        message:
          "Secret name must be 1..64 lowercase letters, digits, dots, underscores, or hyphens.",
      });
    }
    const parsed = UpsertSecretBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    try {
      const secret = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) =>
          upsertTenantSecret(
            db,
            {
              tenantId: caller.tenant,
              name,
              provider: parsed.data.provider,
              value: parsed.data.value,
              envVarName: parsed.data.env_var_name,
            },
            deps.secretsMasterKey ?? null,
          ),
      );
      return reply.code(200).send({ secret });
    } catch (err) {
      if (err instanceof SecretsKeyError) {
        return reply.code(503).send({ error: "secrets_key_unconfigured", message: err.message });
      }
      req.log.error({ err }, "secret upsert failed");
      return reply.code(503).send({ error: "secrets_unavailable" });
    }
  });

  app.delete<{ Params: { name: string } }>("/api/v1/secrets/:name", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    const name = req.params.name.trim().toLowerCase();
    if (!SECRET_NAME_RE.test(name)) {
      return reply.code(400).send({ error: "invalid_secret_name" });
    }
    try {
      const deleted = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => deleteTenantSecret(db, name),
      );
      if (!deleted) return reply.code(404).send({ error: "secret_not_found" });
      return { deleted: true, name };
    } catch (err) {
      req.log.error({ err }, "secret delete failed");
      return reply.code(503).send({ error: "secrets_unavailable" });
    }
  });

  // -------------------------------------------------------------------------
  // Teacher / sleep-cycle policy
  // -------------------------------------------------------------------------

  app.get("/api/v1/settings/teacher", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    try {
      const data = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        async (db) => {
          const policy = await getTenantSleepPolicy(db, caller.tenant);
          const key_status = await checkCredentialStatus(db, {
            secretName: "claude_api_key",
            credentialRef: "ANTHROPIC_API_KEY",
            masterKey: deps.secretsMasterKey ?? null,
          });
          return { policy, key_status };
        },
      );
      return data;
    } catch (err) {
      req.log.error({ err }, "teacher policy read failed");
      return reply.code(503).send({ error: "teacher_policy_unavailable" });
    }
  });

  app.put("/api/v1/settings/teacher", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    const parsed = UpdateTeacherPolicyBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const policy = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) =>
          upsertTenantSleepPolicy(db, caller.tenant, {
            ...parsed.data,
            consent_actor: caller.actor,
          }),
      );
      return { policy };
    } catch (err) {
      if (isZgError(err, "ERR-CROSS-FAMILY")) {
        return reply.code(409).send({
          error: "cross_family_conflict",
          message: (err as Error).message,
        });
      }
      req.log.error({ err }, "teacher policy update failed");
      return reply.code(503).send({ error: "teacher_policy_unavailable" });
    }
  });

  app.post("/api/v1/settings/teacher/consent", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    const parsed = ConsentBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const policy = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) =>
          upsertTenantSleepPolicy(db, caller.tenant, {
            external_teacher_consent: parsed.data.consent,
            consent_actor: caller.actor,
          }),
      );
      return { policy };
    } catch (err) {
      req.log.error({ err }, "teacher consent failed");
      return reply.code(503).send({ error: "teacher_policy_unavailable" });
    }
  });

  // -------------------------------------------------------------------------
  // Escalation policy (workspace routes)
  // -------------------------------------------------------------------------

  app.get("/api/v1/settings/escalation", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    return handleGetEscalation(
      deps,
      resolved.caller.tenant,
      resolved.caller.actor,
      deps.dbRole,
      reply,
    );
  });

  app.put("/api/v1/settings/escalation", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    if (!hasWorkspaceAdminRole(resolved.caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    return handlePutEscalation(
      deps,
      resolved.caller.tenant,
      resolved.caller.actor,
      deps.dbRole,
      req.body,
      reply,
    );
  });

  app.post("/api/v1/settings/escalation/consent", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    if (!hasWorkspaceAdminRole(resolved.caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    return handleEscalationConsent(
      deps,
      resolved.caller.tenant,
      resolved.caller.actor,
      deps.dbRole,
      req.body,
      reply,
    );
  });

  app.post("/api/v1/settings/escalation/test", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    if (!hasWorkspaceAdminRole(resolved.caller)) {
      return reply.code(403).send({ error: "insufficient_role" });
    }
    return handleTestEscalation(
      deps,
      resolved.caller.tenant,
      resolved.caller.actor,
      deps.dbRole,
      req.body,
      reply,
    );
  });

  app.get("/api/v1/settings/escalation/shadow-report", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const q = ShadowReportQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send(invalid(q.error));
    try {
      const report = await deps.tx(
        { tenant: resolved.caller.tenant, actor: resolved.caller.actor, role: deps.dbRole },
        (db) => getEscalationShadowReport(db, resolved.caller.tenant, q.data.days, q.data.limit),
      );
      return report;
    } catch (err) {
      req.log.error({ err }, "shadow report read failed");
      return reply.code(503).send({ error: "shadow_report_unavailable" });
    }
  });

  // -------------------------------------------------------------------------
  // Operator admin escalation routes (ADR-0004 ESC-4; admin scope required)
  // -------------------------------------------------------------------------

  const requireAdminTenant = async (
    req: Parameters<typeof resolveCaller>[1] & { params: { id: string } },
    reply: FastifyReply,
  ) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
      return null;
    }
    if (!resolved.caller.admin) {
      reply.code(403).send({ error: "admin_scope_required" });
      return null;
    }
    if (!UUID_RE.test(req.params.id)) {
      reply.code(400).send({ error: "invalid_tenant_id" });
      return null;
    }
    return { tenantId: req.params.id, actor: resolved.caller.actor };
  };

  app.get<{ Params: { id: string } }>("/v1/admin/tenants/:id/escalation", async (req, reply) => {
    const admin = await requireAdminTenant(req, reply);
    if (!admin) return;
    return handleGetEscalation(deps, admin.tenantId, admin.actor, deps.dbRole, reply);
  });

  app.put<{ Params: { id: string } }>("/v1/admin/tenants/:id/escalation", async (req, reply) => {
    if (readOnly) return blockReadOnly(reply);
    const admin = await requireAdminTenant(req, reply);
    if (!admin) return;
    return handlePutEscalation(deps, admin.tenantId, admin.actor, deps.dbRole, req.body, reply);
  });

  app.post<{ Params: { id: string } }>(
    "/v1/admin/tenants/:id/escalation/consent",
    async (req, reply) => {
      if (readOnly) return blockReadOnly(reply);
      const admin = await requireAdminTenant(req, reply);
      if (!admin) return;
      return handleEscalationConsent(
        deps,
        admin.tenantId,
        admin.actor,
        deps.dbRole,
        req.body,
        reply,
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/admin/tenants/:id/escalation/test",
    async (req, reply) => {
      if (readOnly) return blockReadOnly(reply);
      const admin = await requireAdminTenant(req, reply);
      if (!admin) return;
      return handleTestEscalation(deps, admin.tenantId, admin.actor, deps.dbRole, req.body, reply);
    },
  );

  app.get<{ Params: { id: string } }>(
    "/v1/admin/tenants/:id/escalation/shadow-report",
    async (req, reply) => {
      const admin = await requireAdminTenant(req, reply);
      if (!admin) return;
      const q = ShadowReportQuery.safeParse(req.query);
      if (!q.success) return reply.code(400).send(invalid(q.error));
      try {
        return await deps.tx(
          { tenant: admin.tenantId, actor: admin.actor, role: deps.dbRole },
          (db) => getEscalationShadowReport(db, admin.tenantId, q.data.days, q.data.limit),
        );
      } catch (err) {
        req.log.error({ err }, "admin shadow report read failed");
        return reply.code(503).send({ error: "shadow_report_unavailable" });
      }
    },
  );
}
