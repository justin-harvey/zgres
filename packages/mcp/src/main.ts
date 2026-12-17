/**
 * zettel-mcp entry point.
 *
 *   node packages/mcp/src/main.ts            stdio (Claude Code, Claude Desktop)
 *   node packages/mcp/src/main.ts --http     Streamable HTTP on HOST:PORT/mcp
 *
 * Env (memory profile, the default):
 *   DATABASE_URL     login in zg_api (or set ZG_DB_ROLE=zg_api)
 *   ZG_API_KEYS      same format as the REST API
 *   ZG_MCP_TOKEN     stdio only: the caller's API token (its hash must be in ZG_API_KEYS)
 *   ZG_EMBED_URL, ZG_CHAT_URL, ZG_CHAT_MAX_TOKENS, ZG_DB_ROLE   as for the API
 *   HOST (127.0.0.1), PORT (8788), ZG_MCP_ALLOWED_HOSTS (comma list; default loopback only)
 *
 * Env (ZG_MCP_PROFILE=sleep-agent, stdio only):
 *   DATABASE_URL     the zg_agent_* login from `pnpm sleep:tenant agent-provision`
 */
import { createServer } from "node:http";
import {
  hostHeaderValidation,
  localhostHostValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { bearerAuth, type Caller, parseApiKeys } from "@zgres/api";
import { chatFromEnv, embedderFromEnv, escalationFromEnv } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import pg from "pg";
import { createMemoryServer, createSleepAgentServer, type McpDeps } from "./server.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const http = process.argv.includes("--http");
const profile = process.env.ZG_MCP_PROFILE ?? "memory";
const pool = new pg.Pool({ connectionString: url, max: http ? 10 : 4 });
const log = (msg: string) => process.stderr.write(`zettel-mcp: ${msg}\n`);

const shutdown = async (handle?: { close(): Promise<void> }) => {
  await handle?.close().catch(() => {});
  await pool.end();
  process.exit(0);
};

if (profile === "sleep-agent") {
  if (http) throw new Error("the sleep-agent profile is stdio only");
  const tx = poolTx(pool);
  const handle = serveStdio(() => createSleepAgentServer(tx));
  process.once("SIGTERM", () => shutdown(handle));
  process.once("SIGINT", () => shutdown(handle));
  log("sleep-agent profile on stdio");
} else if (profile === "memory") {
  const keys = parseApiKeys(process.env.ZG_API_KEYS);
  if (keys.size === 0)
    throw new Error("ZG_API_KEYS is empty; generate one with `pnpm api:key <tenant> <actor>`");
  const authenticate = bearerAuth(keys);
  const deps: McpDeps = {
    tx: poolTx(pool),
    embedder: embedderFromEnv(),
    chat: chatFromEnv(),
    escalation: escalationFromEnv(),
    maxAnswerTokens: process.env.ZG_CHAT_MAX_TOKENS ? Number(process.env.ZG_CHAT_MAX_TOKENS) : 512,
    dbRole: process.env.ZG_DB_ROLE || undefined,
  };
  if (deps.embedder.model.startsWith("stub")) log("ZG_EMBED_URL unset: using the stub embedder");
  if (deps.chat?.model.startsWith("stub")) log("ZG_CHAT_URL unset: using the stub chat model");

  if (!http) {
    const caller = authenticate(`Bearer ${process.env.ZG_MCP_TOKEN ?? ""}`);
    if (!caller) throw new Error("ZG_MCP_TOKEN is missing or its hash is not in ZG_API_KEYS");
    const handle = serveStdio(() => createMemoryServer(deps, caller));
    process.once("SIGTERM", () => shutdown(handle));
    process.once("SIGINT", () => shutdown(handle));
    log(`memory profile on stdio as ${caller.actor}${caller.admin ? " (admin)" : ""}`);
  } else {
    const callers = new WeakMap<object, Caller>();
    // One fresh server per request, built for the caller the bearer key names.
    const handler = createMcpHandler((rc) => {
      const caller = rc.authInfo?.extra && callers.get(rc.authInfo.extra);
      if (!caller) throw new Error("unauthenticated request reached the MCP factory");
      return createMemoryServer(deps, caller);
    });
    const allowed = (process.env.ZG_MCP_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    const validateHost = allowed.length ? hostHeaderValidation(allowed) : localhostHostValidation();
    const server = createServer(async (req, res) => {
      if (!validateHost(req, res)) return;
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        return;
      }
      if (path !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      const caller = authenticate(req.headers.authorization);
      if (!caller) {
        res
          .writeHead(401, {
            "content-type": "application/json",
            "www-authenticate": 'Bearer realm="zettel-gres"',
          })
          .end('{"error":"unauthorized"}');
        return;
      }
      const extra = {};
      callers.set(extra, caller);
      const authInfo = {
        token: "",
        clientId: caller.actor,
        scopes: caller.admin ? ["memory", "admin"] : ["memory"],
        extra,
      };
      await toNodeHandler({ fetch: (r, o) => handler.fetch(r, { ...o, authInfo }) })(req, res);
    });
    const host = process.env.HOST ?? "127.0.0.1";
    const port = Number(process.env.PORT ?? 8788);
    server.listen(port, host, () => log(`memory profile on http://${host}:${port}/mcp`));
    const stop = () => server.close(() => void shutdown(handler));
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
} else {
  throw new Error(`unknown ZG_MCP_PROFILE ${profile} (memory | sleep-agent)`);
}
