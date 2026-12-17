/**
 * Netlify Function v2 adapter for zettel-api + Multi-Channel SME routes.
 * Routes /api/v1/*, /v1/memories/* (ingest + recall, used by the Control Center
 * setup wizard and Ask page) and /healthz directly into the Fastify server via app.inject(),
 * backed by Supabase Postgres (Supavisor transaction pooler on port 6543).
 */
import { bearerAuth, buildServer, parseApiKeys } from "@zgres/api";
import { chatFromEnv, embedderFromEnv } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import type { FastifyInstance } from "fastify";
import pg from "pg";

export const config = {
  path: ["/api/v1/*", "/v1/memories/*", "/healthz"],
};

let cachedApp: FastifyInstance | null = null;

function getApp(): FastifyInstance {
  if (cachedApp) return cachedApp;

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is required");
  }
  const keys = parseApiKeys(process.env.ZG_API_KEYS);
  if (keys.size === 0) {
    throw new Error("ZG_API_KEYS environment variable is required");
  }

  const isLocal = databaseUrl.includes("127.0.0.1") || databaseUrl.includes("localhost");
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 3,
    idleTimeoutMillis: 10_000,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  });

  cachedApp = buildServer(
    {
      tx: poolTx(pool),
      embedder: embedderFromEnv(),
      chat: chatFromEnv(),
      maxAnswerTokens: process.env.ZG_CHAT_MAX_TOKENS
        ? Number(process.env.ZG_CHAT_MAX_TOKENS)
        : 512,
      authenticate: bearerAuth(keys),
      dbRole: process.env.ZG_DB_ROLE || undefined,
      sme: { enabled: true },
    },
    { logger: false },
  );

  return cachedApp;
}

export default async function handler(req: Request): Promise<Response> {
  try {
    const app = getApp();
    const url = new URL(req.url);
    const targetUrl = `${url.pathname}${url.search}`;

    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower !== "host" && lower !== "content-length") {
        headers[lower] = value;
      }
    });

    if (!headers.authorization && process.env.ZG_DEFAULT_TOKEN) {
      headers.authorization = `Bearer ${process.env.ZG_DEFAULT_TOKEN}`;
    }

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const payload = hasBody ? Buffer.from(await req.arrayBuffer()) : undefined;

    const res = await app.inject({
      method: req.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD",
      url: targetUrl,
      headers,
      payload,
    });

    const outHeaders = new Headers();
    for (const [key, val] of Object.entries(res.headers)) {
      if (val === undefined) continue;
      if (Array.isArray(val)) {
        for (const item of val) outHeaders.append(key, item);
      } else {
        outHeaders.set(key, String(val));
      }
    }
    outHeaders.set("cache-control", "no-store");

    return new Response(res.rawPayload, {
      status: res.statusCode,
      headers: outHeaders,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: "function_error",
        message: err instanceof Error ? err.message : "Internal server error",
      }),
      {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  }
}
