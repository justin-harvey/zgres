/**
 * Opt-in Multi-Channel SME REST & Webhook routes (doc 06 §6, §7; ADR-0003 D4, D5, D6).
 *
 * SME-1: POST /api/v1/events/ingest, GET /api/v1/memory/graph
 * SME-2: GET /api/v1/escalations, POST /api/v1/escalations/:id/resolve
 * SME-3: GET/POST/DELETE /api/v1/identities, POST /api/v1/webhooks/{discord,slack,twilio,email}
 * SME-4: GET /api/v1/wiki, GET /api/v1/wiki/:slug, GET /api/v1/compaction/latest,
 *        POST /api/v1/compaction/run, GET /api/v1/metrics/deflection
 * SME-5: POST /api/v1/webhooks/clickup, POST /api/v1/artifacts/clickup/sync-docs
 */
import type { Teacher } from "@zgres/llm";
import {
  type AdapterHttpRequest,
  type AdapterRegistry,
  ChannelEvent,
  ClickUpAdapter,
  DEFLECTION_TIMEFRAMES,
  type DeflectionTimeframe,
  DISCORD_INTERACTION_TYPE,
  DISCORD_RESPONSE_TYPE,
  DiscordAdapter,
  deleteIdentity,
  ESCALATION_STATUSES,
  EscalationConflictError,
  EscalationForbiddenError,
  EscalationNotFoundError,
  type EscalationStatus,
  EscalationValidationError,
  getDeflectionMetrics,
  getLatestCompactionRun,
  getMemoryGraph,
  getSlackUrlVerificationChallenge,
  getWikiDocument,
  type IChannelAdapter,
  ingestChannelEvent,
  isDiscordPing,
  listEscalations,
  listIdentities,
  listWikiDocuments,
  parseSlackInboundBody,
  pollClickUpDocs,
  resolveEscalation,
  runSmeCompaction,
  SimulatorAdapter,
  SlackAdapter,
  SME_PLATFORMS,
  SME_RING_TIERS,
  SME_ROLES,
  type SmePlatform,
  type SmeRingTier,
  syncClickUpDocPage,
  upsertIdentity,
} from "@zgres/sme";
import { resolvePlatformSecrets, routePlatformConnection, UUID_RE } from "@zgres/store";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { hasWorkspaceAdminRole } from "./auth.ts";
import { resolveCaller, type ServerDeps } from "./server.ts";

export interface SmeRouteOptions {
  /** When true, Flow A passive messages persist inline instead of queueing. */
  processPassiveInline?: boolean;
  /** Optional channel adapters for outbound dispatch (simulator is registered by default). */
  adapters?: AdapterRegistry;
  /** Sync latency budget in ms for direct_query before returning accepted_async (default 1500). */
  syncBudgetMs?: number;
  /** Override the confidence gate: minimum top-match cosine (default: the tenant's `sme_gate_min_cosine`, 0.70; ADR-0003 D9). */
  confidenceThreshold?: number;
  /** Optional cross-family teacher for POST /api/v1/compaction/run (ADR-0003 D6). */
  teacher?: Teacher;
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

const IdentityListQuerySchema = z.strictObject({
  internal_user_id: z.string().min(1).max(128).optional(),
  platform: z.enum(SME_PLATFORMS).optional(),
});

const IdentityUpsertBodySchema = z.strictObject({
  internal_user_id: z.string().trim().min(1).max(128),
  role: z.enum(SME_ROLES),
  platform: z.enum(SME_PLATFORMS),
  platform_user_id: z.string().trim().min(1).max(255),
});

const TenantOptionalQuerySchema = z.strictObject({
  tenant_id: z.string().uuid().optional(),
});

const CompactionRunBodySchema = z.strictObject({
  tenant_id: z.string().uuid().optional(),
  force_full: z.boolean().default(false),
  lookback_hours: z.number().int().min(1).max(8760).optional(),
  decay_days: z.number().int().min(1).max(3650).optional(),
  post_drift_comments: z.boolean().default(false),
});

const ClickUpDocSyncBodySchema = z.union([
  z.strictObject({
    workspace_id: z.string().trim().min(1).max(128),
  }),
  z.strictObject({
    doc_id: z.string().trim().min(1).max(128),
    page_id: z.string().trim().min(1).max(128),
    doc_name: z.string().trim().min(1).max(255),
    page_name: z.string().trim().min(1).max(255).optional(),
    list_or_folder: z.string().trim().min(1).max(255).optional(),
    markdown: z.string().max(200_000),
    date_updated_ms: z.number().int().nonnegative().optional(),
    priority: z.string().max(64).nullable().optional(),
    severity: z.string().max(64).nullable().optional(),
  }),
]);

const DeflectionMetricsQuerySchema = z.strictObject({
  tenant_id: z.string().uuid().optional(),
  timeframe: z.enum(DEFLECTION_TIMEFRAMES).default("7d"),
});

interface RawWebhookEnvelope {
  rawBody: string;
  body: unknown;
}

function toAdapterRequest(req: FastifyRequest): AdapterHttpRequest {
  const env = req.body as Partial<RawWebhookEnvelope> | undefined;
  const rawBody = typeof env?.rawBody === "string" ? env.rawBody : "";
  const body = env && "rawBody" in env ? env.body : req.body;
  return {
    headers: req.headers,
    rawBody,
    body,
    url: req.url,
  };
}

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

  const auth = async (req: FastifyRequest, reply: FastifyReply, requireAdmin = false) => {
    const res = await resolveCaller(deps, req);
    if (!res.ok) {
      reply
        .code(res.status)
        .send({ error: res.error, ...(res.message ? { message: res.message } : {}) });
      return null;
    }
    if (requireAdmin && !hasWorkspaceAdminRole(res.caller)) {
      reply.code(403).send({ error: "insufficient_role" });
      return null;
    }
    return res.caller;
  };

  app.post("/api/v1/events/ingest", async (req, reply) => {
    const caller = await auth(req, reply);
    if (!caller) return;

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
    const caller = await auth(req, reply);
    if (!caller) return;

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
    const caller = await auth(req, reply);
    if (!caller) return;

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
    const caller = await auth(req, reply, true);
    if (!caller) return;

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

  // -------------------------------------------------------------------------
  // Cross-platform identity wiring (SME-3)
  // -------------------------------------------------------------------------

  app.get<{ Querystring: Record<string, string> }>("/api/v1/identities", async (req, reply) => {
    const caller = await auth(req, reply);
    if (!caller) return;

    const parsed = IdentityListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }

    try {
      const identities = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) =>
          listIdentities(db, {
            internalUserId: parsed.data.internal_user_id,
            platform: parsed.data.platform as SmePlatform | undefined,
          }),
      );
      return reply.code(200).send({ identities });
    } catch (err) {
      req.log.error({ err }, "sme identities list failed");
      return reply.code(503).send({ error: "sme_identities_unavailable" });
    }
  });

  app.post("/api/v1/identities", async (req, reply) => {
    const caller = await auth(req, reply, true);
    if (!caller) return;

    const parsed = IdentityUpsertBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }

    try {
      const identity = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => upsertIdentity(db, parsed.data),
      );
      return reply.code(200).send({ identity });
    } catch (err) {
      req.log.error({ err }, "sme identity upsert failed");
      return reply.code(503).send({ error: "sme_identities_unavailable" });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/v1/identities/:id", async (req, reply) => {
    const caller = await auth(req, reply, true);
    if (!caller) return;

    if (!UUID_RE.test(req.params.id)) {
      return reply.code(400).send({ error: "invalid_request", message: "id must be a UUID" });
    }

    try {
      const deleted = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => deleteIdentity(db, req.params.id),
      );
      if (!deleted) return reply.code(404).send({ error: "not_found" });
      return reply.code(200).send({ deleted: true });
    } catch (err) {
      req.log.error({ err }, "sme identity delete failed");
      return reply.code(503).send({ error: "sme_identities_unavailable" });
    }
  });

  // -------------------------------------------------------------------------
  // Living SOP Wiki, Compaction Audit & Deflection Metrics (SME-4, doc 06 §6)
  // -------------------------------------------------------------------------

  app.get<{ Querystring: Record<string, string> }>("/api/v1/wiki", async (req, reply) => {
    const caller = await auth(req, reply);
    if (!caller) return;

    const parsed = TenantOptionalQuerySchema.safeParse(req.query);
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
      const documents = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => listWikiDocuments(db),
      );
      return reply.code(200).send({ documents });
    } catch (err) {
      req.log.error({ err }, "sme wiki list failed");
      return reply.code(503).send({ error: "sme_wiki_unavailable" });
    }
  });

  app.get<{ Params: { slug: string } }>("/api/v1/wiki/:slug", async (req, reply) => {
    const caller = await auth(req, reply);
    if (!caller) return;

    const slug = req.params.slug.trim();
    if (!slug || slug.length > 128) {
      return reply.code(400).send({ error: "invalid_request", message: "invalid wiki slug" });
    }

    try {
      const doc = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => getWikiDocument(db, slug),
      );
      if (!doc) return reply.code(404).send({ error: "not_found" });
      return reply.code(200).send(doc);
    } catch (err) {
      req.log.error({ err }, "sme wiki fetch failed");
      return reply.code(503).send({ error: "sme_wiki_unavailable" });
    }
  });

  app.get<{ Querystring: Record<string, string> }>(
    "/api/v1/compaction/latest",
    async (req, reply) => {
      const caller = await auth(req, reply);
      if (!caller) return;

      const parsed = TenantOptionalQuerySchema.safeParse(req.query);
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
        const latest = await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          (db) => getLatestCompactionRun(db),
        );
        if (!latest) return reply.code(404).send({ error: "not_found" });
        return reply.code(200).send(latest);
      } catch (err) {
        req.log.error({ err }, "sme compaction latest failed");
        return reply.code(503).send({ error: "sme_compaction_unavailable" });
      }
    },
  );

  app.post("/api/v1/compaction/run", async (req, reply) => {
    const caller = await auth(req, reply, true);
    if (!caller) return;

    const parsed = CompactionRunBodySchema.safeParse(req.body ?? {});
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
      const clickupAdapter =
        adapters.clickup instanceof ClickUpAdapter ? adapters.clickup : undefined;
      const run = await runSmeCompaction(
        { tx: deps.tx, teacher: opts.teacher, clickupAdapter },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        {
          forceFull: parsed.data.force_full,
          lookbackHours: parsed.data.lookback_hours,
          decayDays: parsed.data.decay_days,
          postDriftComments: parsed.data.post_drift_comments,
        },
      );
      return reply.code(200).send({
        job_id: run.run_id,
        status: "completed",
        run,
      });
    } catch (err) {
      req.log.error({ err }, "sme compaction run failed");
      return reply.code(503).send({ error: "sme_compaction_unavailable" });
    }
  });

  // -------------------------------------------------------------------------
  // ClickUp Scheduled Doc Diff Sync trigger (SME-5, doc 06 §9.1)
  // -------------------------------------------------------------------------

  app.post("/api/v1/artifacts/clickup/sync-docs", async (req, reply) => {
    const caller = await auth(req, reply, true);
    if (!caller) return;

    const parsed = ClickUpDocSyncBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }

    const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
    try {
      if ("workspace_id" in parsed.data) {
        const adapter = adapters.clickup;
        if (!(adapter instanceof ClickUpAdapter)) {
          return reply.code(404).send({ error: "adapter_not_configured" });
        }
        const poll = await pollClickUpDocs({ tx: deps.tx, embedder: deps.embedder, adapter }, ctx, {
          workspaceId: parsed.data.workspace_id,
        });
        return reply.code(200).send(poll);
      }

      const result = await syncClickUpDocPage({ tx: deps.tx, embedder: deps.embedder }, ctx, {
        docId: parsed.data.doc_id,
        pageId: parsed.data.page_id,
        docName: parsed.data.doc_name,
        pageName: parsed.data.page_name,
        listOrFolder: parsed.data.list_or_folder,
        markdown: parsed.data.markdown,
        dateUpdatedMs: parsed.data.date_updated_ms,
        priority: parsed.data.priority,
        severity: parsed.data.severity,
      });
      return reply.code(200).send(result);
    } catch (err) {
      req.log.error({ err }, "clickup doc sync failed");
      return reply.code(503).send({ error: "sme_clickup_sync_unavailable" });
    }
  });

  app.get<{ Querystring: Record<string, string> }>(
    "/api/v1/metrics/deflection",
    async (req, reply) => {
      const caller = await auth(req, reply);
      if (!caller) return;

      const parsed = DeflectionMetricsQuerySchema.safeParse(req.query);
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
        const metrics = await deps.tx(
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          (db) => getDeflectionMetrics(db, parsed.data.timeframe as DeflectionTimeframe),
        );
        return reply.code(200).send(metrics);
      } catch (err) {
        req.log.error({ err }, "sme deflection metrics failed");
        return reply.code(503).send({ error: "sme_metrics_unavailable" });
      }
    },
  );

  // -------------------------------------------------------------------------
  // Layer 1 Webhook Ingress (scoped raw-body parsers for Ed25519 / HMAC)
  // -------------------------------------------------------------------------

  const runWebhookEvent = async (
    req: FastifyRequest,
    adapter: IChannelAdapter,
    event: ChannelEvent,
    adapterOverrides?: AdapterRegistry,
  ) =>
    ingestChannelEvent(
      {
        tx: deps.tx,
        embedder: deps.embedder,
        chat: deps.chat,
        adapters: adapterOverrides ? { ...adapters, ...adapterOverrides } : adapters,
        syncBudgetMs,
        confidenceThreshold: opts.confidenceThreshold,
        processPassiveInline: opts.processPassiveInline,
        onAsyncError: (err, ev) => {
          req.log.error(
            { err, event_id: ev.event_id, platform: adapter.platform },
            "sme async webhook processing failed",
          );
        },
      },
      {
        tenant: event.tenant_id,
        actor: `${adapter.platform}:${event.platform_user_id}`,
        role: deps.dbRole,
      },
      event,
    );

  app.register(async (webhookApp) => {
    // Preserve exact raw bytes for cryptographic signature verification without
    // affecting JSON parsing on the rest of the API server.
    webhookApp.removeAllContentTypeParsers();
    webhookApp.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_req, raw, done) => {
        const rawBody = typeof raw === "string" ? raw : raw.toString("utf8");
        try {
          const parsed = rawBody ? JSON.parse(rawBody) : {};
          done(null, { rawBody, body: parsed } satisfies RawWebhookEnvelope);
        } catch (err) {
          done(err as Error);
        }
      },
    );
    webhookApp.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, raw, done) => {
        const rawBody = typeof raw === "string" ? raw : raw.toString("utf8");
        const params = new URLSearchParams(rawBody);
        const obj: Record<string, string> = {};
        for (const [k, v] of params.entries()) obj[k] = v;
        done(null, { rawBody, body: obj } satisfies RawWebhookEnvelope);
      },
    );

    // CC-5: per-connection webhook ingress. The URL names the connection, a
    // SECURITY DEFINER lookup finds its tenant (no credentials), and the
    // signature is verified with THAT tenant's own stored secret before any
    // payload field is trusted. The event's tenant is always the connection's.
    webhookApp.post<{ Params: { platform: string; connectionId: string } }>(
      "/api/v1/webhooks/:platform/c/:connectionId",
      async (req, reply) => {
        const { platform, connectionId } = req.params;
        if (!UUID_RE.test(connectionId) || !["slack", "discord", "clickup"].includes(platform)) {
          return reply.code(404).send({ error: "unknown_connection" });
        }
        const route = await deps.tx(
          { tenant: null, actor: `webhook:${platform}`, role: deps.dbRole },
          (db) => routePlatformConnection(db, connectionId),
        );
        if (!route || route.platform !== platform) {
          return reply.code(404).send({ error: "unknown_connection" });
        }
        const creds = await deps.tx(
          { tenant: route.tenant_id, actor: `webhook:${platform}`, role: deps.dbRole },
          (db) => resolvePlatformSecrets(db, connectionId, deps.secretsMasterKey ?? null),
        );

        let adapter: IChannelAdapter;
        if (platform === "slack" && creds.signing_secret && creds.bot_token) {
          adapter = new SlackAdapter({
            signingSecret: creds.signing_secret,
            botToken: creds.bot_token,
            tenantId: route.tenant_id,
          });
        } else if (platform === "discord" && creds.public_key && creds.bot_token) {
          adapter = new DiscordAdapter({
            publicKey: creds.public_key,
            botToken: creds.bot_token,
            tenantId: route.tenant_id,
          });
        } else if (platform === "clickup" && creds.webhook_secret && creds.api_token) {
          adapter = new ClickUpAdapter({
            webhookSecret: creds.webhook_secret,
            apiToken: creds.api_token,
            workspaceId: route.external_workspace_id,
            tenantId: route.tenant_id,
          });
        } else {
          return reply.code(503).send({ error: "connection_credentials_unavailable" });
        }

        const adapterReq = toAdapterRequest(req);
        if (!(await adapter.verifySignature(adapterReq))) {
          return reply.code(401).send({ error: "invalid_signature" });
        }

        if (platform === "slack") {
          const parsedSlack = parseSlackInboundBody(adapterReq);
          const challenge = getSlackUrlVerificationChallenge(parsedSlack);
          if (challenge) return reply.code(200).send(challenge);
          const team =
            (typeof parsedSlack.team_id === "string" && parsedSlack.team_id) ||
            (typeof (parsedSlack.team as Record<string, unknown> | undefined)?.id === "string"
              ? ((parsedSlack.team as Record<string, unknown>).id as string)
              : "");
          if (team && team !== route.external_workspace_id) {
            return reply.code(403).send({ error: "workspace_mismatch" });
          }
        }
        if (platform === "discord") {
          if (isDiscordPing(adapterReq.body)) {
            return reply.code(200).send({ type: DISCORD_RESPONSE_TYPE.PONG });
          }
          const guild = (adapterReq.body as Record<string, unknown> | null)?.guild_id;
          if (typeof guild === "string" && guild !== route.external_workspace_id) {
            return reply.code(403).send({ error: "workspace_mismatch" });
          }
        }

        let event: ChannelEvent;
        try {
          event = { ...(await adapter.normalizeInbound(adapterReq)), tenant_id: route.tenant_id };
        } catch (err) {
          if (err instanceof z.ZodError) {
            return reply.code(400).send({
              error: "invalid_request",
              issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
            });
          }
          return reply.code(400).send({ error: "invalid_request" });
        }

        if (event.event_type === "passive_message" && !route.live_capture) {
          return reply
            .code(200)
            .send({ status: "dropped", event_id: event.event_id, reason: "live_capture_off" });
        }

        try {
          const result = await runWebhookEvent(req, adapter, event, {
            [adapter.platform]: adapter,
          });
          if (platform === "discord") {
            const t = (adapterReq.body as Record<string, unknown> | null)?.type;
            if (t === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND) {
              return reply.code(200).send(
                result.status === "accepted_async"
                  ? { type: DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE }
                  : {
                      type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                      data: { content: result.response_action?.body_markdown ?? "Processed." },
                    },
              );
            }
          }
          return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
        } catch (err) {
          if (err instanceof EscalationForbiddenError) {
            return reply.code(403).send({ error: "forbidden", message: err.message });
          }
          req.log.error(
            { err, connection_id: connectionId },
            "connection webhook processing failed",
          );
          return reply.code(503).send({ error: "sme_webhook_unavailable" });
        }
      },
    );

    webhookApp.post("/api/v1/webhooks/discord", async (req, reply) => {
      const adapter = adapters.discord;
      if (!adapter) return reply.code(404).send({ error: "adapter_not_configured" });

      const adapterReq = toAdapterRequest(req);
      const valid = await adapter.verifySignature(adapterReq);
      if (!valid) return reply.code(401).send({ error: "invalid_signature" });

      if (isDiscordPing(adapterReq.body)) {
        return reply.code(200).send({ type: DISCORD_RESPONSE_TYPE.PONG });
      }

      let event: ChannelEvent;
      try {
        event = await adapter.normalizeInbound(adapterReq);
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
        const result = await runWebhookEvent(req, adapter, event);
        const interactionType = (adapterReq.body as Record<string, unknown> | null)?.type;
        if (interactionType === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND) {
          if (result.status === "accepted_async") {
            return reply
              .code(200)
              .send({ type: DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
          }
          return reply.code(200).send({
            type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: result.response_action?.body_markdown ?? "Processed." },
          });
        }
        if (
          interactionType === DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT ||
          interactionType === DISCORD_INTERACTION_TYPE.MODAL_SUBMIT
        ) {
          return reply.code(200).send({
            type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: result.response_action?.body_markdown ?? "Action recorded." },
          });
        }
        return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
      } catch (err) {
        req.log.error({ err }, "discord webhook processing failed");
        return reply.code(503).send({ error: "sme_webhook_unavailable" });
      }
    });

    webhookApp.post("/api/v1/webhooks/slack", async (req, reply) => {
      const adapter = adapters.slack;
      if (!adapter) return reply.code(404).send({ error: "adapter_not_configured" });

      const adapterReq = toAdapterRequest(req);
      const valid = await adapter.verifySignature(adapterReq);
      if (!valid) return reply.code(401).send({ error: "invalid_signature" });

      const parsedSlack = parseSlackInboundBody(adapterReq);
      const challenge = getSlackUrlVerificationChallenge(parsedSlack);
      if (challenge) {
        return reply.code(200).send(challenge);
      }

      let event: ChannelEvent;
      try {
        event = await adapter.normalizeInbound(adapterReq);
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
        const result = await runWebhookEvent(req, adapter, event);
        return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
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
        req.log.error({ err }, "slack webhook processing failed");
        return reply.code(503).send({ error: "sme_webhook_unavailable" });
      }
    });

    webhookApp.post("/api/v1/webhooks/twilio", async (req, reply) => {
      const adapter = adapters.sms;
      if (!adapter) return reply.code(404).send({ error: "adapter_not_configured" });

      const adapterReq = toAdapterRequest(req);
      const valid = await adapter.verifySignature(adapterReq);
      if (!valid) return reply.code(401).send({ error: "invalid_signature" });

      let event: ChannelEvent;
      try {
        event = await adapter.normalizeInbound(adapterReq);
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
        const result = await runWebhookEvent(req, adapter, event);
        return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
      } catch (err) {
        req.log.error({ err }, "twilio webhook processing failed");
        return reply.code(503).send({ error: "sme_webhook_unavailable" });
      }
    });

    webhookApp.post("/api/v1/webhooks/email", async (req, reply) => {
      const adapter = adapters.email;
      if (!adapter) return reply.code(404).send({ error: "adapter_not_configured" });

      const adapterReq = toAdapterRequest(req);
      const valid = await adapter.verifySignature(adapterReq);
      if (!valid) return reply.code(401).send({ error: "invalid_signature" });

      let event: ChannelEvent;
      try {
        event = await adapter.normalizeInbound(adapterReq);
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
        const result = await runWebhookEvent(req, adapter, event);
        return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
      } catch (err) {
        req.log.error({ err }, "email webhook processing failed");
        return reply.code(503).send({ error: "sme_webhook_unavailable" });
      }
    });

    webhookApp.post("/api/v1/webhooks/clickup", async (req, reply) => {
      const adapter = adapters.clickup;
      if (!adapter) return reply.code(404).send({ error: "adapter_not_configured" });

      const adapterReq = toAdapterRequest(req);
      const valid = await adapter.verifySignature(adapterReq);
      if (!valid) return reply.code(401).send({ error: "invalid_signature" });

      let event: ChannelEvent;
      try {
        event = await adapter.normalizeInbound(adapterReq);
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
        const result = await runWebhookEvent(req, adapter, event);
        return reply.code(result.status === "accepted_async" ? 202 : 200).send(result);
      } catch (err) {
        req.log.error({ err }, "clickup webhook processing failed");
        return reply.code(503).send({ error: "sme_webhook_unavailable" });
      }
    });
  });
}
