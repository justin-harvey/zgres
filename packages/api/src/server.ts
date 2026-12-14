/**
 * zettel-api (doc 04 §1). M2: POST /v1/memories/ingest. M3: POST
 * /v1/memories/recall (SSE) and GET /v1/graph/neighborhood/{note_id}.
 */
import {
  buildContext,
  MAX_FORKS,
  MAX_HOPS,
  MEMORY_RINGS,
  parseCitations,
  recallMessages,
  TOKEN_BUDGET,
} from "@zgres/core";
import { type ChatModel, type Embedder, StubChat } from "@zgres/llm";
import {
  ingestNote,
  NEIGHBORHOOD_MAX_DEPTH,
  NEIGHBORHOOD_MAX_NODES,
  neighborhood,
  recall,
  type TxRunner,
  UUID_RE,
} from "@zgres/store";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import type { Caller } from "./auth.ts";

export * from "./auth.ts";

export const MAX_CONTENT_CHARS = 100_000;

export const IngestRequest = z.strictObject({
  content: z
    .string()
    .min(1)
    .max(MAX_CONTENT_CHARS)
    .refine((s) => s.trim().length > 0, "content must not be blank")
    // Postgres text cannot hold NUL; reject loudly rather than alter the input.
    .refine((s) => !s.includes("\u0000"), "content must not contain NUL characters"),
  source_uri: z.string().min(1).max(2048).optional(),
  initial_tags: z
    .array(z.string().trim().min(1).max(64))
    .max(32)
    .transform((tags) => [...new Set(tags)])
    .optional(),
  tier_hint: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  ring_hint: z.enum(MEMORY_RINGS).optional(),
});
export type IngestRequest = z.infer<typeof IngestRequest>;

export const MAX_QUERY_CHARS = 4000;

const bounded = (b: { min: number; max: number; default: number }) =>
  z.number().int().min(b.min).max(b.max).default(b.default);

export const RecallRequest = z.strictObject({
  query: z
    .string()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .refine((s) => s.trim().length > 0, "query must not be blank")
    .refine((s) => !s.includes("\u0000"), "query must not contain NUL characters"),
  max_hops: bounded(MAX_HOPS),
  max_forks: bounded(MAX_FORKS),
  token_budget: bounded(TOKEN_BUDGET),
  // Accepted for doc 04 compatibility. Governance trace arrives in M4,
  // interactive routing in M7; until then recall runs non-interactively.
  include_governance_trace: z.boolean().optional(),
  interactive: z.boolean().optional(),
  route_session_id: z.string().max(128).optional(),
  selected_branch_id: z.string().max(128).optional(),
});
export type RecallRequest = z.infer<typeof RecallRequest>;

export const NeighborhoodQuery = z.strictObject({
  depth: z.coerce.number().int().min(1).max(NEIGHBORHOOD_MAX_DEPTH).default(1),
  max_nodes: z.coerce
    .number()
    .int()
    .min(1)
    .max(NEIGHBORHOOD_MAX_NODES)
    .default(NEIGHBORHOOD_MAX_NODES),
});

export interface ServerDeps {
  tx: TxRunner;
  embedder: Embedder;
  /** Synthesis model for recall; defaults to the deterministic stub. */
  chat?: ChatModel;
  /** Upper bound on generated answer tokens. */
  maxAnswerTokens?: number;
  /** Maps the Authorization header to a caller, or null for 401. */
  authenticate: (authorization: string | undefined) => Caller | null;
  /** SET LOCAL ROLE for request transactions (e.g. zg_api when the login role is broader). */
  dbRole?: string | undefined;
}

export function buildServer(deps: ServerDeps, opts: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify({ bodyLimit: 1_048_576, ...opts });
  const chat = deps.chat ?? new StubChat();
  const maxAnswerTokens = deps.maxAnswerTokens ?? 512;

  app.get("/healthz", async () => ({
    ok: true,
    embedder: deps.embedder.model,
    chat: chat.model,
  }));

  app.post("/v1/memories/ingest", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const parsed = IngestRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    try {
      const result = await ingestNote(
        { tx: deps.tx, embedder: deps.embedder },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        parsed.data,
      );
      return reply.code(201).send(result);
    } catch (err) {
      req.log.error({ err }, "ingest failed before the note was persisted");
      return reply.code(503).send({ error: "ingest_unavailable" });
    }
  });

  app.post("/v1/memories/recall", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const parsed = RecallRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalid(parsed.error));
    const body = parsed.data;
    const t0 = performance.now();

    let found: Awaited<ReturnType<typeof recall>>;
    try {
      found = await recall(
        { tx: deps.tx, embedder: deps.embedder },
        { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
        { query: body.query, maxHops: body.max_hops, maxForks: body.max_forks },
      );
    } catch (err) {
      req.log.error({ err }, "recall failed before streaming");
      return reply.code(503).send({ error: "recall_unavailable" });
    }
    const context = buildContext(found.notes, body.token_budget);
    const contextIds = context.refs.map((r) => r.id);

    // From here the response is a Server-Sent Events stream.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const ctrl = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) ctrl.abort();
    });
    const send = (event: string, data: unknown) => {
      if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send("traversal_trace", {
      ...found.trace,
      context_notes: context.refs.length,
      context_tokens: context.tokens,
      omitted_notes: context.omitted,
      ...(body.interactive ? { interactive: "unavailable" } : {}),
    });

    let answer = "";
    let finish: "stop" | "no_context" | "client_closed" | "synthesis_error" = "stop";
    let ttftMs: number | null = null;
    if (context.refs.length === 0) {
      finish = "no_context";
      answer = "The stored memory does not cover this question.";
      send("delta", { token: answer });
    } else {
      try {
        for await (const token of chat.stream(recallMessages(body.query, context), {
          maxTokens: maxAnswerTokens,
          signal: ctrl.signal,
        })) {
          ttftMs ??= performance.now() - t0;
          answer += token;
          send("delta", { token });
        }
        if (ctrl.signal.aborted) finish = "client_closed";
      } catch (err) {
        finish = ctrl.signal.aborted ? "client_closed" : "synthesis_error";
        if (finish === "synthesis_error") {
          req.log.error({ err }, "recall synthesis failed");
          // Details stay in the server log: they can name internal hosts.
          send("error", { error: "synthesis_unavailable" });
        }
      }
    }
    send("complete", {
      citation_ids: parseCitations(answer, context.refs),
      context_note_ids: contextIds,
      finish_reason: finish,
      model: chat.model,
      ttft_ms: ttftMs === null ? null : Math.round(ttftMs),
      total_ms: Math.round(performance.now() - t0),
      // Reconsolidation touches are published from M4.
      queue_touch_id: null,
    });
    res.end();
  });

  app.get<{ Params: { note_id: string }; Querystring: Record<string, string> }>(
    "/v1/graph/neighborhood/:note_id",
    async (req, reply) => {
      const caller = deps.authenticate(req.headers.authorization);
      if (!caller) return reply.code(401).send({ error: "unauthorized" });
      const id = req.params.note_id;
      if (!UUID_RE.test(id)) return reply.code(400).send({ error: "invalid_note_id" });
      const q = NeighborhoodQuery.safeParse(req.query);
      if (!q.success) return reply.code(400).send(invalid(q.error));
      try {
        const hood = await neighborhood(
          deps.tx,
          { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole },
          id.toLowerCase(),
          { depth: q.data.depth, maxNodes: q.data.max_nodes },
        );
        if (!hood) return reply.code(404).send({ error: "not_found" });
        return hood;
      } catch (err) {
        req.log.error({ err }, "neighborhood read failed");
        return reply.code(503).send({ error: "graph_unavailable" });
      }
    },
  );

  return app;
}

function invalid(error: z.ZodError) {
  return {
    error: "invalid_request",
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}
