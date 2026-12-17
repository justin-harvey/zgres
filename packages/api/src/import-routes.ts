/**
 * CC-3 REST routes: Document import, extraction agent, unified review queue,
 * and live ground-truth floor meter (ADR-0005 D4, D5, CC-3).
 *
 * Workspace routes (authenticated SME member; writes require owner/admin):
 *   POST   /api/v1/imports/documents
 *   GET    /api/v1/imports/jobs
 *   GET    /api/v1/review/proposals
 *   POST   /api/v1/review/proposals/:id/decide
 *   POST   /api/v1/review/proposals/bulk
 *   GET    /api/v1/review/floor
 *   GET    /api/v1/review/conflicts
 *   POST   /api/v1/review/conflicts/:id/resolve
 */
import { DocumentParseError, MAX_IMPORT_FILE_BYTES } from "@zgres/core";
import {
  AnthropicExtractor,
  ExtractionError,
  type KnowledgeExtractor,
  StubExtractor,
} from "@zgres/llm";
import {
  bulkDecideProposals,
  CONFLICT_ACTIONS,
  decideProposal,
  getGroundTruthLiveStatus,
  getTenantSleepPolicy,
  IMPORT_SOURCE_KINDS,
  listConflicts,
  listImportJobs,
  listProposedNotes,
  PROPOSAL_STATUSES,
  resolveConflict,
  resolveTenantSecret,
  runDocumentImport,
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

const ImportDocumentBody = z
  .strictObject({
    filename: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine(
        (s) => !s.includes("\u0000") && !s.includes("/") && !s.includes("\\"),
        "invalid filename",
      ),
    mime_type: z.string().trim().max(160).optional(),
    content_text: z.string().min(1).max(MAX_IMPORT_FILE_BYTES).optional(),
    content_base64: z
      .string()
      .min(1)
      .max(Math.ceil((MAX_IMPORT_FILE_BYTES * 4) / 3) + 64)
      .optional(),
    tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
    use_claude: z.boolean().optional(),
    consent_confirmed: z.boolean().optional(),
    model: z.string().trim().min(1).max(120).optional(),
  })
  .refine(
    (b) => Boolean(b.content_text) !== Boolean(b.content_base64),
    "provide exactly one of content_text or content_base64",
  );

const ListJobsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const ListProposalsQuery = z.strictObject({
  status: z.enum([...PROPOSAL_STATUSES, "all"]).default("pending"),
  import_job_id: z.string().regex(UUID_RE, "import_job_id must be a UUID").optional(),
  interview_session_id: z.string().regex(UUID_RE, "interview_session_id must be a UUID").optional(),
  source_kind: z.enum(IMPORT_SOURCE_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const DecideProposalBody = z
  .strictObject({
    action: z.enum(["approve", "edit", "merge", "reject"]),
    title: z.string().trim().min(1).max(140).optional(),
    summary: z.string().trim().min(1).max(240).optional(),
    content: z
      .string()
      .trim()
      .min(1)
      .max(8_000)
      .refine((s) => !s.includes("\u0000"), "content must not contain NUL")
      .optional(),
    tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
    merge_target_note_id: z
      .string()
      .regex(UUID_RE, "merge_target_note_id must be a UUID")
      .optional(),
    lock_as_rule: z.boolean().default(false),
    review_note: z.string().trim().max(1000).optional(),
  })
  .refine(
    (b) => b.action !== "merge" || Boolean(b.merge_target_note_id),
    "merge_target_note_id is required when action is merge",
  );

const BulkDecideBody = z.strictObject({
  proposal_ids: z.array(z.string().regex(UUID_RE, "proposal_id must be a UUID")).min(1).max(200),
  action: z.enum(["approve", "reject"]),
  lock_as_rule: z.boolean().default(false),
  review_note: z.string().trim().max(1000).optional(),
});

const ConflictText = z
  .string()
  .trim()
  .min(1)
  .max(8_000)
  .refine((s) => !s.includes("\u0000"), "content must not contain NUL");

const ResolveConflictBody = z
  .strictObject({
    action: z.enum(CONFLICT_ACTIONS),
    content_a: ConflictText.optional(),
    content_b: ConflictText.optional(),
    title_a: z.string().trim().min(1).max(200).optional(),
    title_b: z.string().trim().min(1).max(200).optional(),
    confirm_rule: z.boolean().default(false),
    reason: z.string().trim().max(1000).optional(),
  })
  .refine(
    (b) => (b.action !== "reconcile" && b.action !== "scope_both") || Boolean(b.content_a),
    "content_a is required for reconcile and scope_both",
  )
  .refine(
    (b) => b.action !== "scope_both" || Boolean(b.content_b),
    "content_b is required for scope_both",
  );

const ListConflictsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export async function resolveExtractorForTenant(
  deps: ServerDeps,
  ctx: { tenant: string; actor: string; role?: string },
  opts: { useClaude?: boolean; consentConfirmed?: boolean; model?: string },
): Promise<KnowledgeExtractor> {
  if (deps.extractor) return deps.extractor;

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
    throw new ExtractionError(
      "schema_error",
      "External extraction with Claude requires recorded consent (confirm consent or enable external teacher consent in Settings).",
    );
  }

  if (resolved.apiKey && (shouldTryClaude || opts.useClaude !== false)) {
    return new AnthropicExtractor({
      apiKey: resolved.apiKey,
      model: opts.model,
      fetch: deps.escalationFetch,
    });
  }

  return new StubExtractor();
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
  if (pgErr?.code === "42501" && pgErr.message?.startsWith("ERR-RULE-CONFIRM")) {
    return reply.code(409).send({ error: "rule_confirmation_required", message: pgErr.message });
  }
  if (pgErr?.code === "ZG000") {
    return reply.code(403).send({ error: "governance_denied", message: pgErr.message });
  }
  return null;
}

export function registerImportRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // POST /api/v1/imports/documents — upload, parse, chunk, extract, dedupe, enqueue
  app.post("/api/v1/imports/documents", { bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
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
        message: "Only workspace owners and admins can import documents.",
      });
    }

    const parsed = ImportDocumentBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    const buffer = parsed.data.content_base64
      ? Buffer.from(parsed.data.content_base64, "base64")
      : Buffer.from(parsed.data.content_text ?? "", "utf8");

    const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };

    try {
      const extractor = await resolveExtractorForTenant(deps, ctx, {
        useClaude: parsed.data.use_claude,
        consentConfirmed: parsed.data.consent_confirmed,
        model: parsed.data.model,
      });

      const result = await runDocumentImport(
        { tx: deps.tx, embedder: deps.embedder, extractor },
        ctx,
        {
          filename: parsed.data.filename,
          buffer,
          mimeType: parsed.data.mime_type,
          extraTags: parsed.data.tags,
        },
      );
      const floor = await deps.tx(ctx, (db) => getGroundTruthLiveStatus(db));
      return reply.code(201).send({ ...result, floor });
    } catch (err) {
      if (err instanceof DocumentParseError) {
        return reply.code(400).send({ error: "parse_error", message: err.message });
      }
      if (err instanceof ExtractionError) {
        const status = err.code === "schema_error" ? 400 : 502;
        return reply.code(status).send({ error: "extraction_failed", message: err.message });
      }
      const handled = sendSqlError(reply, err);
      if (handled) return handled;
      req.log.error({ err }, "document import failed");
      return reply.code(503).send({ error: "import_unavailable" });
    }
  });

  // GET /api/v1/imports/jobs — recent import jobs for the active tenant
  app.get("/api/v1/imports/jobs", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const parsed = ListJobsQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    const { caller } = resolved;
    const jobs = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      (db) => listImportJobs(db, parsed.data.limit),
    );
    return reply.send({ jobs });
  });

  // GET /api/v1/review/proposals — list review queue proposals + live floor status
  app.get("/api/v1/review/proposals", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const parsed = ListProposalsQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    const { caller } = resolved;
    const data = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      async (db) => {
        const proposals = await listProposedNotes(db, {
          status: parsed.data.status,
          importJobId: parsed.data.import_job_id,
          interviewSessionId: parsed.data.interview_session_id,
          sourceKind: parsed.data.source_kind,
          limit: parsed.data.limit,
        });
        const { rows: countRows } = await db.query<{ status: string; c: string }>(
          `SELECT status, count(*)::text AS c
             FROM proposed_notes
            WHERE tenant_id = zg_current_tenant()
            GROUP BY status`,
        );
        const counts = { pending: 0, approved: 0, rejected: 0, total: 0 };
        for (const r of countRows) {
          const n = Number(r.c) || 0;
          counts.total += n;
          if (r.status === "pending") counts.pending += n;
          else if (r.status === "rejected") counts.rejected += n;
          else counts.approved += n;
        }
        const floor = await getGroundTruthLiveStatus(db);
        return { proposals, counts, floor };
      },
    );
    return reply.send(data);
  });

  // POST /api/v1/review/proposals/:id/decide — approve, edit, merge, or reject one proposal
  app.post<{ Params: { id: string } }>(
    "/api/v1/review/proposals/:id/decide",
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
          message: "Only workspace owners and admins can approve or reject proposals.",
        });
      }
      if (!UUID_RE.test(req.params.id)) {
        return reply.code(400).send({ error: "invalid_request", message: "invalid proposal id" });
      }
      const parsed = DecideProposalBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

      const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
      try {
        const decision = await decideProposal({ tx: deps.tx, embedder: deps.embedder }, ctx, {
          proposalId: req.params.id,
          action: parsed.data.action,
          title: parsed.data.title,
          summary: parsed.data.summary,
          content: parsed.data.content,
          tags: parsed.data.tags,
          mergeTargetNoteId: parsed.data.merge_target_note_id,
          lockAsRule: parsed.data.lock_as_rule,
          reviewNote: parsed.data.review_note,
        });
        const floor = await deps.tx(ctx, (db) => getGroundTruthLiveStatus(db));
        return reply.send({ decision, floor });
      } catch (err) {
        const handled = sendSqlError(reply, err);
        if (handled) return handled;
        req.log.error({ err }, "proposal decision failed");
        return reply.code(503).send({ error: "review_unavailable" });
      }
    },
  );

  // POST /api/v1/review/proposals/bulk — bulk approve or reject proposals
  app.post("/api/v1/review/proposals/bulk", async (req, reply) => {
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
        message: "Only workspace owners and admins can bulk-review proposals.",
      });
    }
    const parsed = BulkDecideBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));

    const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
    try {
      const result = await bulkDecideProposals({ tx: deps.tx, embedder: deps.embedder }, ctx, {
        proposalIds: parsed.data.proposal_ids,
        action: parsed.data.action,
        lockAsRule: parsed.data.lock_as_rule,
        reviewNote: parsed.data.review_note,
      });
      return reply.send(result);
    } catch (err) {
      req.log.error({ err }, "bulk proposal decision failed");
      return reply.code(503).send({ error: "review_unavailable" });
    }
  });

  // GET /api/v1/review/floor — live ground-truth floor meter
  app.get("/api/v1/review/floor", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const { caller } = resolved;
    const floor = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      (db) => getGroundTruthLiveStatus(db),
    );
    return reply.send({ floor });
  });
  // GET /api/v1/review/conflicts: open contradictions as side-by-side cards (CC-4)
  app.get("/api/v1/review/conflicts", async (req, reply) => {
    const resolved = await resolveCaller(deps, req);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({
        error: resolved.error,
        ...(resolved.message ? { message: resolved.message } : {}),
      });
    }
    const parsed = ListConflictsQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const { caller } = resolved;
    const conflicts = await deps.tx(
      { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
      (db) => listConflicts(db, parsed.data.limit),
    );
    return reply.send({ conflicts });
  });

  // POST /api/v1/review/conflicts/:id/resolve: keep A, keep B, reconcile, or scope both
  app.post<{ Params: { id: string } }>(
    "/api/v1/review/conflicts/:id/resolve",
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
          message: "Only workspace owners and admins can resolve conflicts.",
        });
      }
      if (!UUID_RE.test(req.params.id)) {
        return reply.code(400).send({ error: "invalid_request", message: "invalid conflict id" });
      }
      const parsed = ResolveConflictBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
      // Superseding a locked rule is the same explicit owner/admin step as
      // locking one (ADR-0003 D7); an API key needs the admin scope for it.
      if (parsed.data.confirm_rule && !hasWorkspaceAdminRole(caller, true)) {
        return reply.code(403).send({
          error: "forbidden",
          message: "Superseding a locked rule needs an owner, admin, or admin-scoped key.",
        });
      }

      const ctx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };
      try {
        const resolution = await resolveConflict({ tx: deps.tx, embedder: deps.embedder }, ctx, {
          conflictId: req.params.id,
          action: parsed.data.action,
          contentA: parsed.data.content_a,
          contentB: parsed.data.content_b,
          titleA: parsed.data.title_a,
          titleB: parsed.data.title_b,
          confirmRule: parsed.data.confirm_rule,
          reason: parsed.data.reason,
        });
        const floor = await deps.tx(ctx, (db) => getGroundTruthLiveStatus(db));
        return reply.send({ resolution, floor });
      } catch (err) {
        const handled = sendSqlError(reply, err);
        if (handled) return handled;
        req.log.error({ err }, "conflict resolution failed");
        return reply.code(503).send({ error: "review_unavailable" });
      }
    },
  );
}
