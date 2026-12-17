/**
 * Zero-dependency Supabase Auth JWT verifier (CC-1, ADR-0005 D6).
 *
 * Supports:
 * - HS256 (shared `SUPABASE_JWT_SECRET` / `ZG_SUPABASE_JWT_SECRET`)
 * - RS256 and ES256 via JWKS (`ZG_SUPABASE_JWKS_URL` or `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`)
 *
 * Uses Node 24's built-in `node:crypto` so `packages/api` needs no extra runtime deps.
 */
import {
  createHmac,
  createPublicKey,
  type JsonWebKey,
  type KeyObject,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { UUID_RE } from "@zgres/store";

export interface JwtUser {
  userId: string;
  email: string;
  displayName: string | null;
  /** Optional tenant hint from Supabase `app_metadata.zg_tenant_id`. */
  appMetadataTenantId?: string;
}

export interface SupabaseJwtConfig {
  /** Shared HS256 secret (e.g. SUPABASE_JWT_SECRET). */
  jwtSecret?: string;
  /** Remote JWKS URL for RS256/ES256 verification. */
  jwksUrl?: string;
  /** Optional expected `iss` claim (exact match). */
  issuer?: string;
  /** Optional expected `aud` claim (default: not enforced unless set). */
  audience?: string;
  /** Clock skew tolerance in seconds (default 5). */
  clockToleranceSec?: number;
  /** Custom fetch implementation for JWKS retrieval (test seam). */
  fetchFn?: typeof fetch;
  /** JWKS cache TTL in ms (default 300_000 = 5 min). */
  jwksCacheTtlMs?: number;
}

interface JwkEntry {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  [k: string]: unknown;
}

interface JwtHeader {
  alg?: string;
  typ?: string;
  kid?: string;
}

interface JwtPayload {
  sub?: unknown;
  email?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iss?: unknown;
  aud?: unknown;
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const buf = Buffer.from(segment, "base64url");
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.some((a) => a === expected);
  return false;
}

export class SupabaseJwtVerifier {
  private readonly secret: string | undefined;
  private readonly jwksUrl: string | undefined;
  private readonly issuer: string | undefined;
  private readonly audience: string | undefined;
  private readonly clockToleranceSec: number;
  private readonly fetchFn: typeof fetch;
  private readonly jwksCacheTtlMs: number;
  private jwksCache: { keys: JwkEntry[]; fetchedAt: number } | null = null;
  private readonly keyObjectCache = new Map<string, KeyObject>();

  constructor(config: SupabaseJwtConfig) {
    this.secret = config.jwtSecret?.trim() || undefined;
    this.jwksUrl = config.jwksUrl?.trim() || undefined;
    this.issuer = config.issuer?.trim() || undefined;
    this.audience = config.audience?.trim() || undefined;
    this.clockToleranceSec = config.clockToleranceSec ?? 5;
    this.fetchFn = config.fetchFn ?? fetch;
    this.jwksCacheTtlMs = config.jwksCacheTtlMs ?? 300_000;
  }

  get configured(): boolean {
    return Boolean(this.secret || this.jwksUrl);
  }

  private async fetchJwks(forceRefresh: boolean): Promise<JwkEntry[]> {
    if (!this.jwksUrl) return [];
    const now = Date.now();
    if (!forceRefresh && this.jwksCache && now - this.jwksCache.fetchedAt < this.jwksCacheTtlMs) {
      return this.jwksCache.keys;
    }
    const res = await this.fetchFn(this.jwksUrl, {
      headers: { accept: "application/json" },
      redirect: "error",
    });
    if (!res.ok) return this.jwksCache?.keys ?? [];
    const body = (await res.json()) as { keys?: unknown };
    const keys = Array.isArray(body.keys) ? (body.keys as JwkEntry[]) : [];
    this.jwksCache = { keys, fetchedAt: now };
    this.keyObjectCache.clear();
    return keys;
  }

  private async resolvePublicKey(kid: string | undefined, alg: string): Promise<KeyObject | null> {
    const cacheKey = `${kid ?? ""}:${alg}`;
    const cached = this.keyObjectCache.get(cacheKey);
    if (cached) return cached;

    const findKey = (keys: JwkEntry[]) =>
      keys.find((k) => {
        if (k.use && k.use !== "sig") return false;
        if (kid && k.kid && k.kid !== kid) return false;
        if (alg === "RS256" && k.kty !== "RSA") return false;
        if (alg === "ES256" && k.kty !== "EC") return false;
        return true;
      });

    let keys = await this.fetchJwks(false);
    let match = findKey(keys);
    if (!match && kid) {
      keys = await this.fetchJwks(true);
      match = findKey(keys);
    }
    if (!match) return null;

    try {
      const keyObj = createPublicKey({ key: match as JsonWebKey, format: "jwk" });
      this.keyObjectCache.set(cacheKey, keyObj);
      return keyObj;
    } catch {
      return null;
    }
  }

  /** Verifies a raw JWT string (without "Bearer ") and returns the authenticated user or null. */
  async verifyToken(token: string): Promise<JwtUser | null> {
    if (!this.configured) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
    if (!rawHeader || !rawPayload || !rawSig) return null;

    const header = decodeBase64UrlJson<JwtHeader>(rawHeader);
    const payload = decodeBase64UrlJson<JwtPayload>(rawPayload);
    if (!header || !payload || typeof header.alg !== "string") return null;

    const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`, "utf8");
    let sigBytes: Buffer;
    try {
      sigBytes = Buffer.from(rawSig, "base64url");
    } catch {
      return null;
    }

    if (header.alg === "HS256") {
      if (!this.secret) return null;
      const expected = createHmac("sha256", this.secret).update(signingInput).digest();
      if (sigBytes.length !== expected.length || !timingSafeEqual(sigBytes, expected)) {
        return null;
      }
    } else if (header.alg === "RS256" || header.alg === "ES256") {
      if (!this.jwksUrl) return null;
      const keyObj = await this.resolvePublicKey(header.kid, header.alg);
      if (!keyObj) return null;
      const ok =
        header.alg === "ES256"
          ? verify("sha256", signingInput, { key: keyObj, dsaEncoding: "ieee-p1363" }, sigBytes)
          : verify("sha256", signingInput, keyObj, sigBytes);
      if (!ok) return null;
    } else {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    if (nowSec > payload.exp + this.clockToleranceSec) return null;
    if (typeof payload.nbf === "number" && nowSec + this.clockToleranceSec < payload.nbf) {
      return null;
    }
    if (this.issuer && payload.iss !== this.issuer) return null;
    if (this.audience && !audienceMatches(payload.aud, this.audience)) return null;

    if (typeof payload.sub !== "string" || payload.sub.trim().length === 0) return null;
    const userId = payload.sub.trim();
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    const meta = payload.user_metadata;
    const rawName =
      (typeof meta?.full_name === "string" && meta.full_name) ||
      (typeof meta?.name === "string" && meta.name) ||
      null;
    const displayName = rawName ? rawName.trim() || null : null;

    const appTenant = payload.app_metadata?.zg_tenant_id;
    const appMetadataTenantId =
      typeof appTenant === "string" && UUID_RE.test(appTenant)
        ? appTenant.toLowerCase()
        : undefined;

    return {
      userId,
      email,
      displayName,
      ...(appMetadataTenantId ? { appMetadataTenantId } : {}),
    };
  }
}

/** Builds a SupabaseJwtVerifier from standard environment variables, or returns null if unconfigured. */
export function jwtVerifierFromEnv(
  env: Record<string, string | undefined> = process.env,
): SupabaseJwtVerifier | null {
  const jwtSecret = env.ZG_SUPABASE_JWT_SECRET || env.SUPABASE_JWT_SECRET || undefined;
  const supabaseUrl = (env.ZG_SUPABASE_URL || env.SUPABASE_URL || "").replace(/\/+$/, "");
  const jwksUrl =
    env.ZG_SUPABASE_JWKS_URL ||
    (supabaseUrl ? `${supabaseUrl}/auth/v1/.well-known/jwks.json` : undefined);
  if (!jwtSecret && !jwksUrl) return null;
  return new SupabaseJwtVerifier({
    jwtSecret,
    jwksUrl,
    issuer: env.ZG_SUPABASE_JWT_ISSUER || undefined,
    audience: env.ZG_SUPABASE_JWT_AUDIENCE || undefined,
  });
}

/** Signs an HS256 JWT (used by unit and integration tests). */
export function signHs256Jwt(
  payload: Record<string, unknown>,
  secret: string,
  header: Record<string, unknown> = { alg: "HS256", typ: "JWT" },
): string {
  const h = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const p = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}
