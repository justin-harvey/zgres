/**
 * Layer 1 Slack channel adapter (doc 06 §3, §7; SME-3 Priority 1).
 *
 * - HMAC-SHA256 verification via X-Slack-Signature + X-Slack-Request-Timestamp
 *   with < 300 s replay window
 * - Events API + url_verification handshake
 * - thread_ts parent-child tracking
 * - Block Kit interactive approval cards and callback handling (block_actions + view_submission)
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type AdapterHttpRequest,
  ChannelEvent,
  type ChannelOutboundAction,
  type IChannelAdapter,
  type OutboundDelivery,
} from "../contracts.ts";
import { formatCitationsMarkdown, getHeader, parseApprovalCallbackId } from "./common.ts";

export const SLACK_DEFAULT_MAX_SKEW_SECONDS = 300;

export interface SlackAdapterConfig {
  /** Slack App Signing Secret for HMAC-SHA256 webhook verification. */
  signingSecret: string;
  /** Slack Bot User OAuth Token (xoxb-...). */
  botToken: string;
  /** Default tenant UUID when teamTenantMap does not match. */
  tenantId?: string;
  /** Optional team_id -> tenant_id mapping for multi-tenant Slack workspaces. */
  teamTenantMap?: Record<string, string>;
  /** Override Slack Web API base URL (defaults to https://slack.com/api). */
  apiBaseUrl?: string;
  /** Maximum allowed clock skew in seconds (default 300, doc 06 §7). */
  maxTimestampSkewSeconds?: number;
  /** Injectable clock in epoch seconds for deterministic tests. */
  now?: () => number;
  /** Injectable fetch implementation for tests. */
  fetch?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * Extracts the JSON payload from a Slack request, supporting both Events API
 * JSON bodies and `application/x-www-form-urlencoded` interactivity callbacks
 * (`payload=<json>`).
 */
export function parseSlackInboundBody(req: AdapterHttpRequest): Record<string, unknown> {
  const body = asRecord(req.body);
  if (typeof body.payload === "string") {
    try {
      return asRecord(JSON.parse(body.payload));
    } catch {
      return {};
    }
  }
  if (Object.keys(body).length > 0) return body;
  if (req.rawBody) {
    const params = new URLSearchParams(req.rawBody);
    const payloadStr = params.get("payload");
    if (payloadStr) {
      try {
        return asRecord(JSON.parse(payloadStr));
      } catch {
        return {};
      }
    }
    try {
      return asRecord(JSON.parse(req.rawBody));
    } catch {
      return {};
    }
  }
  return {};
}

/** Returns `{ challenge }` if the Slack payload is an Events API url_verification handshake. */
export function getSlackUrlVerificationChallenge(body: unknown): { challenge: string } | null {
  const rec = asRecord(body);
  if (rec.type === "url_verification" && typeof rec.challenge === "string") {
    return { challenge: rec.challenge };
  }
  return null;
}

function stripSlackBotMention(text: string): string {
  return text.replace(/^<@[A-Z0-9_]+>\s*/i, "").trim();
}

function extractSlackStateText(state: unknown): string {
  const values = asRecord(asRecord(state).values);
  const parts: string[] = [];
  for (const block of Object.values(values)) {
    for (const actionState of Object.values(asRecord(block))) {
      const val = asRecord(actionState).value;
      if (typeof val === "string" && val.trim()) {
        parts.push(val.trim());
      }
    }
  }
  return parts.join("\n");
}

function parseSlackActionValue(value: unknown): { content?: string; title?: string } {
  if (typeof value !== "string" || !value.trim()) return {};
  if (value.trim().startsWith("{")) {
    try {
      const parsed = asRecord(JSON.parse(value));
      return {
        content: typeof parsed.content === "string" ? parsed.content : undefined,
        title: typeof parsed.title === "string" ? parsed.title : undefined,
      };
    } catch {
      return {};
    }
  }
  if (parseApprovalCallbackId(value)) return {};
  return { content: value.trim() };
}

export class SlackAdapter implements IChannelAdapter {
  readonly platform = "slack" as const;
  private readonly signingSecret: string;
  private readonly botToken: string;
  private readonly tenantId: string | undefined;
  private readonly teamTenantMap: Record<string, string>;
  private readonly apiBaseUrl: string;
  private readonly maxTimestampSkewSeconds: number;
  private readonly now: () => number;
  private readonly fetchFn: typeof fetch;

  constructor(config: SlackAdapterConfig) {
    this.signingSecret = config.signingSecret;
    this.botToken = config.botToken;
    this.tenantId = config.tenantId;
    this.teamTenantMap = config.teamTenantMap ?? {};
    this.apiBaseUrl = (config.apiBaseUrl ?? "https://slack.com/api").replace(/\/$/, "");
    this.maxTimestampSkewSeconds = config.maxTimestampSkewSeconds ?? SLACK_DEFAULT_MAX_SKEW_SECONDS;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.fetchFn = config.fetch ?? globalThis.fetch;
  }

  /**
   * Verifies Slack's `v0=` HMAC-SHA256 signature and enforces the `< 300 s`
   * replay window (doc 06 §7).
   */
  async verifySignature(req: AdapterHttpRequest): Promise<boolean> {
    const signature = getHeader(req.headers, "x-slack-signature");
    const timestamp = getHeader(req.headers, "x-slack-request-timestamp");
    if (!signature || !timestamp) return false;

    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxTimestampSkewSeconds) {
      return false;
    }

    const baseString = `v0:${timestamp}:${req.rawBody}`;
    const expected = `v0=${createHmac("sha256", this.signingSecret).update(baseString).digest("hex")}`;
    const presentedBuf = Buffer.from(signature, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (presentedBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(presentedBuf, expectedBuf);
  }

  /**
   * Normalizes Slack Events API (`event_callback`) and Block Kit interactivity
   * callbacks (`block_actions`, `view_submission`) into canonical ChannelEvent format.
   */
  async normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent> {
    const payload = parseSlackInboundBody(req);
    const teamId =
      (typeof payload.team_id === "string" ? payload.team_id : undefined) ??
      (typeof asRecord(payload.team).id === "string"
        ? (asRecord(payload.team).id as string)
        : undefined);
    const tenantId =
      (teamId ? this.teamTenantMap[teamId] : undefined) ??
      (typeof payload.tenant_id === "string" ? payload.tenant_id : undefined) ??
      this.tenantId;

    // 1. Block Kit button callback (block_actions) -> approval_action
    if (payload.type === "block_actions") {
      const actions = Array.isArray(payload.actions) ? payload.actions : [];
      const firstAction = asRecord(actions[0]);
      const actionId = typeof firstAction.action_id === "string" ? firstAction.action_id : "";
      const actionValue = typeof firstAction.value === "string" ? firstAction.value : "";
      const parsed = parseApprovalCallbackId(actionId) ?? parseApprovalCallbackId(actionValue);

      const user = asRecord(payload.user);
      const channel = asRecord(payload.channel);
      const message = asRecord(payload.message);
      const stateText = extractSlackStateText(payload.state);
      const valueMeta = parseSlackActionValue(actionValue);
      const content =
        stateText ||
        valueMeta.content ||
        (typeof payload.ruling_text === "string" ? payload.ruling_text : "");

      const actionTs =
        typeof firstAction.action_ts === "string" ? firstAction.action_ts : String(Date.now());
      const triggerId = typeof payload.trigger_id === "string" ? payload.trigger_id : "";
      const eventId = triggerId || `slack_act_${actionTs}`;
      const threadTs =
        (typeof message.thread_ts === "string" ? message.thread_ts : null) ??
        (typeof message.ts === "string" ? message.ts : null);

      return ChannelEvent.parse({
        event_id: eventId,
        tenant_id: tenantId,
        platform: "slack",
        channel_id:
          (typeof channel.id === "string" && channel.id) ||
          (typeof user.id === "string" ? `dm:${user.id}` : "slack-dm"),
        thread_id: threadTs,
        platform_user_id: typeof user.id === "string" ? user.id : "",
        resolved_role: "employee",
        event_type: "approval_action",
        text: content,
        timestamp: new Date().toISOString(),
        raw_metadata: {
          slack_type: "block_actions",
          team_id: teamId,
          trigger_id: triggerId || undefined,
          response_url: payload.response_url,
          action_id: actionId,
          ...(parsed ? { approval_id: parsed.approvalId, action: parsed.action } : {}),
          ...(valueMeta.title ? { title: valueMeta.title } : {}),
        },
      });
    }

    // 2. Modal submission (view_submission) -> approval_action
    if (payload.type === "view_submission") {
      const view = asRecord(payload.view);
      const user = asRecord(payload.user);
      const callbackId = typeof view.callback_id === "string" ? view.callback_id : "";
      const privateMeta = typeof view.private_metadata === "string" ? view.private_metadata : "";
      const parsed = parseApprovalCallbackId(callbackId) ?? parseApprovalCallbackId(privateMeta);
      const content = extractSlackStateText(view.state);

      return ChannelEvent.parse({
        event_id: `slack_view_${String(view.id ?? Date.now())}`,
        tenant_id: tenantId,
        platform: "slack",
        channel_id: typeof user.id === "string" ? `dm:${user.id}` : "slack-dm",
        thread_id: null,
        platform_user_id: typeof user.id === "string" ? user.id : "",
        resolved_role: "employee",
        event_type: "approval_action",
        text: content,
        timestamp: new Date().toISOString(),
        raw_metadata: {
          slack_type: "view_submission",
          team_id: teamId,
          callback_id: callbackId,
          ...(parsed ? { approval_id: parsed.approvalId, action: parsed.action } : {}),
        },
      });
    }

    // 3. Events API (event_callback)
    const event = asRecord(payload.event);
    const eventTypeStr = typeof event.type === "string" ? event.type : "";
    const isDirect = eventTypeStr === "app_mention" || event.channel_type === "im";
    const rawText = typeof event.text === "string" ? event.text : "";
    const text = isDirect ? stripSlackBotMention(rawText) : rawText;

    const eventTs = typeof event.ts === "string" ? event.ts : undefined;
    const threadTs =
      (typeof event.thread_ts === "string" ? event.thread_ts : null) ?? eventTs ?? null;
    const eventTimeSec =
      typeof payload.event_time === "number"
        ? payload.event_time
        : eventTs
          ? Math.floor(Number(eventTs))
          : Math.floor(Date.now() / 1000);

    return ChannelEvent.parse({
      event_id:
        (typeof payload.event_id === "string" && payload.event_id) ||
        (typeof event.client_msg_id === "string" && event.client_msg_id) ||
        eventTs ||
        "",
      tenant_id: tenantId,
      platform: "slack",
      channel_id: typeof event.channel === "string" ? event.channel : "",
      thread_id: threadTs,
      platform_user_id: typeof event.user === "string" ? event.user : "",
      resolved_role: "employee",
      event_type: isDirect ? "direct_query" : "passive_message",
      text,
      timestamp: new Date(eventTimeSec * 1000).toISOString(),
      raw_metadata: {
        slack_type: payload.type,
        slack_event_type: eventTypeStr,
        team_id: teamId,
        ts: eventTs,
        thread_ts: event.thread_ts,
      },
    });
  }

  /**
   * Dispatches outbound messages and Block Kit interactive approval cards via
   * Slack's `chat.postMessage` API (opening a DM via `conversations.open` when
   * `channel_id` starts with `dm:`).
   */
  async dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery> {
    let targetChannel = action.channel_id;
    if (action.channel_id.startsWith("dm:")) {
      const userId = action.recipient_user_id ?? action.channel_id.slice("dm:".length);
      targetChannel = await this.openDmChannel(userId);
    }

    const body = this.buildPostMessagePayload(targetChannel, action);
    const res = await this.fetchFn(`${this.apiBaseUrl}/chat.postMessage`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`Slack chat.postMessage HTTP error (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { ok?: boolean; error?: string; ts?: string };
    if (!data.ok) {
      throw new Error(`Slack chat.postMessage API error: ${data.error ?? "unknown"}`);
    }

    return {
      delivery_id: data.ts ?? `slack_${Date.now()}`,
      timestamp: new Date(),
    };
  }

  /** Builds a native Slack `chat.postMessage` payload with Block Kit components. */
  buildPostMessagePayload(channel: string, action: ChannelOutboundAction): Record<string, unknown> {
    if (action.action_type === "approval_card" && action.interactive_payload) {
      const { approval_id, callbacks } = action.interactive_payload;
      return {
        channel,
        text: `Policy Escalation Required (${approval_id})`,
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: "Policy Escalation Required" },
          },
          {
            type: "section",
            text: { type: "mrkdwn", text: action.body_markdown },
          },
          {
            type: "input",
            block_id: `sme_ruling_input:${approval_id}`,
            optional: true,
            label: { type: "plain_text", text: "Authoritative Ruling" },
            element: {
              type: "plain_text_input",
              action_id: "ruling_text",
              multiline: true,
              placeholder: { type: "plain_text", text: "Enter or edit the canonical policy rule" },
            },
          },
          {
            type: "actions",
            block_id: `sme_actions:${approval_id}`,
            elements: [
              {
                type: "button",
                style: "primary",
                text: { type: "plain_text", text: "Approve" },
                action_id: callbacks.approve_action,
                value: callbacks.approve_action,
              },
              {
                type: "button",
                text: { type: "plain_text", text: "Edit" },
                action_id: callbacks.edit_action,
                value: callbacks.edit_action,
              },
              {
                type: "button",
                style: "danger",
                text: { type: "plain_text", text: "Reject" },
                action_id: callbacks.reject_action,
                value: callbacks.reject_action,
              },
            ],
          },
        ],
      };
    }

    const citationFooter = formatCitationsMarkdown(action.citations);
    const payload: Record<string, unknown> = {
      channel,
      text: `${action.body_markdown}${citationFooter}`,
    };
    if (action.thread_id) {
      payload.thread_ts = action.thread_id;
    }
    if (action.citations && action.citations.length > 0) {
      payload.blocks = [
        {
          type: "section",
          text: { type: "mrkdwn", text: action.body_markdown },
        },
        {
          type: "context",
          elements: action.citations.map((c) => ({
            type: "mrkdwn",
            text: `*${c.title}* (\`${c.ring_tier}\` · \`${c.node_id}\`)`,
          })),
        },
      ];
    }
    return payload;
  }

  private async openDmChannel(userId: string): Promise<string> {
    const res = await this.fetchFn(`${this.apiBaseUrl}/conversations.open`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ users: userId }),
    });
    if (!res.ok) {
      throw new Error(`Slack conversations.open HTTP error (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      channel?: { id?: string };
    };
    if (!data.ok || !data.channel?.id) {
      throw new Error(`Slack conversations.open API error: ${data.error ?? "missing channel"}`);
    }
    return data.channel.id;
  }
}
