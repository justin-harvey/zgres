/**
 * Bearer-token callers. ZG_API_KEYS lists `<tenant uuid>:<actor>:<sha256 hex
 * of the token>[:admin]` entries, comma separated; only hashes live in config.
 * The optional `admin` scope lets a key resolve governance escalations for its
 * own tenant (doc 04 §1.5); it never crosses tenants. The
 * tenant comes from the key, never from the request, so a caller cannot pick
 * another tenant (axiom:tenant_isolation, ADR-0001 D13).
 */
import { createHash, randomBytes } from "node:crypto";
import { type TenantMemberRole, UUID_RE } from "@zgres/store";

export interface Caller {
  tenant: string;
  actor: string;
  /** Admin-scoped key or owner/admin human member: may resolve governance escalations and manage workspace. */
  admin?: boolean;
  /** Authentication mechanism: machine API key or human Supabase Auth JWT. */
  authKind?: "api_key" | "jwt";
  /** Supabase Auth `sub` when authenticated via JWT. */
  userId?: string;
  /** Authenticated human email when authenticated via JWT. */
  email?: string;
  /** Authenticated human display name when authenticated via JWT. */
  displayName?: string | null;
  /** Tenant membership role when authenticated via JWT. */
  memberRole?: TenantMemberRole;
}

/** Returns true if the caller has at least admin privileges (`owner` or `admin` for JWT, or any machine API key unless requireAdminScope is true). */
export function hasWorkspaceAdminRole(caller: Caller, requireAdminScope = false): boolean {
  if (caller.authKind === "jwt") {
    return caller.memberRole === "owner" || caller.memberRole === "admin";
  }
  return requireAdminScope ? Boolean(caller.admin) : true;
}

/** Extracts a raw Bearer token from an Authorization header. */
export function extractBearerToken(authorization: string | undefined): string | null {
  const m = /^Bearer (\S+)$/.exec((authorization ?? "").trim());
  return m?.[1] ?? null;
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
