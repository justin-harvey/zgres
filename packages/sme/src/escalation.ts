/**
 * Layer 4: Human-in-the-Loop Escalation State Machine & Outbound Dispatch
 * (doc 06 §2, §5 Flow C, §6; ADR-0003 D1, D3).
 */
import { type Embedder, toVectorLiteral } from "@zgres/llm";
import type { Db, TxContext, TxRunner } from "@zgres/store";
import type {
  ChannelEvent,
  ChannelOutboundAction,
  IChannelAdapter,
  OutboundCitation,
  SmePlatform,
} from "./contracts.ts";

export const HOLDING_REPLY_TEXT =
  "Checking with the leadership team—I'll update you right here once confirmed.";

export const ESCALATION_STATUSES = [
  "pending",
  "approved",
  "edited_and_approved",
  "rejected",
] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

export type EscalationAction = "approve" | "edit" | "reject";

export type AdapterRegistry = Partial<Record<SmePlatform, IChannelAdapter>>;

export interface EscalationRecord {
  id: string;
  source_event: ChannelEvent;
  employee_question: string;
  detected_gap: string;
  candidate_note_ids: string[];
  status: EscalationStatus;
  routed_platform: SmePlatform;
  founder_response: string | null;
  locked_note_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

export class EscalationNotFoundError extends Error {
  override name = "EscalationNotFoundError";
}

export class EscalationConflictError extends Error {
  override name = "EscalationConflictError";
}

export class EscalationForbiddenError extends Error {
  override name = "EscalationForbiddenError";
}

export class EscalationValidationError extends Error {
  override name = "EscalationValidationError";
}

async function dispatchIfRegistered(
  adapters: AdapterRegistry | undefined,
  action: ChannelOutboundAction,
): Promise<boolean> {
  const adapter = adapters?.[action.target_platform];
  if (!adapter) return false;
  await adapter.dispatchOutbound(action);
  return true;
}

function deriveRuleTitle(content: string): string {
  const firstLine = content.trim().split(/\r?\n/, 1)[0]?.trim() ?? "Founder Policy";
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

export interface CreateEscalationInput {
  event: ChannelEvent;
  detectedGap: string;
  candidateNoteIds: readonly string[];
}

export interface CreateEscalationResult {
  escalation: EscalationRecord;
  holdingReply: ChannelOutboundAction;
  approvalCard: ChannelOutboundAction;
  dispatchedPlatforms: SmePlatform[];
}

/**
 * Initiates Flow C:
 * 1. Resolves tenant's `founder_preferred_channel` and target founder identity.
 * 2. Inserts a `pending` row in `escalations`.
 * 3. Builds + dispatches employee holding reply and founder approval card.
 */
export async function createEscalation(
  deps: { tx: TxRunner; adapters?: AdapterRegistry },
  ctx: TxContext,
  input: CreateEscalationInput,
): Promise<CreateEscalationResult> {
  const { escalation, founderPlatformUserId } = await deps.tx(ctx, async (db) => {
    const { rows: tenantRows } = await db.query<{ founder_preferred_channel: SmePlatform }>(
      "SELECT founder_preferred_channel FROM tenants WHERE id = zg_current_tenant()",
    );
    const routedPlatform: SmePlatform =
      tenantRows[0]?.founder_preferred_channel ?? input.event.platform;

    const { rows: founderRows } = await db.query<{ platform_user_id: string }>(
      `SELECT platform_user_id
         FROM identities
        WHERE tenant_id = zg_current_tenant()
          AND platform = $1
          AND role IN ('founder', 'admin')
        ORDER BY CASE role WHEN 'founder' THEN 0 ELSE 1 END, created_at ASC
        LIMIT 1`,
      [routedPlatform],
    );

    const { rows: inserted } = await db.query<{
      id: string;
      source_event: ChannelEvent;
      employee_question: string;
      detected_gap: string;
      candidate_note_ids: string[];
      status: EscalationStatus;
      routed_platform: SmePlatform;
      founder_response: string | null;
      locked_note_id: string | null;
      created_at: Date;
      resolved_at: Date | null;
    }>(
      `INSERT INTO escalations (
         source_event, employee_question, detected_gap, candidate_note_ids, routed_platform
       ) VALUES ($1::jsonb, $2, $3, $4::uuid[], $5)
       RETURNING id, source_event, employee_question, detected_gap, candidate_note_ids,
                 status, routed_platform, founder_response, locked_note_id, created_at, resolved_at`,
      [
        JSON.stringify(input.event),
        input.event.text,
        input.detectedGap,
        input.candidateNoteIds,
        routedPlatform,
      ],
    );

    const row = inserted[0];
    if (!row) throw new Error("Failed to insert escalation row");

    return {
      escalation: {
        id: row.id,
        source_event: row.source_event,
        employee_question: row.employee_question,
        detected_gap: row.detected_gap,
        candidate_note_ids: row.candidate_note_ids,
        status: row.status,
        routed_platform: row.routed_platform,
        founder_response: row.founder_response,
        locked_note_id: row.locked_note_id,
        created_at: row.created_at.toISOString(),
        resolved_at: row.resolved_at ? row.resolved_at.toISOString() : null,
      } satisfies EscalationRecord,
      founderPlatformUserId: founderRows[0]?.platform_user_id ?? null,
    };
  });

  const holdingReply: ChannelOutboundAction = {
    action_type: "thread_reply",
    target_platform: input.event.platform,
    channel_id: input.event.channel_id,
    thread_id: input.event.thread_id ?? null,
    recipient_user_id: input.event.platform_user_id,
    body_markdown: HOLDING_REPLY_TEXT,
    interactive_payload: null,
  };

  const approvalCard: ChannelOutboundAction = {
    action_type: "approval_card",
    target_platform: escalation.routed_platform,
    channel_id: founderPlatformUserId ? `dm:${founderPlatformUserId}` : input.event.channel_id,
    thread_id: null,
    recipient_user_id: founderPlatformUserId,
    body_markdown: [
      `**Policy Escalation Required** (\`${escalation.id}\`)`,
      "",
      `**Employee Question** (via \`${input.event.platform}\`):`,
      `> ${input.event.text}`,
      "",
      `**Detected Gap:** ${input.detectedGap}`,
    ].join("\n"),
    interactive_payload: {
      approval_id: escalation.id,
      callbacks: {
        approve_action: `sme:approve:${escalation.id}`,
        edit_action: `sme:edit:${escalation.id}`,
        reject_action: `sme:reject:${escalation.id}`,
      },
    },
  };

  const dispatched = new Set<SmePlatform>();
  if (await dispatchIfRegistered(deps.adapters, holdingReply)) {
    dispatched.add(holdingReply.target_platform);
  }
  if (await dispatchIfRegistered(deps.adapters, approvalCard)) {
    dispatched.add(approvalCard.target_platform);
  }

  return {
    escalation,
    holdingReply,
    approvalCard,
    dispatchedPlatforms: [...dispatched],
  };
}

export interface ListEscalationsQuery {
  status?: EscalationStatus;
  limit?: number;
}

/** Lists escalations for the current tenant (GET /api/v1/escalations). */
export async function listEscalations(
  db: Db,
  opts: ListEscalationsQuery = {},
): Promise<EscalationRecord[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 25, 200));
  const { rows } = await db.query<{
    id: string;
    source_event: ChannelEvent;
    employee_question: string;
    detected_gap: string;
    candidate_note_ids: string[];
    status: EscalationStatus;
    routed_platform: SmePlatform;
    founder_response: string | null;
    locked_note_id: string | null;
    created_at: Date;
    resolved_at: Date | null;
  }>(
    `SELECT id, source_event, employee_question, detected_gap, candidate_note_ids,
            status, routed_platform, founder_response, locked_note_id, created_at, resolved_at
       FROM escalations
      WHERE tenant_id = zg_current_tenant()
        AND ($1::text IS NULL OR status = $1)
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [opts.status ?? null, limit],
  );

  return rows.map((row) => ({
    id: row.id,
    source_event: row.source_event,
    employee_question: row.employee_question,
    detected_gap: row.detected_gap,
    candidate_note_ids: row.candidate_note_ids,
    status: row.status,
    routed_platform: row.routed_platform,
    founder_response: row.founder_response,
    locked_note_id: row.locked_note_id,
    created_at: row.created_at.toISOString(),
    resolved_at: row.resolved_at ? row.resolved_at.toISOString() : null,
  }));
}

export interface ResolveEscalationInput {
  escalationId: string;
  action: EscalationAction;
  content?: string | null;
  title?: string | null;
  /** Explicit identity UUID from `identities` (founder or admin). */
  resolverIdentityId?: string | null;
  /** Fallback internal user ID to look up in `identities` when UUID is omitted. */
  resolverInternalUserId?: string | null;
}

export interface ResolveEscalationResult {
  status: "resolved";
  escalation_id: string;
  resolution_status: EscalationStatus;
  locked_node_id: string | null;
  resolved_at: string;
  dispatched_platforms: SmePlatform[];
  closure_action: ChannelOutboundAction;
}

/**
 * Executes Flow C atomic resolution via `zg_sme_resolve_escalation` and
 * dispatches the loop-closure reply back to the original employee thread.
 */
export async function resolveEscalation(
  deps: { tx: TxRunner; embedder: Embedder; adapters?: AdapterRegistry },
  ctx: TxContext,
  input: ResolveEscalationInput,
): Promise<ResolveEscalationResult> {
  const trimmedContent = input.content?.trim() ?? null;
  if ((input.action === "approve" || input.action === "edit") && !trimmedContent) {
    throw new EscalationValidationError("Approved or edited rulings require non-empty content");
  }

  let embeddingLiteral: string | null = null;
  if (input.action === "approve" || input.action === "edit") {
    const [vec] = await deps.embedder.embed([trimmedContent as string]);
    if (!vec) throw new Error("Embedder returned no vector for escalation ruling");
    embeddingLiteral = toVectorLiteral(vec);
  }

  const ruleTitle =
    input.title?.trim() || (trimmedContent ? deriveRuleTitle(trimmedContent) : null);

  let resolved: {
    escalation_id: string;
    status: EscalationStatus;
    locked_note_id: string | null;
    resolved_at: Date;
    source_event: ChannelEvent;
  };

  try {
    resolved = await deps.tx(ctx, async (db) => {
      let identityId = input.resolverIdentityId ?? null;
      if (!identityId && input.resolverInternalUserId) {
        const { rows: idRows } = await db.query<{ id: string }>(
          `SELECT id
             FROM identities
            WHERE tenant_id = zg_current_tenant()
              AND internal_user_id = $1
              AND role IN ('founder', 'admin')
            ORDER BY CASE role WHEN 'founder' THEN 0 ELSE 1 END, created_at ASC
            LIMIT 1`,
          [input.resolverInternalUserId],
        );
        identityId = idRows[0]?.id ?? null;
      }

      if (!identityId) {
        throw new EscalationForbiddenError(
          "No verified founder or admin identity found for this tenant",
        );
      }

      const { rows } = await db.query<{
        escalation_id: string;
        status: EscalationStatus;
        locked_note_id: string | null;
        resolved_at: Date;
      }>("SELECT * FROM zg_sme_resolve_escalation($1::uuid, $2, $3::uuid, $4, $5, $6::vector)", [
        input.escalationId,
        input.action,
        identityId,
        trimmedContent,
        ruleTitle,
        embeddingLiteral,
      ]);
      const res = rows[0];
      if (!res) throw new EscalationNotFoundError(`Escalation ${input.escalationId} not found`);

      const { rows: escRows } = await db.query<{ source_event: ChannelEvent }>(
        "SELECT source_event FROM escalations WHERE id = $1",
        [input.escalationId],
      );
      const sourceEvent = escRows[0]?.source_event;
      if (!sourceEvent) {
        throw new EscalationNotFoundError(`Escalation ${input.escalationId} not found`);
      }

      return { ...res, source_event: sourceEvent };
    });
  } catch (err) {
    if (
      err instanceof EscalationNotFoundError ||
      err instanceof EscalationConflictError ||
      err instanceof EscalationForbiddenError ||
      err instanceof EscalationValidationError
    ) {
      throw err;
    }
    const pgErr = err as { code?: string; message?: string };
    if (pgErr.code === "P0002") {
      throw new EscalationNotFoundError(pgErr.message ?? "Escalation not found");
    }
    if (pgErr.code === "23505") {
      throw new EscalationConflictError(pgErr.message ?? "Escalation already resolved");
    }
    if (pgErr.code === "ZG000") {
      throw new EscalationForbiddenError(pgErr.message ?? "Resolver lacks founder/admin role");
    }
    if (pgErr.code === "22023") {
      throw new EscalationValidationError(pgErr.message ?? "Invalid resolution input");
    }
    throw err;
  }

  const citations: OutboundCitation[] | undefined =
    resolved.locked_note_id && ruleTitle
      ? [{ node_id: resolved.locked_note_id, title: ruleTitle, ring_tier: "core" }]
      : undefined;

  const bodyMarkdown =
    resolved.status === "rejected"
      ? `Leadership reviewed your question and declined to establish a new policy.${trimmedContent ? `\n\nNote: ${trimmedContent}` : ""}`
      : [
          "**Leadership Confirmed Policy:**",
          "",
          trimmedContent ?? "",
          "",
          ...(citations
            ? [
                "**Sources:**",
                `- [1] **${citations[0]?.title}** (\`core\`, \`${citations[0]?.node_id}\`)`,
              ]
            : []),
        ].join("\n");

  const closureAction: ChannelOutboundAction = {
    action_type: "thread_reply",
    target_platform: resolved.source_event.platform,
    channel_id: resolved.source_event.channel_id,
    thread_id: resolved.source_event.thread_id ?? null,
    recipient_user_id: resolved.source_event.platform_user_id,
    body_markdown: bodyMarkdown,
    citations,
    interactive_payload: null,
  };

  const dispatchedPlatforms: SmePlatform[] = [];
  if (await dispatchIfRegistered(deps.adapters, closureAction)) {
    dispatchedPlatforms.push(closureAction.target_platform);
  }

  return {
    status: "resolved",
    escalation_id: resolved.escalation_id,
    resolution_status: resolved.status,
    locked_node_id: resolved.locked_note_id,
    resolved_at: resolved.resolved_at.toISOString(),
    dispatched_platforms: dispatchedPlatforms,
    closure_action: closureAction,
  };
}
