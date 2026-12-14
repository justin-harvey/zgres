/**
 * zettel-api (doc 04 §1). M2: POST /v1/memories/ingest.
 */
import { MEMORY_RINGS } from "@zgres/core";
import type { Embedder } from "@zgres/llm";
import { ingestNote, type TxRunner } from "@zgres/store";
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

export interface ServerDeps {
  tx: TxRunner;
  embedder: Embedder;
  /** Maps the Authorization header to a caller, or null for 401. */
  authenticate: (authorization: string | undefined) => Caller | null;
  /** SET LOCAL ROLE for request transactions (e.g. zg_api when the login role is broader). */
  dbRole?: string | undefined;
}

export function buildServer(deps: ServerDeps, opts: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify({ bodyLimit: 1_048_576, ...opts });

  app.get("/healthz", async () => ({ ok: true, embedder: deps.embedder.model }));

  app.post("/v1/memories/ingest", async (req, reply) => {
    const caller = deps.authenticate(req.headers.authorization);
    if (!caller) return reply.code(401).send({ error: "unauthorized" });
    const parsed = IngestRequest.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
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

  return app;
}
