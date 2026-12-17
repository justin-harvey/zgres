/**
 * CC-4 REST routes: Onboarding interview mode and gap scanner
 * (ADR-0005 D4, D5, CC-4).
 *
 * Workspace routes (authenticated SME member; mutations require owner/admin):
 *   GET    /api/v1/interviews/gaps
 *   GET    /api/v1/interviews/sessions
 *   POST   /api/v1/interviews/sessions
 *   GET    /api/v1/interviews/sessions/:id
 *   POST   /api/v1/interviews/sessions/:id/reply
 *   POST   /api/v1/interviews/sessions/:id/complete
 */
import {
  AnthropicInterviewer,
  type InterviewAgent,
  InterviewError,
  StubInterviewer,
} from "@zgres/llm";
import {
  completeInterviewSession,
  getInterviewSessionDetail,
  getTenantSleepPolicy,
  listInterviewSessions,
  replyToInterviewSession,
  resolveTenantSecret,
  scanInterviewGaps,
  startInterviewSession,
  UUID_RE,
} from "@zgres/store";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { hasWorkspaceAdminRole } from "./auth.ts";
import { resolveCaller, type ServerDeps } from "./server.ts";

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

const ListSessionsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const StartInterviewBody = z.strictObject({
  title: z.string().trim().min(1).max(160).optional(),
  focus_topic: z.string().trim().min(1).max(120).optional(),
  use_claude: z.boolean().optional(),
  consent_confirmed: z.boolean().optional(),
  model: z.string().trim().min(1).max(120).optional(),
});

const ReplyInterviewBody = z.strictObject({
  answer: z
    .string()
    .trim()
    .min(1)
    .max(8_000)
    .refine((s) => !s.includes("\u0000"), "answer must not contain NUL"),
  use_claude: z.boolean().optional(),
  consent_confirmed: z.boolean().optional(),
  model: z.string().trim().min(1).max(120).optional(),
});

async function resolveInterviewerForTenant(
  deps: ServerDeps,
  ctx: { tenant: string; actor: string; role?: string },
  opts: { useClaude?: boolean; consentConfirmed?: boolean; model?: string },
): Promise<InterviewAgent> {
  if (deps.interviewer) return deps.interviewer;

  const masterKey = deps.secretsMasterKey ?? null;
  const shouldTryClaude = opts.useClaude === true;

  const resolved = await deps.tx(ctx, async (db) => {
    const policy = await getTenantSleepPolicy(db, ctx.tenant);
    const consented = Boolean(opts.consentConfirmed || policy?.external_teacher_consent);
    if (!consented) return { apiKey: null as string | null, consented: false };

    const key =
      (await resolveTenantSecret(db, "claude_api_key", masterKey)) ??
      (await resolveTenantSecret(db, "anthropic_api_key", masterKey)) ??
      process.env.ANTHROPIC_API_KEY?.trim() ??
      null;
    return { apiKey: key, consented: true };
  });

  if (shouldTryClaude && !resolved.consented) {
    throw new InterviewError(
      "schema_error",
      "External interview mode with Claude requires recorded consent (confirm consent or enable external teacher consent in Settings).",
    );
  }

  if (resolved.apiKey && (shouldTryClaude || opts.useClaude !== false)) {
    return new AnthropicInterviewer({
      apiKey: resolved.apiKey,
      model: opts.model,
      fetch: deps.escalationFetch,
    });
  }

  return new StubInterviewer();
}

function sendSqlError(reply: FastifyReply, err: unknown) {
  const pgErr = err as { code?: string; message?: string };
  if (pgErr?.code === "P0002") {
    return reply.code(404).send({ error: "not_found", message: pgErr.message });
  }
  if (pgErr?.code === "23505") {
    return reply.code(409).send({ error: "conflict", message: pgErr.message });
  }
  if (pgErr?.code === "22023") {
    return reply.code(400).send({ error: "invalid_request", message: pgErr.message });
  }
  if (pgErr?.code === "ZG000") {
    return reply.code(403).send({ error: "governance_denied", message: pgErr.message });
  }
  return null;
}

export function registerInterviewRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // GET /api/v1/interviews/gaps — live tenant gap scan + ground-truth floor
  app.get("/api/v1/interviews/gaps", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    const gaps = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      (db) => scanInterviewGaps(db),
    );
    return reply.send({ gaps, floor: gaps.floor });
  });

  // GET /api/v1/interviews/sessions — list recent onboarding interview sessions
  app.get("/api/v1/interviews/sessions", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const parsed = ListSessionsQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    const { caller } = resolved;
    const sessions = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      (db) => listInterviewSessions(db, parsed.data.limit),
    );
    return reply.send({ sessions });
  });

  // POST /api/v1/interviews/sessions — start a gap-finding interview session
  app.post("/api/v1/interviews/sessions", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    if (!hasWorkspaceAdminRole(caller)) {
      return reply.code(403).send({
        error: "forbidden",
        message: "Only workspace owners and admins can run onboarding interviews.",
      });
    }
    const parsed = StartInterviewBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
    try {
      const interviewer = await resolveInterviewerForTenant(deps, ctx, {
        useClaude: parsed.data.use_claude,
        consentConfirmed: parsed.data.consent_confirmed,
        model: parsed.data.model,
      });
      const result = await startInterviewSession(
        { tx: deps.tx, embedder: deps.embedder, interviewer },
        ctx,
        {
          title: parsed.data.title,
          focusTopic: parsed.data.focus_topic,
        },
      );
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof InterviewError) {
        const status = err.code === "schema_error" ? 400 : 502;
        return reply.code(status).send({ error: "interview_failed", message: err.message });
      }
      const handled = sendSqlError(reply, err);
      if (handled) return handled;
      req.log.error({ err }, "start interview session failed");
      return reply.code(503).send({ error: "interview_unavailable" });
    }
  });

  // GET /api/v1/interviews/sessions/:id — load session, turns, and generated proposals
  app.get<{ Params: { id: string } }>("/api/v1/interviews/sessions/:id", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    if (!UUID_RE.test(req.params.id)) {
      return reply.code(400).send({ error: "invalid_request", message: "invalid session id" });
    }
    const { caller } = resolved;
    const data = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      async (db) => {
        const detail = await getInterviewSessionDetail(db, req.params.id);
        if (!detail) return null;
        const gaps = await scanInterviewGaps(db);
        return { ...detail, gaps, floor: gaps.floor };
      },
    );
    if (!data) return reply.code(404).send({ error: "not_found" });
    return reply.send(data);
  });

  // POST /api/v1/interviews/sessions/:id/reply — answer question -> propose notes -> next gap
  app.post<{ Params: { id: string } }>(
    "/api/v1/interviews/sessions/:id/reply",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      }
      const { caller } = resolved;
      if (!hasWorkspaceAdminRole(caller)) {
        return reply.code(403).send({
          error: "forbidden",
          message: "Only workspace owners and admins can reply in onboarding interviews.",
        });
      }
      if (!UUID_RE.test(req.params.id)) {
        return reply.code(400).send({ error: "invalid_request", message: "invalid session id" });
      }
      const parsed = ReplyInterviewBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

      const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
      try {
        const interviewer = await resolveInterviewerForTenant(deps, ctx, {
          useClaude: parsed.data.use_claude,
          consentConfirmed: parsed.data.consent_confirmed,
          model: parsed.data.model,
        });
        const result = await replyToInterviewSession(
          { tx: deps.tx, embedder: deps.embedder, interviewer },
          ctx,
          {
            sessionId: req.params.id,
            answer: parsed.data.answer,
          },
        );
        return reply.send(result);
      } catch (err) {
        if (err instanceof InterviewError) {
          const status = err.code === "schema_error" ? 400 : 502;
          return reply.code(status).send({ error: "interview_failed", message: err.message });
        }
        const handled = sendSqlError(reply, err);
        if (handled) return handled;
        req.log.error({ err }, "interview reply failed");
        return reply.code(503).send({ error: "interview_unavailable" });
      }
    },
  );

  // POST /api/v1/interviews/sessions/:id/complete — finish an active interview session
  app.post<{ Params: { id: string } }>(
    "/api/v1/interviews/sessions/:id/complete",
    async (req, reply) => {
      const resolved = await resolveCaller(deps, req);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
      }
      const { caller } = resolved;
      if (!hasWorkspaceAdminRole(caller)) {
        return reply.code(403).send({
          error: "forbidden",
          message: "Only workspace owners and admins can complete onboarding interviews.",
        });
      }
      if (!UUID_RE.test(req.params.id)) {
        return reply.code(400).send({ error: "invalid_request", message: "invalid session id" });
      }
      const session = await deps.tx(
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        (db) => completeInterviewSession(db, req.params.id),
      );
      if (!session) return reply.code(404).send({ error: "not_found" });
      return reply.send({ session });
    },
  );
}
