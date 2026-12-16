/**
 * Layer 1 Twilio SMS / WhatsApp adapter (doc 06 §3, §7; SME-3 follow-on).
 *
 * - X-Twilio-Signature HMAC-SHA1 validation over full webhook URL + sorted form params
 * - Flattened conversation-window threading (single active thread per sender per day)
 * - Plain-text approval cards with signed short-code approval links
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type AdapterHttpRequest,
  ChannelEvent,
  type ChannelOutboundAction,
  type EventAttachment,
  type IChannelAdapter,
  type OutboundDelivery,
} from "../contracts.ts";
import {
  buildSignedApprovalUrl,
  formatCitationsMarkdown,
  getHeader,
  stripMarkdown,
} from "./common.ts";

export interface TwilioAdapterConfig {
  /** Twilio Auth Token used for X-Twilio-Signature and REST API Basic Auth. */
  authToken: string;
  /** Twilio Account SID (AC...). */
  accountSid: string;
  /** Outbound Twilio sender number (e.g. "+15551234567" or "whatsapp:+14155238886"). */
  fromNumber: string;
  /** Default tenant UUID for inbound messages. */
  tenantId?: string;
  /** Full public webhook URL used for Twilio signature computation when req.url is relative. */
  webhookUrl?: string;
  /** Base URL for signed short-code approval links (e.g. https://host/api/v1/webhooks/approval). */
  approvalBaseUrl?: string;
  /** Secret for signing approval links (defaults to authToken when omitted). */
  approvalSigningSecret?: string;
  /** Override Twilio REST API base URL. */
  apiBaseUrl?: string;
  /** Injectable clock in epoch seconds for deterministic tests. */
  now?: () => number;
  /** Injectable fetch implementation for tests. */
  fetch?: typeof fetch;
}

const SHORT_CODE_APPROVAL_RE =
  /^(APPROVE|EDIT|REJECT)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\s+([\s\S]+))?$/i;

function parseFormParams(req: AdapterHttpRequest): Record<string, string> {
  const out: Record<string, string> = {};
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    if (Object.keys(out).length > 0) return out;
  }
  if (req.rawBody) {
    const params = new URLSearchParams(req.rawBody);
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
  }
  return out;
}

/** Computes the Twilio X-Twilio-Signature (base64 HMAC-SHA1 over URL + sorted params). */
export function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + (params[key] ?? "");
  }
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

export class TwilioAdapter implements IChannelAdapter {
  readonly platform = "sms" as const;
  private readonly authToken: string;
  private readonly accountSid: string;
  private readonly fromNumber: string;
  private readonly tenantId: string | undefined;
  private readonly webhookUrl: string | undefined;
  private readonly approvalBaseUrl: string | undefined;
  private readonly approvalSigningSecret: string;
  private readonly apiBaseUrl: string;
  private readonly now: () => number;
  private readonly fetchFn: typeof fetch;

  constructor(config: TwilioAdapterConfig) {
    this.authToken = config.authToken;
    this.accountSid = config.accountSid;
    this.fromNumber = config.fromNumber;
    this.tenantId = config.tenantId;
    this.webhookUrl = config.webhookUrl;
    this.approvalBaseUrl = config.approvalBaseUrl;
    this.approvalSigningSecret = config.approvalSigningSecret ?? config.authToken;
    this.apiBaseUrl = (config.apiBaseUrl ?? "https://api.twilio.com/2010-04-01").replace(/\/$/, "");
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.fetchFn = config.fetch ?? globalThis.fetch;
  }

  /** Verifies Twilio's `X-Twilio-Signature` header (doc 06 §7). */
  async verifySignature(req: AdapterHttpRequest): Promise<boolean> {
    const signature = getHeader(req.headers, "x-twilio-signature");
    if (!signature) return false;
    const url = (req.url && /^https?:\/\//i.test(req.url) ? req.url : undefined) ?? this.webhookUrl;
    if (!url) return false;

    const params = parseFormParams(req);
    const expected = computeTwilioSignature(this.authToken, url, params);
    const presentedBuf = Buffer.from(signature, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (presentedBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(presentedBuf, expectedBuf);
  }

  /**
   * Normalizes an inbound Twilio SMS/WhatsApp webhook payload into ChannelEvent
   * using a flattened daily conversation window per sender.
   */
  async normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent> {
    const params = parseFormParams(req);
    const from = params.From ?? "";
    const to = params.To ?? this.fromNumber;
    const body = (params.Body ?? "").trim();
    const messageSid = params.MessageSid ?? params.SmsSid ?? "";
    const tenantId = params.tenant_id ?? this.tenantId;

    const nowDate = new Date(this.now() * 1000);
    const windowKey = nowDate.toISOString().slice(0, 10);
    const threadId = `sms_window:${from}:${windowKey}`;

    const attachments: EventAttachment[] = [];
    const numMedia = Number(params.NumMedia ?? 0);
    for (let i = 0; i < numMedia && i < 10; i++) {
      const url = params[`MediaUrl${i}`];
      const type = params[`MediaContentType${i}`] ?? "application/octet-stream";
      if (url) attachments.push({ type, url });
    }

    const approvalMatch = SHORT_CODE_APPROVAL_RE.exec(body);
    if (approvalMatch) {
      const action = approvalMatch[1]?.toLowerCase() as "approve" | "edit" | "reject";
      const approvalId = approvalMatch[2] ?? "";
      const ruling = (approvalMatch[3] ?? "").trim();
      return ChannelEvent.parse({
        event_id: messageSid,
        tenant_id: tenantId,
        platform: "sms",
        channel_id: from,
        thread_id: threadId,
        platform_user_id: from,
        resolved_role: "employee",
        event_type: "approval_action",
        text: ruling,
        ...(attachments.length > 0 ? { attachments } : {}),
        timestamp: nowDate.toISOString(),
        raw_metadata: {
          to,
          approval_id: approvalId,
          action,
          twilio_sid: messageSid,
        },
      });
    }

    const isDirect = body.endsWith("?") || /^(@sme|ask\b|question:)/i.test(body);

    return ChannelEvent.parse({
      event_id: messageSid,
      tenant_id: tenantId,
      platform: "sms",
      channel_id: from,
      thread_id: threadId,
      platform_user_id: from,
      resolved_role: "employee",
      event_type: isDirect ? "direct_query" : "passive_message",
      text: body,
      ...(attachments.length > 0 ? { attachments } : {}),
      timestamp: nowDate.toISOString(),
      raw_metadata: {
        to,
        twilio_sid: messageSid,
      },
    });
  }

  /**
   * Renders a plain-text SMS/WhatsApp message (with signed approval links for
   * approval_card actions) and dispatches it via Twilio's Messages REST API.
   */
  async dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery> {
    const to = action.channel_id.startsWith("dm:")
      ? (action.recipient_user_id ?? action.channel_id.slice("dm:".length))
      : action.channel_id;
    const bodyText = this.formatPlainTextBody(action);

    const form = new URLSearchParams({
      To: to,
      From: this.fromNumber,
      Body: bodyText,
    });
    const authHeader = `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString("base64")}`;

    const res = await this.fetchFn(
      `${this.apiBaseUrl}/Accounts/${encodeURIComponent(this.accountSid)}/Messages.json`,
      {
        method: "POST",
        headers: {
          authorization: authHeader,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      },
    );

    if (!res.ok) {
      throw new Error(`Twilio SMS dispatch failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { sid?: string };
    return {
      delivery_id: data.sid ?? `sms_${Date.now()}`,
      timestamp: new Date(),
    };
  }

  /** Formats outbound markdown into plain text with optional signed approval links. */
  formatPlainTextBody(action: ChannelOutboundAction): string {
    const base = stripMarkdown(
      `${action.body_markdown}${formatCitationsMarkdown(action.citations)}`,
    );
    if (action.action_type !== "approval_card" || !action.interactive_payload) {
      return base;
    }

    const { approval_id } = action.interactive_payload;
    const lines = [base, ""];
    if (this.approvalBaseUrl) {
      const approveUrl = buildSignedApprovalUrl(
        this.approvalBaseUrl,
        this.approvalSigningSecret,
        approval_id,
        "approve",
        86_400,
        this.now(),
      );
      const rejectUrl = buildSignedApprovalUrl(
        this.approvalBaseUrl,
        this.approvalSigningSecret,
        approval_id,
        "reject",
        86_400,
        this.now(),
      );
      lines.push(`Approve: ${approveUrl}`);
      lines.push(`Reject: ${rejectUrl}`);
    }
    lines.push(`Or reply: APPROVE ${approval_id} <ruling>`);
    return lines.join("\n");
  }
}
