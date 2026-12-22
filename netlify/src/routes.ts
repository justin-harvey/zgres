/**
 * Which paths the Netlify function hands to the Fastify server.
 *
 * Netlify sends every `/api/v1/*`, `/v1/*` and `/healthz` request to the
 * function (see `config.path` in api.ts). Without this list a `/v1/*` path the
 * function did not claim fell through to the SPA fallback and came back as the
 * landing page HTML with status 200, which the Control Center then tried to
 * read as JSON. Now an unlisted path gets a JSON 404 the client can show.
 *
 * Deliberately left out:
 * - `/v1/governance/*`: the public demo does not expose audit reasons (CC-6).
 * - `/v1/workers/*`: no sleep-cycle worker runs behind the demo, so a queued
 *   run would never be claimed.
 * - `/v1/admin/*`: the operator admin API (ESC-4) needs an admin key scope and
 *   is not part of the hosted demo.
 * - `/metrics`: Prometheus text for the operator's scraper, not for visitors.
 */
const ROUTED_PREFIXES = [
  "/api/v1/",
  "/v1/memories/",
  "/v1/metrics/context-efficiency",
  "/v1/graph/neighborhood/",
] as const;

const ROUTED_EXACT = new Set(["/healthz"]);

export function isRoutedPath(pathname: string): boolean {
  if (ROUTED_EXACT.has(pathname)) return true;
  return ROUTED_PREFIXES.some((prefix) => {
    if (!pathname.startsWith(prefix)) return false;
    // A prefix without a trailing slash names one route; keep look-alikes out.
    if (prefix.endsWith("/")) return true;
    const next = pathname.charAt(prefix.length);
    return next === "" || next === "/";
  });
}
