/**
 * Bearer-token callers. ZG_API_KEYS lists `<tenant uuid>:<actor>:<sha256 hex
 * of the token>[:admin]` entries, comma separated; only hashes live in config.
 * The optional `admin` scope lets a key resolve governance escalations for its
 * own tenant (doc 04 §1.5); it never crosses tenants. The
 * tenant comes from the key, never from the request, so a caller cannot pick
 * another tenant (axiom:tenant_isolation, ADR-0001 D13).
 */
import { createHash, randomBytes } from "node:crypto";
import { UUID_RE } from "@zgres/store";

export interface Caller {
  tenant: string;
  actor: string;
  /** Admin-scoped key: may resolve its tenant's governance escalations. */
  admin?: boolean;
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const ACTOR_RE = /^[A-Za-z0-9._@-]{1,64}$/;

export function parseApiKeys(spec: string | undefined): Map<string, Caller> {
  const keys = new Map<string, Caller>();
  for (const raw of (spec ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const [tenant, actor, hash, scope, ...rest] = entry.split(":");
    if (
      rest.length > 0 ||
      (scope !== undefined && scope !== "admin") ||
      !tenant ||
      !UUID_RE.test(tenant) ||
      !actor ||
      !ACTOR_RE.test(actor) ||
      !hash ||
      !/^[0-9a-f]{64}$/.test(hash)
    ) {
      throw new Error(
        `bad ZG_API_KEYS entry (want <tenant uuid>:<actor>:<sha256 hex>[:admin]): ${entry.slice(0, 48)}`,
      );
    }
    keys.set(hash, { tenant: tenant.toLowerCase(), actor, ...(scope ? { admin: true } : {}) });
  }
  return keys;
}

/** Returns the caller for an Authorization header, or null. */
export function bearerAuth(keys: Map<string, Caller>) {
  return (authorization: string | undefined): Caller | null => {
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{16,256})$/.exec(authorization ?? "");
    return m?.[1] ? (keys.get(hashToken(m[1])) ?? null) : null;
  };
}

/** New random token and its ZG_API_KEYS entry. */
export function newApiKey(
  tenant: string,
  actor: string,
  opts: { admin?: boolean } = {},
): { token: string; entry: string } {
  if (!UUID_RE.test(tenant) || !ACTOR_RE.test(actor)) throw new Error("bad tenant or actor");
  const token = `zg_${randomBytes(24).toString("base64url")}`;
  const scope = opts.admin ? ":admin" : "";
  return { token, entry: `${tenant.toLowerCase()}:${actor}:${hashToken(token)}${scope}` };
}
