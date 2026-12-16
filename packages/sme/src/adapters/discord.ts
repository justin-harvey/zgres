/**
 * Layer 1 Discord channel adapter (doc 06 §3, §7; SME-3 Priority 1).
 *
 * - Ed25519 signature verification via X-Signature-Ed25519 + X-Signature-Timestamp
 * - Interactions API (PING, APPLICATION_COMMAND, MESSAGE_COMPONENT, MODAL_SUBMIT)
 *   and message events
 * - Native thread_id replies with automatic channel-mention fallback
 * - Rich Embeds + Button MessageComponent approval cards
 */
import { createPublicKey, type KeyObject, verify } from "node:crypto";
import {
  type AdapterHttpRequest,
  ChannelEvent,
  type ChannelOutboundAction,
  type IChannelAdapter,
  type OutboundDelivery,
} from "../contracts.ts";
import { formatCitationsMarkdown, getHeader, parseApprovalCallbackId } from "./common.ts";

// ASN.1 DER SubjectPublicKeyInfo prefix for a 32-byte raw Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const DISCORD_INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  MODAL_SUBMIT: 5,
} as const;

export const DISCORD_RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
} as const;

export interface DiscordAdapterConfig {
  /** 64-character hex-encoded Ed25519 public key from Discord Developer Portal. */
  publicKey: string;
  /** Bot token for outbound REST API calls. */
  botToken: string;
  /** Default tenant UUID when guildTenantMap does not match. */
  tenantId?: string;
  /** Optional guild_id -> tenant_id mapping for multi-tenant Discord bots. */
  guildTenantMap?: Record<string, string>;
  /** Optional bot user ID used to detect @mentions in passive message events. */
  botUserId?: string;
  /** Override Discord REST API base URL (defaults to https://discord.com/api/v10). */
  apiBaseUrl?: string;
  /** Optional replay window in seconds for X-Signature-Timestamp (disabled when omitted). */
  maxTimestampSkewSeconds?: number;
  /** Injectable clock in epoch seconds for deterministic tests. */
  now?: () => number;
  /** Injectable fetch implementation for tests. */
  fetch?: typeof fetch;
}

/** Returns true if the parsed Discord interaction body is a PING handshake. */
export function isDiscordPing(body: unknown): boolean {
  return (
    Boolean(body) &&
    typeof body === "object" &&
    (body as Record<string, unknown>).type === DISCORD_INTERACTION_TYPE.PING
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function extractCommandText(data: Record<string, unknown>): string {
  const options = Array.isArray(data.options) ? data.options : [];
  for (const preferred of ["question", "query", "text", "prompt"]) {
    const match = options.find((o) => asRecord(o).name === preferred);
    if (match && typeof asRecord(match).value === "string") {
      return (asRecord(match).value as string).trim();
    }
  }
  const firstString = options.find((o) => typeof asRecord(o).value === "string");
  if (firstString) return String(asRecord(firstString).value).trim();
  return typeof data.name === "string" ? data.name : "";
}

function extractModalText(data: Record<string, unknown>): string {
  const rows = Array.isArray(data.components) ? data.components : [];
  const values: string[] = [];
  for (const row of rows) {
    const inner = Array.isArray(asRecord(row).components)
      ? (asRecord(row).components as unknown[])
      : [];
    for (const comp of inner) {
      const val = asRecord(comp).value;
      if (typeof val === "string" && val.trim()) values.push(val.trim());
    }
  }
  return values.join("\n");
}

function stripDiscordMention(text: string, botUserId?: string): string {
  if (botUserId) {
    return text.replace(new RegExp(`<@!?${botUserId}>`, "g"), "").trim();
  }
  return text.replace(/^<@!?\d+>\s*/, "").trim();
}

export class DiscordAdapter implements IChannelAdapter {
  readonly platform = "discord" as const;
  private readonly keyObject: KeyObject | null;
  private readonly botToken: string;
  private readonly tenantId: string | undefined;
  private readonly guildTenantMap: Record<string, string>;
  private readonly botUserId: string | undefined;
  private readonly apiBaseUrl: string;
  private readonly maxTimestampSkewSeconds: number | undefined;
  private readonly now: () => number;
  private readonly fetchFn: typeof fetch;

  constructor(config: DiscordAdapterConfig) {
    this.botToken = config.botToken;
    this.tenantId = config.tenantId;
    this.guildTenantMap = config.guildTenantMap ?? {};
    this.botUserId = config.botUserId;
    this.apiBaseUrl = (config.apiBaseUrl ?? "https://discord.com/api/v10").replace(/\/$/, "");
    this.maxTimestampSkewSeconds = config.maxTimestampSkewSeconds;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.fetchFn = config.fetch ?? globalThis.fetch;

    const rawKey = Buffer.from(config.publicKey.trim(), "hex");
    if (rawKey.length === 32) {
      this.keyObject = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
        format: "der",
        type: "spki",
      });
    } else {
      this.keyObject = null;
    }
  }

  /**
   * Verifies Discord's Ed25519 request signature over `timestamp + rawBody`
   * (doc 06 §7).
   */
  async verifySignature(req: AdapterHttpRequest): Promise<boolean> {
    if (!this.keyObject) return false;
    const signature = getHeader(req.headers, "x-signature-ed25519");
    const timestamp = getHeader(req.headers, "x-signature-timestamp");
    if (!signature || !timestamp) return false;

    if (this.maxTimestampSkewSeconds !== undefined) {
      const ts = Number(timestamp);
      if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxTimestampSkewSeconds) {
        return false;
      }
    }

    const sigBuf = Buffer.from(signature, "hex");
    if (sigBuf.length !== 64) return false;

    try {
      return verify(
        null,
        Buffer.from(`${timestamp}${req.rawBody}`, "utf8"),
        this.keyObject,
        sigBuf,
      );
    } catch {
      return false;
    }
  }

  /**
   * Normalizes Discord Interactions API payloads (slash commands, button clicks,
   * modals) and message events into canonical ChannelEvent format.
   */
  async normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent> {
    const raw = asRecord(req.body);
    const guildId = typeof raw.guild_id === "string" ? raw.guild_id : undefined;
    const tenantId =
      (guildId ? this.guildTenantMap[guildId] : undefined) ??
      (typeof raw.tenant_id === "string" ? raw.tenant_id : undefined) ??
      this.tenantId;

    const member = asRecord(raw.member);
    const memberUser = asRecord(member.user);
    const directUser = asRecord(raw.user);
    const author = asRecord(raw.author);
    const platformUserId =
      (typeof memberUser.id === "string" && memberUser.id) ||
      (typeof directUser.id === "string" && directUser.id) ||
      (typeof author.id === "string" && author.id) ||
      "";

    const channel = asRecord(raw.channel);
    const isThreadChannel = channel.type === 10 || channel.type === 11 || channel.type === 12;
    const rawChannelId =
      (typeof raw.channel_id === "string" && raw.channel_id) ||
      (typeof channel.id === "string" && channel.id) ||
      "";
    const channelId =
      isThreadChannel && typeof channel.parent_id === "string" ? channel.parent_id : rawChannelId;
    const message = asRecord(raw.message);
    const threadId =
      (typeof raw.thread_id === "string" ? raw.thread_id : null) ??
      (isThreadChannel && rawChannelId ? rawChannelId : null) ??
      (typeof message.thread_id === "string" ? message.thread_id : null);

    const timestamp =
      typeof raw.timestamp === "string" && raw.timestamp ? raw.timestamp : new Date().toISOString();

    const interactionType = raw.type;
    const data = asRecord(raw.data);

    // 1. Slash command (APPLICATION_COMMAND) -> direct_query
    if (interactionType === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND) {
      return ChannelEvent.parse({
        event_id: String(raw.id ?? ""),
        tenant_id: tenantId,
        platform: "discord",
        channel_id: channelId,
        thread_id: threadId,
        platform_user_id: platformUserId,
        resolved_role: "employee",
        event_type: "direct_query",
        text: extractCommandText(data),
        timestamp,
        raw_metadata: {
          interaction_type: interactionType,
          interaction_id: raw.id,
          interaction_token: raw.token,
          guild_id: guildId,
          command_name: data.name,
        },
      });
    }

    // 2. Button click (MESSAGE_COMPONENT) or Modal Submit (MODAL_SUBMIT) -> approval_action
    if (
      interactionType === DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT ||
      interactionType === DISCORD_INTERACTION_TYPE.MODAL_SUBMIT
    ) {
      const customId = typeof data.custom_id === "string" ? data.custom_id : "";
      const parsed = parseApprovalCallbackId(customId);
      const modalText =
        interactionType === DISCORD_INTERACTION_TYPE.MODAL_SUBMIT ? extractModalText(data) : "";
      const explicitText =
        modalText ||
        (typeof data.content === "string" ? data.content : "") ||
        (typeof message.content === "string" ? message.content : "");

      return ChannelEvent.parse({
        event_id: String(raw.id ?? ""),
        tenant_id: tenantId,
        platform: "discord",
        channel_id: channelId,
        thread_id: threadId,
        platform_user_id: platformUserId,
        resolved_role: "employee",
        event_type: "approval_action",
        text: explicitText,
        timestamp,
        raw_metadata: {
          interaction_type: interactionType,
          interaction_id: raw.id,
          interaction_token: raw.token,
          custom_id: customId,
          guild_id: guildId,
          ...(parsed ? { approval_id: parsed.approvalId, action: parsed.action } : {}),
        },
      });
    }

    // 3. Message event (MESSAGE_CREATE / webhook bridge)
    const content = typeof raw.content === "string" ? raw.content : String(raw.text ?? "");
    const mentions = Array.isArray(raw.mentions) ? raw.mentions : [];
    const mentionsBot =
      (this.botUserId !== undefined &&
        (mentions.some((m) => asRecord(m).id === this.botUserId) ||
          content.includes(`<@${this.botUserId}>`) ||
          content.includes(`<@!${this.botUserId}>`))) ||
      raw.is_direct_query === true ||
      channel.type === 1; // DM channel

    return ChannelEvent.parse({
      event_id: String(raw.id ?? raw.event_id ?? ""),
      tenant_id: tenantId,
      platform: "discord",
      channel_id: channelId,
      thread_id: threadId,
      platform_user_id: platformUserId,
      resolved_role: "employee",
      event_type: mentionsBot ? "direct_query" : "passive_message",
      text: mentionsBot ? stripDiscordMention(content, this.botUserId) : content,
      timestamp,
      raw_metadata: {
        guild_id: guildId,
        message_id: raw.id,
      },
    });
  }

  /**
   * Renders and dispatches an outbound action to Discord:
   * - Approval cards use Rich Embeds + Button MessageComponents.
   * - Thread replies post to `thread_id` with automatic channel-mention fallback
   *   if the thread is unavailable (403/404).
   * - `dm:<userId>` targets open a DM channel first via `/users/@me/channels`.
   */
  async dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery> {
    const payload = this.buildMessagePayload(action);

    // Resolve DM channel if targeting a user DM.
    if (action.channel_id.startsWith("dm:")) {
      const recipientId = action.recipient_user_id ?? action.channel_id.slice("dm:".length);
      const dmChannelId = await this.openDmChannel(recipientId);
      return this.postChannelMessage(dmChannelId, payload);
    }

    // Native thread reply with channel-mention fallback if thread is unavailable.
    if (action.thread_id) {
      const res = await this.postChannelMessageRaw(action.thread_id, payload);
      if (res.ok) {
        const data = (await res.json()) as { id?: string };
        return { delivery_id: data.id ?? `discord_${Date.now()}`, timestamp: new Date() };
      }
      if (res.status !== 403 && res.status !== 404) {
        throw new Error(`Discord thread reply failed (${res.status}): ${await res.text()}`);
      }
      // Fallback: direct channel mention when thread is archived/deleted/inaccessible.
      const mentionPrefix = action.recipient_user_id ? `<@${action.recipient_user_id}> ` : "";
      const fallbackPayload = {
        ...payload,
        content: `${mentionPrefix}${payload.content ?? ""}`.trim(),
      };
      return this.postChannelMessage(action.channel_id, fallbackPayload);
    }

    return this.postChannelMessage(action.channel_id, payload);
  }

  /** Builds a native Discord message body (Rich Embed + MessageComponent buttons). */
  buildMessagePayload(action: ChannelOutboundAction): Record<string, unknown> {
    if (action.action_type === "approval_card" && action.interactive_payload) {
      const { callbacks } = action.interactive_payload;
      return {
        embeds: [
          {
            title: "Policy Escalation Required",
            description: action.body_markdown,
            color: 0xf59e0b,
            footer: { text: `Escalation ID: ${action.interactive_payload.approval_id}` },
          },
        ],
        components: [
          {
            type: 1, // Action Row
            components: [
              {
                type: 2, // Button
                style: 3, // Success (green)
                label: "Approve",
                custom_id: callbacks.approve_action,
              },
              {
                type: 2,
                style: 1, // Primary (blurple)
                label: "Edit",
                custom_id: callbacks.edit_action,
              },
              {
                type: 2,
                style: 4, // Danger (red)
                label: "Reject",
                custom_id: callbacks.reject_action,
              },
            ],
          },
        ],
      };
    }

    const citationFooter = formatCitationsMarkdown(action.citations);
    const body: Record<string, unknown> = {
      content: `${action.body_markdown}${citationFooter}`,
    };
    if (action.citations && action.citations.length > 0) {
      body.embeds = [
        {
          title: "Cited Memory Nodes",
          color: 0x10b981,
          fields: action.citations.map((c) => ({
            name: `${c.title} (${c.ring_tier})`,
            value: `\`${c.node_id}\``,
            inline: true,
          })),
        },
      ];
    }
    return body;
  }

  private async openDmChannel(recipientId: string): Promise<string> {
    const res = await this.fetchFn(`${this.apiBaseUrl}/users/@me/channels`, {
      method: "POST",
      headers: {
        authorization: `Bot ${this.botToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ recipient_id: recipientId }),
    });
    if (!res.ok) {
      throw new Error(`Discord DM open failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { id?: string };
    if (!data.id) throw new Error("Discord DM open returned no channel id");
    return data.id;
  }

  private async postChannelMessageRaw(
    channelId: string,
    payload: Record<string, unknown>,
  ): Promise<Response> {
    return this.fetchFn(`${this.apiBaseUrl}/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bot ${this.botToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  }

  private async postChannelMessage(
    channelId: string,
    payload: Record<string, unknown>,
  ): Promise<OutboundDelivery> {
    const res = await this.postChannelMessageRaw(channelId, payload);
    if (!res.ok) {
      throw new Error(`Discord message post failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { id?: string };
    return {
      delivery_id: data.id ?? `discord_${Date.now()}`,
      timestamp: new Date(),
    };
  }
}
