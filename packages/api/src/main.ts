/**
 * Env: DATABASE_URL (login role in zg_api), ZG_API_KEYS, ZG_EMBED_URL and
 * ZG_CHAT_URL (unset = deterministic stubs), ZG_CHAT_MAX_TOKENS (default 512),
 * ZG_DB_ROLE (optional SET LOCAL ROLE), ZG_SME_ENABLED (optional "true"),
 * ZG_SME_TENANT_ID, ZG_DISCORD_PUBLIC_KEY / ZG_DISCORD_BOT_TOKEN,
 * ZG_SLACK_SIGNING_SECRET / ZG_SLACK_BOT_TOKEN,
 * ZG_TWILIO_ACCOUNT_SID / ZG_TWILIO_AUTH_TOKEN / ZG_TWILIO_FROM_NUMBER,
 * HOST, PORT.
 */
import {
  chatFromEnv,
  embedderFromEnv,
  escalationFromEnv,
  parseAllowedEscalationHosts,
} from "@zgres/llm";
import {
  type AdapterRegistry,
  ClickUpAdapter,
  DiscordAdapter,
  SlackAdapter,
  TwilioAdapter,
} from "@zgres/sme";
import { parseSecretsMasterKey, poolTx } from "@zgres/store";
import pg from "pg";
import { bearerAuth, buildServer, jwtVerifierFromEnv, parseApiKeys } from "./server.ts";

function smeAdaptersFromEnv(): AdapterRegistry {
  const adapters: AdapterRegistry = {};
  const defaultTenant = process.env.ZG_SME_TENANT_ID || undefined;
  if (process.env.ZG_DISCORD_PUBLIC_KEY && process.env.ZG_DISCORD_BOT_TOKEN) {
    adapters.discord = new DiscordAdapter({
      publicKey: process.env.ZG_DISCORD_PUBLIC_KEY,
      botToken: process.env.ZG_DISCORD_BOT_TOKEN,
      tenantId: defaultTenant,
      botUserId: process.env.ZG_DISCORD_BOT_USER_ID || undefined,
    });
  }
  if (process.env.ZG_SLACK_SIGNING_SECRET && process.env.ZG_SLACK_BOT_TOKEN) {
    adapters.slack = new SlackAdapter({
      signingSecret: process.env.ZG_SLACK_SIGNING_SECRET,
      botToken: process.env.ZG_SLACK_BOT_TOKEN,
      tenantId: defaultTenant,
    });
  }
  if (
    process.env.ZG_TWILIO_ACCOUNT_SID &&
    process.env.ZG_TWILIO_AUTH_TOKEN &&
    process.env.ZG_TWILIO_FROM_NUMBER
  ) {
    adapters.sms = new TwilioAdapter({
      accountSid: process.env.ZG_TWILIO_ACCOUNT_SID,
      authToken: process.env.ZG_TWILIO_AUTH_TOKEN,
      fromNumber: process.env.ZG_TWILIO_FROM_NUMBER,
      tenantId: defaultTenant,
      webhookUrl: process.env.ZG_TWILIO_WEBHOOK_URL || undefined,
      approvalBaseUrl: process.env.ZG_SME_APPROVAL_BASE_URL || undefined,
    });
  }
  if (process.env.ZG_CLICKUP_WEBHOOK_SECRET && process.env.ZG_CLICKUP_API_TOKEN) {
    adapters.clickup = new ClickUpAdapter({
      webhookSecret: process.env.ZG_CLICKUP_WEBHOOK_SECRET,
      apiToken: process.env.ZG_CLICKUP_API_TOKEN,
      workspaceId: process.env.ZG_CLICKUP_WORKSPACE_ID || undefined,
      tenantId: defaultTenant,
    });
  }
  return adapters;
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const keys = parseApiKeys(process.env.ZG_API_KEYS);
if (keys.size === 0)
  throw new Error("ZG_API_KEYS is empty; generate one with `pnpm api:key <tenant> <actor>`");

const pool = new pg.Pool({ connectionString: url, max: 10 });
const embedder = embedderFromEnv();
const chat = chatFromEnv();
const escalation = escalationFromEnv();
const secretsMasterKey = parseSecretsMasterKey(process.env.ZG_SECRETS_KEY);
const escalationAllowedHosts = parseAllowedEscalationHosts(process.env.ZG_ESCALATION_ALLOWED_HOSTS);
const maxAnswerTokens = process.env.ZG_CHAT_MAX_TOKENS
  ? Number(process.env.ZG_CHAT_MAX_TOKENS)
  : 512;
const dbRole = process.env.ZG_DB_ROLE || undefined;
const jwtVerifier = jwtVerifierFromEnv();
const supabaseUrl = (process.env.ZG_SUPABASE_URL || process.env.SUPABASE_URL || "").replace(
  /\/+$/,
  "",
);
const supabaseAnonKey =
  process.env.ZG_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || undefined;
const smeEnabled = process.env.ZG_SME_ENABLED === "true";
const corsOrigins = (process.env.ZG_CORS_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const app = buildServer(
  {
    tx: poolTx(pool),
    embedder,
    chat,
    escalation,
    secretsMasterKey,
    escalationAllowedHosts,
    maxAnswerTokens,
    authenticate: bearerAuth(keys),
    jwtVerifier,
    supabaseConfig:
      supabaseUrl || supabaseAnonKey
        ? { url: supabaseUrl || undefined, anonKey: supabaseAnonKey }
        : undefined,
    dbRole,
    corsOrigins,
    sme: smeEnabled ? { enabled: true, adapters: smeAdaptersFromEnv() } : undefined,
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
