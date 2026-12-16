/**
 * Layer 1 Inbound/Outbound Email adapter (doc 06 §3, §7; SME-3 follow-on).
 *
 * - Webhook HMAC-SHA256 verification + SPF/DKIM/DMARC authentication checks
 * - RFC In-Reply-To / References threading
 * - HTML actionable approval templates with signed links and plain-text fallback
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  type AdapterHttpRequest,
  ChannelEvent,
  type ChannelOutboundAction,
  type IChannelAdapter,
  type OutboundDelivery,
} from "../contracts.ts";
import {
  buildSignedApprovalUrl,
  formatCitationsMarkdown,
  getHeader,
  stripMarkdown,
} from "./common.ts";

export interface OutboundEmailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
}

export interface EmailAdapterConfig {
  /** Shared webhook signing secret for X-Email-Signature (HMAC-SHA256). */
  webhookSecret: string;
  /** Outbound From email address (e.g. "sme@company.com"). */
  fromAddress: string;
  /** Default tenant UUID for inbound emails. */
  tenantId?: string;
  /** Require SPF/DKIM/DMARC checks to pass on inbound emails (default true). */
  requireAuthPass?: boolean;
  /** Base URL for signed approval action links in HTML/plain-text approval cards. */
  approvalBaseUrl?: string;
  /** Secret for signing approval links (defaults to webhookSecret). */
  approvalSigningSecret?: string;
  /** Pluggable mail transport (SMTP / Resend / Postmark / test recorder). */
  sendMail: (mail: OutboundEmailMessage) => Promise<{ messageId: string }>;
  /** Injectable clock in epoch seconds for deterministic tests. */
  now?: () => number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeEmailAddress(raw: string): string {
  const angle = /<([^>]+)>/.exec(raw);
  return (angle?.[1] ?? raw).trim().toLowerCase();
}

export class EmailAdapter implements IChannelAdapter {
  readonly platform = "email" as const;
  private readonly webhookSecret: string;
  private readonly fromAddress: string;
  private readonly tenantId: string | undefined;
  private readonly requireAuthPass: boolean;
  private readonly approvalBaseUrl: string | undefined;
  private readonly approvalSigningSecret: string;
  private readonly sendMail: (mail: OutboundEmailMessage) => Promise<{ messageId: string }>;
  private readonly now: () => number;

  constructor(config: EmailAdapterConfig) {
    this.webhookSecret = config.webhookSecret;
    this.fromAddress = config.fromAddress;
    this.tenantId = config.tenantId;
    this.requireAuthPass = config.requireAuthPass ?? true;
    this.approvalBaseUrl = config.approvalBaseUrl;
    this.approvalSigningSecret = config.approvalSigningSecret ?? config.webhookSecret;
    this.sendMail = config.sendMail;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Verifies HMAC-SHA256 `X-Email-Signature` and SPF/DKIM/DMARC authentication
   * results (doc 06 §3 Platform Integration Matrix).
   */
  async verifySignature(req: AdapterHttpRequest): Promise<boolean> {
    const signature = getHeader(req.headers, "x-email-signature");
    if (!signature) return false;

    const expected = createHmac("sha256", this.webhookSecret)
      .update(req.rawBody, "utf8")
      .digest("hex");
    const presentedBuf = Buffer.from(signature.replace(/^sha256=/i, ""), "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (presentedBuf.length !== expectedBuf.length || !timingSafeEqual(presentedBuf, expectedBuf)) {
      return false;
    }

    if (this.requireAuthPass) {
      const body = asRecord(req.body);
      const auth = asRecord(body.auth_results ?? body.authentication);
      const spf = String(auth.spf ?? "").toLowerCase();
      const dkim = String(auth.dkim ?? "").toLowerCase();
      const dmarc = String(auth.dmarc ?? "").toLowerCase();
      if (spf !== "pass" || dkim !== "pass" || (dmarc !== "pass" && dmarc !== "none")) {
        return false;
      }
    }

    return true;
  }

  /**
   * Normalizes an inbound email webhook payload into ChannelEvent using RFC
   * `References` / `In-Reply-To` threading.
   */
  async normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent> {
    const raw = asRecord(req.body);
    const from = normalizeEmailAddress(String(raw.from ?? ""));
    const to = normalizeEmailAddress(String(raw.to ?? this.fromAddress));
    const messageId =
      (typeof raw.message_id === "string" && raw.message_id) || `<${randomUUID()}@inbound>`;
    const inReplyTo = typeof raw.in_reply_to === "string" ? raw.in_reply_to.trim() : null;
    const references = Array.isArray(raw.references)
      ? raw.references.map(String)
      : typeof raw.references === "string"
        ? raw.references.split(/\s+/).filter(Boolean)
        : [];
    const threadId = references[0] ?? inReplyTo ?? messageId;

    const subject = typeof raw.subject === "string" ? raw.subject.trim() : "";
    const textBody = typeof raw.text === "string" ? raw.text.trim() : "";
    const tenantId =
      (typeof raw.tenant_id === "string" ? raw.tenant_id : undefined) ?? this.tenantId;
    const isDirect =
      to === normalizeEmailAddress(this.fromAddress) ||
      textBody.endsWith("?") ||
      subject.endsWith("?");

    return ChannelEvent.parse({
      event_id: messageId,
      tenant_id: tenantId,
      platform: "email",
      channel_id: from,
      thread_id: threadId,
      platform_user_id: from,
      resolved_role: "employee",
      event_type: isDirect ? "direct_query" : "passive_message",
      text: subject && !textBody.includes(subject) ? `${subject}\n\n${textBody}`.trim() : textBody,
      timestamp:
        typeof raw.timestamp === "string" && raw.timestamp
          ? raw.timestamp
          : new Date(this.now() * 1000).toISOString(),
      raw_metadata: {
        subject,
        to,
        in_reply_to: inReplyTo,
        references,
      },
    });
  }

  /**
   * Renders HTML actionable approval templates (with signed links) and
   * plain-text fallback, preserving RFC `In-Reply-To` / `References` headers.
   */
  async dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery> {
    const to = action.channel_id.startsWith("dm:")
      ? (action.recipient_user_id ?? action.channel_id.slice("dm:".length))
      : action.channel_id;
    const mail = this.buildOutboundEmail(to, action);
    const sent = await this.sendMail(mail);
    return {
      delivery_id: sent.messageId,
      timestamp: new Date(),
    };
  }

  /** Builds both HTML and plain-text email representations with RFC threading headers. */
  buildOutboundEmail(to: string, action: ChannelOutboundAction): OutboundEmailMessage {
    const headers: Record<string, string> = {};
    if (action.thread_id) {
      headers["In-Reply-To"] = action.thread_id;
      headers.References = action.thread_id;
    }

    const citationFooter = formatCitationsMarkdown(action.citations);
    const plainBody = stripMarkdown(`${action.body_markdown}${citationFooter}`);
    const escapedHtmlBody = escapeHtml(`${action.body_markdown}${citationFooter}`).replace(
      /\n/g,
      "<br/>",
    );

    if (action.action_type === "approval_card" && action.interactive_payload) {
      const { approval_id } = action.interactive_payload;
      const links: { label: string; url: string; color: string }[] = [];
      if (this.approvalBaseUrl) {
        links.push(
          {
            label: "Approve Policy",
            url: buildSignedApprovalUrl(
              this.approvalBaseUrl,
              this.approvalSigningSecret,
              approval_id,
              "approve",
              86_400,
              this.now(),
            ),
            color: "#16a34a",
          },
          {
            label: "Edit Ruling",
            url: buildSignedApprovalUrl(
              this.approvalBaseUrl,
              this.approvalSigningSecret,
              approval_id,
              "edit",
              86_400,
              this.now(),
            ),
            color: "#2563eb",
          },
          {
            label: "Reject",
            url: buildSignedApprovalUrl(
              this.approvalBaseUrl,
              this.approvalSigningSecret,
              approval_id,
              "reject",
              86_400,
              this.now(),
            ),
            color: "#dc2626",
          },
        );
      }

      const buttonsHtml = links
        .map(
          (l) =>
            `<a href="${escapeHtml(l.url)}" style="display:inline-block;padding:10px 16px;margin-right:8px;background:${l.color};color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">${escapeHtml(l.label)}</a>`,
        )
        .join("");

      const textLinks = links.map((l) => `${l.label}: ${l.url}`).join("\n");
      return {
        from: this.fromAddress,
        to,
        subject: `[Action Required] Policy Escalation ${approval_id}`,
        text: textLinks ? `${plainBody}\n\n${textLinks}` : plainBody,
        html: `<div style="font-family:sans-serif;line-height:1.5;"><h2>Policy Escalation Required</h2><p>${escapedHtmlBody}</p><div style="margin-top:16px;">${buttonsHtml}</div></div>`,
        headers,
      };
    }

    return {
      from: this.fromAddress,
      to,
      subject: "Zettel-Gres SME Update",
      text: plainBody,
      html: `<div style="font-family:sans-serif;line-height:1.5;"><p>${escapedHtmlBody}</p></div>`,
      headers,
    };
  }
}
