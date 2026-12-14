/**
 * Env: DATABASE_URL (login role in zg_api), ZG_API_KEYS, ZG_EMBED_URL (unset =
 * deterministic stub), ZG_DB_ROLE (optional SET LOCAL ROLE), HOST, PORT.
 */
import { embedderFromEnv } from "@zgres/llm";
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
const dbRole = process.env.ZG_DB_ROLE || undefined;
const app = buildServer(
  { tx: poolTx(pool), embedder, authenticate: bearerAuth(keys), dbRole },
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
