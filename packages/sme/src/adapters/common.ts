/**
 * Shared helpers for Layer 1 channel adapters (doc 06 §3, §7).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { OutboundCitation } from "../contracts.ts";

/** Case-insensitive HTTP header lookup returning the first string value. */
export function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

export interface ParsedApprovalCallback {
  action: "approve" | "edit" | "reject";
  approvalId: string;
}

const CALLBACK_RE =
  /^sme:(approve|edit|reject):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Parses `sme:(approve|edit|reject):<uuid>` callback identifiers. */
export function parseApprovalCallbackId(customId: string): ParsedApprovalCallback | null {
  const match = CALLBACK_RE.exec(customId.trim());
  if (!match) return null;
  const action = match[1]?.toLowerCase() as "approve" | "edit" | "reject";
  const approvalId = match[2];
  if (!action || !approvalId) return null;
  return { action, approvalId };
}

/** Formats citations into a compact markdown footer. */
export function formatCitationsMarkdown(
  citations: readonly OutboundCitation[] | undefined,
): string {
  if (!citations || citations.length === 0) return "";
  const lines = citations.map(
    (c, idx) => `${idx + 1}. **${c.title}** (\`${c.ring_tier}\`, \`${c.node_id}\`)`,
  );
  return `\n\n**Sources:**\n${lines.join("\n")}`;
}

/** Strips basic markdown syntax for plain-text channels (SMS, plain-text email). */
export function stripMarkdown(md: string): string {
  return md
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^>\s?/gm, "")
    .trim();
}

export interface SignedApprovalTokenPayload {
  approvalId: string;
  action: "approve" | "edit" | "reject";
  exp: number;
}

/**
 * Generates an HMAC-SHA256 signed token for short-code approval links used by
 * SMS and Email adapters.
 */
export function signApprovalToken(secret: string, payload: SignedApprovalTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

/** Verifies an HMAC-SHA256 signed approval token and checks expiration. */
export function verifyApprovalToken(
  secret: string,
  token: string,
  nowSec = Math.floor(Date.now() / 1000),
): SignedApprovalTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, presentedSig] = parts;
  if (!encoded || !presentedSig) return null;

  const expectedSig = createHmac("sha256", secret).update(encoded).digest("base64url");
  const presentedBuf = Buffer.from(presentedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (presentedBuf.length !== expectedBuf.length || !timingSafeEqual(presentedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<SignedApprovalTokenPayload>;
    if (
      typeof parsed.approvalId !== "string" ||
      (parsed.action !== "approve" && parsed.action !== "edit" && parsed.action !== "reject") ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp < nowSec) return null;
    return {
      approvalId: parsed.approvalId,
      action: parsed.action,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

/** Builds a signed approval URL for plain-text/HTML channels. */
export function buildSignedApprovalUrl(
  baseUrl: string,
  secret: string,
  approvalId: string,
  action: "approve" | "edit" | "reject",
  ttlSeconds = 86_400,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const token = signApprovalToken(secret, { approvalId, action, exp: nowSec + ttlSeconds });
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}token=${encodeURIComponent(token)}`;
}
