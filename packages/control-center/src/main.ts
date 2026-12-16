/**
 * Standalone entry point for the zgres SME Control Center (`pnpm ui`).
 *
 * Environment:
 *   ZG_API_URL   Upstream zettel-api URL (default: http://127.0.0.1:8787)
 *   ZG_UI_HOST   Bind host (default: 127.0.0.1)
 *   ZG_UI_PORT   Bind port (default: 8789)
 *   ZG_TOKEN     Optional default Bearer token for local development
 */
import { startControlCenterServer } from "./server.ts";

const apiBaseUrl = process.env.ZG_API_URL ?? "http://127.0.0.1:8787";
const host = process.env.ZG_UI_HOST ?? "127.0.0.1";
const port = process.env.ZG_UI_PORT ? Number(process.env.ZG_UI_PORT) : 8789;
const defaultToken = process.env.ZG_TOKEN || undefined;

const running = await startControlCenterServer({
  apiBaseUrl,
  defaultToken,
  host,
  port,
});

console.log(`zgres SME Control Center listening at ${running.url} (upstream API: ${apiBaseUrl})`);

const shutdown = async () => {
  await running.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
