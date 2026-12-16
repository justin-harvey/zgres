/**
 * Canonical Multi-Channel SME contracts (doc 06 §3, §9.2; ADR-0003 D1, D4, D7).
 */
import type { MemoryRing } from "@zgres/core";
import { z } from "zod";

export const SME_PLATFORMS = ["discord", "slack", "sms", "email", "simulator", "clickup"] as const;
export type SmePlatform = (typeof SME_PLATFORMS)[number];

export const SME_ROLES = ["founder", "admin", "employee", "external"] as const;
export type SmeRole = (typeof SME_ROLES)[number];

export const SME_EVENT_TYPES = ["direct_query", "passive_message", "approval_action"] as const;
export type SmeEventType = (typeof SME_EVENT_TYPES)[number];

export const SME_RING_TIERS = ["perimeter", "active", "core"] as const;
export type SmeRingTier = (typeof SME_RING_TIERS)[number];

export const SME_ACTION_TYPES = ["thread_reply", "approval_card", "dm_notification"] as const;
export type SmeActionType = (typeof SME_ACTION_TYPES)[number];

/** Translate zgres storage ring -> SME API ring tier (ADR-0003 D1). */
export function ringToSmeTier(ring: MemoryRing): SmeRingTier {
  if (ring === "core") return "core";
  if (ring === "connective") return "active";
  return "perimeter";
}

/** Translate SME API ring tier -> zgres storage ring (ADR-0003 D1). */
export function smeTierToRing(tier: SmeRingTier): MemoryRing {
  if (tier === "core") return "core";
  if (tier === "active") return "connective";
  return "exterior";
}

export const EventAttachment = z.strictObject({
  type: z.string().min(1).max(128),
  url: z.string().min(1).max(2048),
  filename: z.string().min(1).max(512).optional(),
});
export type EventAttachment = z.infer<typeof EventAttachment>;

export const ArtifactContext = z.strictObject({
  artifact_type: z.enum(["ticket", "doc"]),
  external_id: z.string().min(1).max(255),
  list_or_folder: z.string().min(1).max(255),
  status_from: z.string().max(128).nullable().optional(),
  status_to: z.string().max(128).nullable().optional(),
  priority: z.string().max(64).nullable().optional(),
  severity: z.string().max(64).nullable().optional(),
  custom_fields: z.record(z.string(), z.unknown()).optional(),
  content_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, "content_hash must be a 64-char hex SHA-256")
    .nullable()
    .optional(),
});
export type ArtifactContext = z.infer<typeof ArtifactContext>;

/**
 * Normalizes declared workflow priority/severity (e.g. ClickUp) into 1..4
 * (ADR-0003 D7). Returns null when no recognizable signal is present.
 */
export function normalizeExplicitPriority(
  artifact: ArtifactContext | null | undefined,
): 1 | 2 | 3 | 4 | null {
  if (!artifact) return null;
  const raw = (artifact.severity ?? artifact.priority ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (["urgent", "critical", "sev0", "sev1", "p0", "p1", "1", "blocker"].includes(raw)) return 4;
  if (["high", "sev2", "p2", "2", "major"].includes(raw)) return 3;
  if (["normal", "medium", "sev3", "p3", "3", "standard"].includes(raw)) return 2;
  if (["low", "sev4", "p4", "4", "minor", "trivial"].includes(raw)) return 1;
  return null;
}

export const ChannelEvent = z.strictObject({
  event_id: z.string().min(1).max(255),
  tenant_id: z.string().uuid(),
  platform: z.enum(SME_PLATFORMS),
  channel_id: z.string().min(1).max(255),
  thread_id: z.string().max(255).nullable().optional(),
  platform_user_id: z.string().min(1).max(255),
  resolved_role: z.enum(SME_ROLES),
  event_type: z.enum(SME_EVENT_TYPES),
  text: z
    .string()
    .max(100_000)
    .refine((s) => !s.includes("\u0000"), "text must not contain NUL characters"),
  attachments: z.array(EventAttachment).max(32).optional(),
  timestamp: z.string().datetime({ offset: true }),
  raw_metadata: z.record(z.string(), z.unknown()).optional(),
  artifact_context: ArtifactContext.nullable().optional(),
});
export type ChannelEvent = z.infer<typeof ChannelEvent>;

export const OutboundCitation = z.strictObject({
  node_id: z.string().uuid(),
  title: z.string().min(1).max(255),
  ring_tier: z.enum(SME_RING_TIERS),
});
export type OutboundCitation = z.infer<typeof OutboundCitation>;

export const InteractivePayload = z.strictObject({
  approval_id: z.string().uuid(),
  callbacks: z.strictObject({
    approve_action: z.string().min(1).max(255),
    edit_action: z.string().min(1).max(255),
    reject_action: z.string().min(1).max(255),
  }),
});
export type InteractivePayload = z.infer<typeof InteractivePayload>;

export const ChannelOutboundAction = z.strictObject({
  action_type: z.enum(SME_ACTION_TYPES),
  target_platform: z.enum(SME_PLATFORMS),
  channel_id: z.string().min(1).max(255),
  thread_id: z.string().max(255).nullable().optional(),
  recipient_user_id: z.string().max(255).nullable().optional(),
  body_markdown: z.string().min(1).max(100_000),
  citations: z.array(OutboundCitation).optional(),
  interactive_payload: InteractivePayload.nullable().optional(),
});
export type ChannelOutboundAction = z.infer<typeof ChannelOutboundAction>;

/** Transport-agnostic HTTP request envelope for Layer 1 adapters. */
export interface AdapterHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: unknown;
  url?: string;
}

export interface OutboundDelivery {
  delivery_id: string;
  timestamp: Date;
}

/** Layer 1 spoke interface (doc 06 §3). */
export interface IChannelAdapter {
  readonly platform: SmePlatform;
  /** Cryptographically verify inbound signatures and replay timestamps. */
  verifySignature(req: AdapterHttpRequest): Promise<boolean>;
  /** Transform inbound payloads into canonical ChannelEvent format. */
  normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent>;
  /** Render and dispatch an outbound action to the target platform. */
  dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery>;
}
