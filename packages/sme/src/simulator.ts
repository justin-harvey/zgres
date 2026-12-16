/**
 * Simulator channel adapter (doc 06 §3 Platform Integration Matrix).
 *
 * Uses bearer token verification, generates synthetic event/thread IDs when
 * omitted, and records outbound actions in memory for tests and the UI
 * simulator console.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  type AdapterHttpRequest,
  ChannelEvent,
  type ChannelOutboundAction,
  type IChannelAdapter,
  type OutboundDelivery,
} from "./contracts.ts";

export interface RecordedOutbound extends OutboundDelivery {
  action: ChannelOutboundAction;
}

export class SimulatorAdapter implements IChannelAdapter {
  readonly platform = "simulator" as const;
  readonly outboundLog: RecordedOutbound[] = [];
  private readonly expectedToken: string | undefined;

  constructor(opts: { token?: string } = {}) {
    this.expectedToken = opts.token;
  }

  async verifySignature(req: AdapterHttpRequest): Promise<boolean> {
    if (!this.expectedToken) return true;
    const raw = req.headers.authorization;
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (!header?.startsWith("Bearer ")) return false;
    const presented = Buffer.from(header.slice("Bearer ".length).trim());
    const expected = Buffer.from(this.expectedToken);
    if (presented.length !== expected.length) return false;
    return timingSafeEqual(presented, expected);
  }

  async normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent> {
    const raw = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      unknown
    >;
    const normalized = {
      event_id:
        typeof raw.event_id === "string" && raw.event_id ? raw.event_id : `sim_${randomUUID()}`,
      tenant_id: raw.tenant_id,
      platform: "simulator" as const,
      channel_id:
        typeof raw.channel_id === "string" && raw.channel_id ? raw.channel_id : "sim-channel",
      thread_id:
        raw.thread_id === null
          ? null
          : typeof raw.thread_id === "string"
            ? raw.thread_id
            : `sim_thread_${randomUUID()}`,
      platform_user_id:
        typeof raw.platform_user_id === "string" && raw.platform_user_id
          ? raw.platform_user_id
          : "sim-user",
      resolved_role: raw.resolved_role ?? "employee",
      event_type: raw.event_type ?? "direct_query",
      text: raw.text ?? "",
      timestamp:
        typeof raw.timestamp === "string" && raw.timestamp
          ? raw.timestamp
          : new Date().toISOString(),
      ...(raw.attachments !== undefined ? { attachments: raw.attachments } : {}),
      ...(raw.raw_metadata !== undefined ? { raw_metadata: raw.raw_metadata } : {}),
      ...(raw.artifact_context !== undefined ? { artifact_context: raw.artifact_context } : {}),
    };
    return ChannelEvent.parse(normalized);
  }

  async dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery> {
    const entry: RecordedOutbound = {
      delivery_id: `sim_out_${randomUUID()}`,
      timestamp: new Date(),
      action,
    };
    this.outboundLog.push(entry);
    return { delivery_id: entry.delivery_id, timestamp: entry.timestamp };
  }
}
