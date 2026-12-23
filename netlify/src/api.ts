/**
 * Netlify Function v2 adapter for zettel-api + Multi-Channel SME routes.
 * Routes /api/v1/*, /v1/memories/* (ingest + recall, used by the Control Center
 * setup wizard and Ask page), /v1/metrics/context-efficiency (LFC-5),
 * /v1/graph/neighborhood/* and /healthz directly into the Fastify server via
 * app.inject(), backed by Supabase Postgres (Supavisor transaction pooler on
 * port 6543). Any other /v1/* path gets a JSON 404 (see routes.ts).
 *
 * Public visitors (no Authorization header, or the demo token itself) get a
 * read-only app: every transaction is BEGIN READ ONLY, only GETs and recall
 * are served, recall records nothing, and GET responses are cached at the
 * CDN. Only a request carrying another key from ZG_API_KEYS reaches the
 * writable app.
 */
import { bearerAuth, buildServer, jwtVerifierFromEnv, parseApiKeys } from "@zgres/api";
import { chatFromEnv, embedderFromEnv } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { isRoutedPath } from "./routes.ts";

export const config = {
  path: ["/api/v1/*", "/v1/*", "/healthz"],
};

const apps: { demo?: FastifyInstance; full?: FastifyInstance } = {};
let pool: pg.Pool | null = null;

function getApp(mode: "demo" | "full"): FastifyInstance {
  const cached = apps[mode];
  if (cached) return cached;

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is required");
  }
  const keys = parseApiKeys(process.env.ZG_API_KEYS);
  if (keys.size === 0) {
    throw new Error("ZG_API_KEYS environment variable is required");
  }

  const isLocal = databaseUrl.includes("127.0.0.1") || databaseUrl.includes("localhost");
  pool ??= new pg.Pool({
    connectionString: databaseUrl,
    max: 3,
    idleTimeoutMillis: 10_000,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  });

  const readOnly = mode === "demo";
  const supabaseUrl = (process.env.ZG_SUPABASE_URL || process.env.SUPABASE_URL || "").replace(
    /\/+$/,
    "",
  );
  const supabaseAnonKey =
    process.env.ZG_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || undefined;
  const app = buildServer(
    {
      tx: poolTx(pool, { readOnly }),
      embedder: embedderFromEnv(),
      chat: chatFromEnv(),
      maxAnswerTokens: process.env.ZG_CHAT_MAX_TOKENS
        ? Number(process.env.ZG_CHAT_MAX_TOKENS)
        : 512,
      authenticate: bearerAuth(keys),
      jwtVerifier: jwtVerifierFromEnv(),
      supabaseConfig:
        supabaseUrl || supabaseAnonKey
          ? { url: supabaseUrl || undefined, anonKey: supabaseAnonKey }
          : undefined,
      dbRole: process.env.ZG_DB_ROLE || undefined,
      readOnly,
      sme: { enabled: true },
    },
    { logger: false },
  );
  apps[mode] = app;
  return app;
}

export default async function handler(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url);
    if (!isRoutedPath(url.pathname)) {
      return new Response(
        JSON.stringify({
          error: "not_routed",
          message: "This endpoint is not available on the hosted demo.",
        }),
        {
          status: 404,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      );
    }
    const targetUrl = `${url.pathname}${url.search}`;

    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower !== "host" && lower !== "content-length") {
        headers[lower] = value;
      }
    });

    const demoAuth = process.env.ZG_DEFAULT_TOKEN
      ? `Bearer ${process.env.ZG_DEFAULT_TOKEN}`
      : undefined;
    const isDemo = !headers.authorization || headers.authorization === demoAuth;
    if (isDemo && demoAuth) headers.authorization = demoAuth;
    const app = getApp(isDemo ? "demo" : "full");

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
    const cacheable =
      isDemo && (req.method === "GET" || req.method === "HEAD") && res.statusCode === 200;
    if (cacheable) {
      // Visitors share one CDN copy per URL; requests with a key are keyed apart.
      outHeaders.set("cache-control", "public, max-age=0, must-revalidate");
      outHeaders.set(
        "netlify-cdn-cache-control",
        "public, s-maxage=300, stale-while-revalidate=3600",
      );
      outHeaders.set("netlify-vary", "header=Authorization");
    } else {
      outHeaders.set("cache-control", "no-store");
    }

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
