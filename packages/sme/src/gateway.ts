/**
 * Layer 2 Ingestion & Normalization Gateway (doc 06 §2, §5 Flows A/B/C, §7;
 * ADR-0003 D2, D3, D5).
 */
import type { ChatModel, Embedder } from "@zgres/llm";
import type { TxContext, TxRunner } from "@zgres/store";
import { recordQueryOutcome } from "./compaction.ts";
import type { ChannelEvent, ChannelOutboundAction } from "./contracts.ts";
import {
  type AdapterRegistry,
  createEscalation,
  type EscalationAction,
  resolveEscalation,
} from "./escalation.ts";
import { evaluatePassiveMessage } from "./noise-gate.ts";
import { routeDirectQuery } from "./router.ts";
import {
  enqueuePassiveEvent,
  type IdempotencyStore,
  PostgresIdempotencyStore,
  persistPassiveEvent,
  recordWorkflowFrictionEvent,
  resolveIdentity,
} from "./store.ts";

export const DEFAULT_SYNC_BUDGET_MS = 1500;

export interface GatewayDeps {
  tx: TxRunner;
  embedder: Embedder;
  chat?: ChatModel;
  idempotency?: IdempotencyStore;
  adapters?: AdapterRegistry;
  confidenceThreshold?: number;
  /**
   * Sync SLA budget for direct_query before dropping to async thread reply
   * (doc 06 §7, ADR-0003 D5). Defaults to 1500 ms.
   */
  syncBudgetMs?: number;
  /**
   * When true, Flow A passive messages are persisted inline instead of only
   * queued (useful for simulator runs and integration tests).
   */
  processPassiveInline?: boolean;
  /** Optional error hook for background async completions. */
  onAsyncError?: (err: unknown, event: ChannelEvent) => void;
}

export interface IngestEventResult {
  status: "processed" | "escalated" | "enqueued" | "dropped" | "duplicate" | "accepted_async";
  event_id: string;
  reason?: string;
  note_id?: string;
  queue_id?: number;
  friction_event_id?: string;
  escalation_id?: string;
  locked_node_id?: string | null;
  response_action?: ChannelOutboundAction;
  approval_card?: ChannelOutboundAction;
}

async function handleDirectQuery(
  deps: GatewayDeps,
  ctx: TxContext,
  event: ChannelEvent,
): Promise<IngestEventResult> {
  const routed = await routeDirectQuery(
    {
      tx: deps.tx,
      embedder: deps.embedder,
      chat: deps.chat,
      confidenceThreshold: deps.confidenceThreshold,
    },
    ctx,
    event,
  );

  if (routed.outcome === "answered") {
    await deps.tx(ctx, (db) =>
      recordQueryOutcome(db, {
        eventId: event.event_id,
        platform: event.platform,
        outcome: "answered",
        topSimilarity: routed.topScore,
      }),
    );
    const adapter = deps.adapters?.[routed.action.target_platform];
    if (adapter) {
      await adapter.dispatchOutbound(routed.action);
    }
    return {
      status: "processed",
      event_id: event.event_id,
      reason: "high_confidence",
      response_action: routed.action,
    };
  }

  const esc = await createEscalation({ tx: deps.tx, adapters: deps.adapters }, ctx, {
    event,
    detectedGap: routed.detectedGap,
    candidateNoteIds: routed.candidateNoteIds,
  });

  await deps.tx(ctx, (db) =>
    recordQueryOutcome(db, {
      eventId: event.event_id,
      platform: event.platform,
      outcome: "escalated",
      topSimilarity: routed.topScore,
      escalationId: esc.escalation.id,
    }),
  );

  return {
    status: "escalated",
    event_id: event.event_id,
    reason: routed.reason,
    escalation_id: esc.escalation.id,
    response_action: esc.holdingReply,
    approval_card: esc.approvalCard,
  };
}

/**
 * Normalizes and routes a verified ChannelEvent:
 * 1. Idempotency check (24h TTL) -> immediate duplicate return on replay.
 * 2. Identity lookup -> DB identities.role overrides untrusted payload role.
 * 3. Flow dispatch:
 *    - Flow A (`passive_message`): noise gate -> queue or inline persist
 *    - Flow B/C (`direct_query`): online router -> confidence gate -> answer or escalate
 *      (drops to `accepted_async` if latency exceeds `syncBudgetMs`)
 *    - Flow C (`approval_action`): verified founder/admin escalation resolution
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
    const meta = effectiveEvent.raw_metadata ?? {};
    if (meta.ignored_status_transition === true) {
      return {
        status: "dropped",
        event_id: effectiveEvent.event_id,
        reason: "non_actionable_status_transition",
      };
    }

    // Flow D prep (doc 06 §9.1): workflow friction events (e.g. Review -> Rework)
    // are captured regardless of actor role without polluting atomic_notes.
    if (meta.workflow_friction && typeof meta.workflow_friction === "object") {
      const friction = meta.workflow_friction as Record<string, unknown>;
      const frictionType =
        typeof friction.friction_type === "string" && friction.friction_type.trim()
          ? friction.friction_type.trim()
          : "workflow_friction";
      const externalRefId =
        effectiveEvent.artifact_context?.external_id ??
        (typeof friction.task_id === "string" ? friction.task_id : effectiveEvent.channel_id);
      const saved = await deps.tx(ctx, (db) =>
        recordWorkflowFrictionEvent(db, {
          platform: effectiveEvent.platform,
          externalRefId,
          frictionType,
          metadata: {
            ...friction,
            event_id: effectiveEvent.event_id,
            actor_platform_user_id: effectiveEvent.platform_user_id,
            actor_role: effectiveEvent.resolved_role,
          },
        }),
      );
      return {
        status: "processed",
        event_id: effectiveEvent.event_id,
        reason: "workflow_friction_logged",
        friction_event_id: saved.id,
      };
    }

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

  if (effectiveEvent.event_type === "direct_query") {
    const budgetMs = deps.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS;
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
      return handleDirectQuery(deps, ctx, effectiveEvent);
    }

    const work = handleDirectQuery(deps, ctx, effectiveEvent);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<IngestEventResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve({
          status: "accepted_async",
          event_id: effectiveEvent.event_id,
          reason: "sync_budget_exceeded",
        });
      }, budgetMs);
    });

    // Attach error handler in case work fails after we already returned accepted_async.
    work.catch((err) => {
      if (timedOut) {
        deps.onAsyncError?.(err, effectiveEvent);
      }
    });

    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Flow C: approval_action (interactive callback from founder/admin)
  if (
    !preflight.identity ||
    (preflight.identity.role !== "founder" && preflight.identity.role !== "admin")
  ) {
    return {
      status: "dropped",
      event_id: effectiveEvent.event_id,
      reason: "unauthorized_approval_actor",
    };
  }

  const meta = effectiveEvent.raw_metadata ?? {};
  const approvalId = typeof meta.approval_id === "string" ? meta.approval_id : null;
  const action =
    meta.action === "approve" || meta.action === "edit" || meta.action === "reject"
      ? (meta.action as EscalationAction)
      : null;
  const title = typeof meta.title === "string" ? meta.title : null;

  if (!approvalId || !action) {
    return {
      status: "dropped",
      event_id: effectiveEvent.event_id,
      reason: "invalid_approval_metadata",
    };
  }

  const resolved = await resolveEscalation(
    { tx: deps.tx, embedder: deps.embedder, adapters: deps.adapters },
    ctx,
    {
      escalationId: approvalId,
      action,
      content: effectiveEvent.text,
      title,
      resolverIdentityId: preflight.identity.id,
    },
  );

  return {
    status: "processed",
    event_id: effectiveEvent.event_id,
    reason: `escalation_${resolved.resolution_status}`,
    escalation_id: resolved.escalation_id,
    locked_node_id: resolved.locked_node_id,
    response_action: resolved.closure_action,
  };
}
