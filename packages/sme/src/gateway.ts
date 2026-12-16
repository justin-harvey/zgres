/**
 * Layer 2 Ingestion & Normalization Gateway (doc 06 §2, §5 Flow A, §7; ADR-0003 D2, D3).
 */
import type { Embedder } from "@zgres/llm";
import type { TxContext, TxRunner } from "@zgres/store";
import type { ChannelEvent, ChannelOutboundAction } from "./contracts.ts";
import { evaluatePassiveMessage } from "./noise-gate.ts";
import {
  enqueuePassiveEvent,
  type IdempotencyStore,
  PostgresIdempotencyStore,
  persistPassiveEvent,
  resolveIdentity,
} from "./store.ts";

export interface GatewayDeps {
  tx: TxRunner;
  embedder: Embedder;
  idempotency?: IdempotencyStore;
  /**
   * When true, Flow A passive messages are persisted inline instead of only
   * queued (useful for simulator runs and integration tests).
   */
  processPassiveInline?: boolean;
}

export interface IngestEventResult {
  status: "processed" | "enqueued" | "dropped" | "duplicate" | "accepted";
  event_id: string;
  reason?: string;
  note_id?: string;
  queue_id?: number;
  response_action?: ChannelOutboundAction;
}

/**
 * Normalizes and routes a verified ChannelEvent:
 * 1. Idempotency check (24h TTL) -> immediate duplicate return on replay.
 * 2. Identity lookup -> DB identities.role overrides untrusted payload role.
 * 3. Flow dispatch (Flow A passive capture; Flow B/C stubs until SME-2).
 */
export async function ingestChannelEvent(
  deps: GatewayDeps,
  ctx: TxContext,
  event: ChannelEvent,
): Promise<IngestEventResult> {
  const idempotency = deps.idempotency ?? new PostgresIdempotencyStore();

  const preflight = await deps.tx(ctx, async (db) => {
    const claimed = await idempotency.claim(db, event.platform, event.event_id);
    if (!claimed) return { duplicate: true as const };
    const identity = await resolveIdentity(db, event.platform, event.platform_user_id);
    return { duplicate: false as const, identity };
  });

  if (preflight.duplicate) {
    return { status: "duplicate", event_id: event.event_id, reason: "idempotent_replay" };
  }

  // DB identity role always wins over untrusted webhook/payload role.
  const effectiveEvent: ChannelEvent = preflight.identity
    ? { ...event, resolved_role: preflight.identity.role }
    : event;

  if (effectiveEvent.event_type === "passive_message") {
    const gate = evaluatePassiveMessage(effectiveEvent);
    if (!gate.capture) {
      return { status: "dropped", event_id: effectiveEvent.event_id, reason: gate.reason };
    }
    if (deps.processPassiveInline) {
      const persisted = await persistPassiveEvent(deps, ctx, effectiveEvent, gate.extractedTags);
      return {
        status: "processed",
        event_id: effectiveEvent.event_id,
        reason: gate.reason,
        note_id: persisted.note_id,
      };
    }
    const queueId = await deps.tx(ctx, (db) =>
      enqueuePassiveEvent(db, effectiveEvent, gate.extractedTags, gate.explicitPriority),
    );
    return {
      status: "enqueued",
      event_id: effectiveEvent.event_id,
      reason: gate.reason,
      queue_id: queueId,
    };
  }

  // Flow B (direct_query) and Flow C (approval_action) ship in SME-2.
  // Prompt-injection guarantee: untrusted queries never mutate memory here.
  return {
    status: "accepted",
    event_id: effectiveEvent.event_id,
    reason:
      effectiveEvent.event_type === "direct_query"
        ? "online_router_pending_sme2"
        : "approval_handler_pending_sme2",
  };
}
