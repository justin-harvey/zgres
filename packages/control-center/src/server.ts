/**
 * Lightweight zero-dependency HTTP server for the zgres SME Control Center.
 * Serves the static SPA and proxies /api/v1/*, /v1/memories/*, /v1/admin/*, /v1/governance/audit, /v1/metrics/context-efficiency and /healthz to the headless
 * zettel-api server so browsers have zero CORS friction.
 */
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC_DIR = resolve(fileURLToPath(new URL("../public", import.meta.url)));

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

export interface ControlCenterServerOptions {
  /** Base URL of the upstream zettel-api server (e.g. http://127.0.0.1:8787). */
  apiBaseUrl: string;
  /** Optional default bearer token injected if the browser does not send one. */
  defaultToken?: string;
  /** Host to bind (default 127.0.0.1). */
  host?: string;
  /** Port to bind (default 8789; pass 0 for an ephemeral port in tests). */
  port?: number;
  /** Custom fetch implementation for proxying (useful for unit tests). */
  fetchImpl?: typeof fetch;
}

export interface RunningControlCenter {
  server: Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
}

async function proxyToApi(
  req: IncomingMessage,
  res: ServerResponse,
  apiBaseUrl: string,
  defaultToken: string | undefined,
  fetchImpl: typeof fetch,
): Promise<void> {
  const target = `${apiBaseUrl.replace(/\/+$/, "")}${req.url ?? "/"}`;
  const headers: Record<string, string> = {};
  if (typeof req.headers["content-type"] === "string") {
    headers["content-type"] = req.headers["content-type"];
  }
  if (typeof req.headers.accept === "string") {
    headers.accept = req.headers.accept;
  }
  if (typeof req.headers["x-tenant-id"] === "string") {
    headers["x-tenant-id"] = req.headers["x-tenant-id"];
  }
  if (typeof req.headers.authorization === "string") {
    headers.authorization = req.headers.authorization;
  } else if (defaultToken) {
    headers.authorization = `Bearer ${defaultToken}`;
  }

  try {
    const body = await readRequestBody(req);
    const upstream = await fetchImpl(target, {
      method: req.method ?? "GET",
      headers,
      body: body ? new Uint8Array(body) : undefined,
    });

    const ct = upstream.headers.get("content-type") ?? "application/json; charset=utf-8";
    const buf = Buffer.from(await upstream.arrayBuffer());
    setSecurityHeaders(res);
    res.writeHead(upstream.status, { "content-type": ct, "cache-control": "no-store" });
    res.end(buf);
  } catch (err) {
    setSecurityHeaders(res);
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        error: "upstream_unavailable",
        message: err instanceof Error ? err.message : "Failed to reach zettel-api",
      }),
    );
  }
}

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawPath = (req.url ?? "/").split("?", 1)[0] ?? "/";
  // "/" is the public landing page; the Control Center SPA lives at /app (hash-routed).
  const rel =
    rawPath === "/"
      ? "index.html"
      : rawPath === "/app" || rawPath === "/app/"
        ? "app.html"
        : rawPath.replace(/^\/+/, "");
  const candidate = resolve(PUBLIC_DIR, rel);

  // Prevent path traversal outside PUBLIC_DIR.
  if (!candidate.startsWith(PUBLIC_DIR)) {
    setSecurityHeaders(res);
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  try {
    const data = await readFile(candidate);
    const mime = MIME_TYPES[extname(candidate)] ?? "application/octet-stream";
    setSecurityHeaders(res);
    res.writeHead(200, { "content-type": mime, "cache-control": "no-cache" });
    res.end(data);
  } catch {
    // Fallback to the landing page for unknown non-file routes.
    if (!rel.includes(".")) {
      try {
        const indexHtml = await readFile(join(PUBLIC_DIR, "index.html"));
        setSecurityHeaders(res);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        });
        res.end(indexHtml);
        return;
      } catch {
        // Fall through to 404.
      }
    }
    setSecurityHeaders(res);
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }
}

export function createControlCenterServer(opts: ControlCenterServerOptions): Server {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return createServer((req, res) => {
    const url = req.url ?? "/";
    if (
      url.startsWith("/api/v1/") ||
      url.startsWith("/v1/memories/") ||
      url.startsWith("/v1/admin/") ||
      url.startsWith("/v1/governance/audit") ||
      url.startsWith("/v1/metrics/context-efficiency") ||
      url === "/healthz" ||
      url.startsWith("/healthz?")
    ) {
      void proxyToApi(req, res, opts.apiBaseUrl, opts.defaultToken, fetchImpl);
      return;
    }
    void serveStatic(req, res);
  });
}

export async function startControlCenterServer(
  opts: ControlCenterServerOptions,
): Promise<RunningControlCenter> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8789;
  const server = createControlCenterServer(opts);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${host}:${boundPort}`;

  return {
    server,
    url,
    port: boundPort,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
