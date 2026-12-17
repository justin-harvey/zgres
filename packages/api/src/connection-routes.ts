/**
 * CC-5 REST routes: platform connections and backfill (ADR-0005 D4 path 3,
 * D5, CC-5).
 *
 * Workspace routes (authenticated SME member; writes require owner/admin):
 *   GET    /api/v1/connections
 *   POST   /api/v1/connections                  connect (verify creds, privacy notice)
 *   GET    /api/v1/connections/:id/channels     channel / list picker (never DMs)
 *   POST   /api/v1/connections/:id/backfill     start a backfill job (202)
 *   GET    /api/v1/connections/:id/jobs         backfill jobs with progress
 *   PATCH  /api/v1/connections/:id              live capture on/off
 *   DELETE /api/v1/connections/:id              disconnect (keep or remove notes)
 *
 * The per-connection webhook ingress lives with the other webhooks in
 * sme-routes.ts (`/api/v1/webhooks/:platform/c/:connectionId`).
 */
import { ExtractionError } from "@zgres/llm";
import {
  BackfillSourceError,
  BackfillValidationError,
  ConnectionNotFoundError,
  defaultBackfillSourceFactory,
  loadConnectionSource,
  startPlatformBackfill,
} from "@zgres/sme";
import {
  createPlatformConnection,
  disconnectPlatformConnection,
  getPlatformConnection,
  listPlatformConnections,
  PLATFORM_CONNECTION_PLATFORMS,
  PLATFORM_PRIVACY_NOTICE_VERSION,
  type PlatformSecretKind,
  SecretsKeyError,
  setPlatformLiveCapture,
  UUID_RE,
} from "@zgres/store";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type Caller, hasWorkspaceAdminRole } from "./auth.ts";
import { resolveExtractorForTenant } from "./import-routes.ts";
import { resolveCaller, type ServerDeps } from "./server.ts";

export const PLATFORM_PRIVACY_NOTICE = [
  "Connecting lets this SME read messages in the channels, lists or docs you pick, including messages your team members wrote.",
  "Direct messages and group DMs are never read. Private channels are read only if you pick them explicitly.",
  "Backfilled history becomes proposals in the review queue; nothing enters memory until an owner or admin approves it.",
  "With live capture on, new leadership messages in connected channels are captured as they arrive. You can turn this off or disconnect at any time.",
].join(" ");

const secret = z.string().trim().min(8).max(4096);

const ConnectBody = z.discriminatedUnion("platform", [
  z.strictObject({
    platform: z.literal("slack"),
    display_name: z.string().trim().min(1).max(120).optional(),
    bot_token: secret,
    signing_secret: secret,
    privacy_notice_confirmed: z.literal(true),
    live_capture: z.boolean().default(true),
  }),
  z.strictObject({
    platform: z.literal("discord"),
    display_name: z.string().trim().min(1).max(120).optional(),
    guild_id: z
      .string()
      .trim()
      .regex(/^\d{5,25}$/, "guild_id must be a Discord snowflake"),
    bot_token: secret,
    public_key: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{64}$/i, "public_key must be 64 hex chars"),
    privacy_notice_confirmed: z.literal(true),
    live_capture: z.boolean().default(true),
  }),
  z.strictObject({
    platform: z.literal("clickup"),
    display_name: z.string().trim().min(1).max(120).optional(),
    workspace_id: z
      .string()
      .trim()
      .regex(/^\d{1,20}$/, "workspace_id must be numeric"),
    api_token: secret,
    webhook_secret: secret,
    privacy_notice_confirmed: z.literal(true),
    live_capture: z.boolean().default(true),
  }),
]);

const isoDate = z
  .string()
  .trim()
  .refine((s) => !Number.isNaN(Date.parse(s)), "must be an ISO date");

const BackfillBody = z.strictObject({
  channel_ids: z.array(z.string().trim().min(1).max(128)).min(1).max(25),
  oldest: isoDate,
  latest: isoDate.optional(),
  include_all_members: z.boolean().default(false),
  include_private: z.boolean().default(false),
  max_messages_per_channel: z.number().int().min(1).max(10_000).optional(),
  use_claude: z.boolean().optional(),
  consent_confirmed: z.boolean().optional(),
});

const ChannelsQuery = z.strictObject({
  include_private: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});

const PatchBody = z.strictObject({ live_capture: z.boolean() });
const DeleteBody = z
  .strictObject({ remove_notes: z.boolean().default(false) })
  .default({ remove_notes: false });

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

export function connectionWebhookPath(platform: string, connectionId: string): string {
  return `/api/v1/webhooks/${platform}/c/${connectionId}`;
}

export function registerConnectionRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const sourceFactory = deps.backfillSourceFactory ?? defaultBackfillSourceFactory;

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
    if (adminOnly && !hasWorkspaceAdminRole(resolved.caller)) {
      reply.code(403).send({
        error: "forbidden",
        message: "Only workspace owners and admins can manage platform connections.",
      });
      return null;
    }
    return resolved.caller;
  };
  const ctxOf = (c: Caller) => ({ tenant: c.tenant, actor: c.actor, role: deps.dbRole });
  const withUrl = <T extends { id: string; platform: string }>(c: T) => ({
    ...c,
    webhook_path: connectionWebhookPath(c.platform, c.id),
  });

  app.get("/api/v1/connections", async (req, reply) => {
    const c = await caller(req, reply, false);
    if (!c) return;
    const all = (req.query as Record<string, string> | undefined)?.include_disconnected === "true";
    const connections = await deps.tx(ctxOf(c), (db) =>
      listPlatformConnections(db, { includeDisconnected: all }),
    );
    return reply.send({
      connections: connections.map(withUrl),
      platforms: PLATFORM_CONNECTION_PLATFORMS,
      privacy_notice: { version: PLATFORM_PRIVACY_NOTICE_VERSION, text: PLATFORM_PRIVACY_NOTICE },
      secrets_configured: Boolean(deps.secretsMasterKey),
    });
  });

  app.post("/api/v1/connections", async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    const parsed = ConnectBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    if (!deps.secretsMasterKey) {
      return reply.code(503).send({
        error: "secrets_unavailable",
        message:
          "ZG_SECRETS_KEY is not configured on this server, so platform tokens cannot be stored.",
      });
    }
    const b = parsed.data;
    const secrets: Partial<Record<PlatformSecretKind, string>> =
      b.platform === "slack"
        ? { bot_token: b.bot_token, signing_secret: b.signing_secret }
        : b.platform === "discord"
          ? { bot_token: b.bot_token, public_key: b.public_key }
          : { api_token: b.api_token, webhook_secret: b.webhook_secret };
    const workspaceHint =
      b.platform === "discord" ? b.guild_id : b.platform === "clickup" ? b.workspace_id : "";

    // Prove the credentials work before storing anything.
    let verified: { external_workspace_id: string; external_workspace_name: string };
    try {
      verified = await sourceFactory(b.platform, secrets, workspaceHint).verifyConnection();
    } catch (err) {
      return reply.code(400).send({
        error: "connection_test_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      const connection = await deps.tx(ctxOf(c), (db) =>
        createPlatformConnection(
          db,
          {
            tenantId: c.tenant,
            platform: b.platform,
            displayName: b.display_name ?? verified.external_workspace_name,
            externalWorkspaceId: verified.external_workspace_id,
            externalWorkspaceName: verified.external_workspace_name,
            liveCapture: b.live_capture,
            secrets,
          },
          deps.secretsMasterKey ?? null,
        ),
      );
      return reply.code(201).send({ connection: withUrl(connection) });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return reply.code(409).send({
          error: "already_connected",
          message:
            "This workspace is already connected to this SME. Disconnect it first to reconnect.",
        });
      }
      if (err instanceof SecretsKeyError) {
        return reply.code(503).send({ error: "secrets_unavailable", message: err.message });
      }
      req.log.error({ err }, "create platform connection failed");
      return reply.code(503).send({ error: "connections_unavailable" });
    }
  });

  app.get<{ Params: { id: string } }>("/api/v1/connections/:id/channels", async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: "invalid_request" });
    const q = ChannelsQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send(invalid(q.error));
    try {
      const { source } = await loadConnectionSource(
        { tx: deps.tx, masterKey: deps.secretsMasterKey ?? null, sourceFactory },
        ctxOf(c),
        req.params.id,
      );
      const channels = await source.listChannels({ includePrivate: q.data.include_private });
      return reply.send({ channels });
    } catch (err) {
      if (err instanceof ConnectionNotFoundError)
        return reply.code(404).send({ error: "not_found" });
      if (err instanceof BackfillSourceError) {
        return reply.code(502).send({ error: "platform_error", message: err.message });
      }
      req.log.error({ err }, "list platform channels failed");
      return reply.code(503).send({ error: "connections_unavailable" });
    }
  });

  app.post<{ Params: { id: string } }>("/api/v1/connections/:id/backfill", async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: "invalid_request" });
    const parsed = BackfillBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const b = parsed.data;
    const ctx = ctxOf(c);
    try {
      const extractor = await resolveExtractorForTenant(deps, ctx, {
        useClaude: b.use_claude,
        consentConfirmed: b.consent_confirmed,
      });
      const started = await startPlatformBackfill(
        {
          tx: deps.tx,
          embedder: deps.embedder,
          extractor,
          masterKey: deps.secretsMasterKey ?? null,
          sourceFactory,
        },
        ctx,
        {
          connectionId: req.params.id,
          channelIds: b.channel_ids,
          oldest: new Date(b.oldest),
          latest: b.latest ? new Date(b.latest) : new Date(),
          includeAllMembers: b.include_all_members,
          includePrivate: b.include_private,
          maxMessagesPerChannel: b.max_messages_per_channel,
        },
      );
      started.done.then((r) => {
        if (r === null) req.log.warn({ job_id: started.jobId }, "platform backfill failed");
      });
      deps.backfillHook?.(started.done);
      return reply.code(202).send({
        job_id: started.jobId,
        channels: started.channels,
        status: "pending",
      });
    } catch (err) {
      if (err instanceof ConnectionNotFoundError)
        return reply.code(404).send({ error: "not_found" });
      if (err instanceof BackfillValidationError) {
        return reply.code(400).send({ error: "invalid_request", message: err.message });
      }
      if (err instanceof BackfillSourceError) {
        return reply.code(502).send({ error: "platform_error", message: err.message });
      }
      if (err instanceof ExtractionError) {
        return reply.code(400).send({ error: "extraction_failed", message: err.message });
      }
      req.log.error({ err }, "start platform backfill failed");
      return reply.code(503).send({ error: "connections_unavailable" });
    }
  });

  app.get<{ Params: { id: string } }>("/api/v1/connections/:id/jobs", async (req, reply) => {
    const c = await caller(req, reply, false);
    if (!c) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: "invalid_request" });
    const jobs = await deps.tx(ctxOf(c), async (db) => {
      const { rows } = await db.query(
        `SELECT * FROM import_jobs
          WHERE tenant_id = zg_current_tenant() AND connection_id = $1::uuid
          ORDER BY created_at DESC LIMIT 50`,
        [req.params.id],
      );
      return rows;
    });
    return reply.send({ jobs });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/connections/:id", async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: "invalid_request" });
    const parsed = PatchBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const connection = await deps.tx(ctxOf(c), (db) =>
      setPlatformLiveCapture(db, req.params.id, parsed.data.live_capture),
    );
    if (!connection) return reply.code(404).send({ error: "not_found" });
    return reply.send({ connection: withUrl(connection) });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/connections/:id", async (req, reply) => {
    const c = await caller(req, reply, true);
    if (!c) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: "invalid_request" });
    const parsed = DeleteBody.safeParse(req.body ?? undefined);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const ctx = ctxOf(c);

    const existing = await deps.tx(ctx, (db) => getPlatformConnection(db, req.params.id));
    if (!existing) return reply.code(404).send({ error: "not_found" });
    if (existing.status !== "active")
      return reply.code(409).send({ error: "already_disconnected" });

    // Revoke at the platform first (best effort), while the token still exists.
    let revocation: { revoked: boolean; detail: string } = {
      revoked: false,
      detail: "not attempted",
    };
    try {
      const { source } = await loadConnectionSource(
        { tx: deps.tx, masterKey: deps.secretsMasterKey ?? null, sourceFactory },
        ctx,
        req.params.id,
      );
      revocation = await source.revoke();
    } catch (err) {
      revocation = { revoked: false, detail: err instanceof Error ? err.message : String(err) };
    }

    try {
      const result = await deps.tx(ctx, (db) =>
        disconnectPlatformConnection(db, req.params.id, parsed.data.remove_notes),
      );
      return reply.send({ ...result, revocation });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "P0002") return reply.code(404).send({ error: "not_found" });
      if (code === "23505") return reply.code(409).send({ error: "already_disconnected" });
      req.log.error({ err }, "disconnect platform connection failed");
      return reply.code(503).send({ error: "connections_unavailable" });
    }
  });
}
