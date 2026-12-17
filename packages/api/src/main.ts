/**
 * Env: DATABASE_URL (login role in zg_api), ZG_API_KEYS, ZG_EMBED_URL and
 * ZG_CHAT_URL (unset = deterministic stubs), ZG_CHAT_MAX_TOKENS (default 512),
 * ZG_DB_ROLE (optional SET LOCAL ROLE), HOST, PORT.
 */
import { chatFromEnv, embedderFromEnv, escalationFromEnv } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import pg from "pg";
import { bearerAuth, buildServer, parseApiKeys } from "./server.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const keys = parseApiKeys(process.env.ZG_API_KEYS);
if (keys.size === 0)
  throw new Error("ZG_API_KEYS is empty; generate one with `pnpm api:key <tenant> <actor>`");

const pool = new pg.Pool({ connectionString: url, max: 10 });
const embedder = embedderFromEnv();
const chat = chatFromEnv();
const escalation = escalationFromEnv();
const maxAnswerTokens = process.env.ZG_CHAT_MAX_TOKENS
  ? Number(process.env.ZG_CHAT_MAX_TOKENS)
  : 512;
const dbRole = process.env.ZG_DB_ROLE || undefined;
const app = buildServer(
  {
    tx: poolTx(pool),
    embedder,
    chat,
    escalation,
    maxAnswerTokens,
    authenticate: bearerAuth(keys),
    dbRole,
  },
  { logger: { level: process.env.LOG_LEVEL ?? "info" } },
);

const shutdown = async () => {
  await app.close();
  await pool.end();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

await app.listen({ host: process.env.HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 8787) });
if (embedder.model.startsWith("stub")) app.log.warn("ZG_EMBED_URL unset: using the stub embedder");
if (chat.model.startsWith("stub")) app.log.warn("ZG_CHAT_URL unset: using the stub chat model");
