/**
 * CC-4 Onboarding Interview store (ADR-0005 D4, D5, CC-4).
 *
 * Scans tenant knowledge gaps via `zg_interview_scan_gaps()`, manages
 * `interview_sessions` & `interview_messages`, and writes agent-proposed notes
 * into the shared `proposed_notes` review queue (never directly to
 * `atomic_notes`).
 */
import { computeContentHash } from "@zgres/core";
import {
  type Embedder,
  type InterviewAgent,
  type InterviewGapReport,
  type InterviewGapTarget,
  type InterviewTurnMessage,
  sanitizeProposedTag,
  toVectorLiteral,
} from "@zgres/llm";
import {
  type GroundTruthLiveStatus,
  getGroundTruthLiveStatus,
  listProposedNotes,
  type ProposalDedupeStatus,
  type ProposedNoteRecord,
} from "./import-review.ts";
import { EMBED_INPUT_MAX_CHARS } from "./ingest.ts";
import type { Db, TxContext, TxRunner } from "./tx.ts";

export const INTERVIEW_SESSION_STATUSES = ["active", "completed", "archived"] as const;
export type InterviewSessionStatus = (typeof INTERVIEW_SESSION_STATUSES)[number];

export interface InterviewSessionRecord {
  id: string;
  tenant_id: string;
  title: string;
  focus_topic: string | null;
  status: InterviewSessionStatus;
  agent_model: string;
  gaps_snapshot: InterviewGapReport | Record<string, unknown>;
  turn_count: number;
  proposal_count: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface InterviewMessageRecord {
  id: string;
  tenant_id: string;
  session_id: string;
  turn_index: number;
  role: "agent" | "user";
  content: string;
  gap_ref: InterviewGapTarget | null;
  proposed_note_ids: string[];
  created_by: string;
  created_at: string;
}

export interface InterviewStoreDeps {
  tx: TxRunner;
  embedder: Embedder;
  interviewer: InterviewAgent;
}

export interface StartInterviewInput {
  title?: string;
  focusTopic?: string;
}

export interface StartInterviewResult {
  session: InterviewSessionRecord;
  messages: InterviewMessageRecord[];
  gaps: InterviewGapReport;
  floor: GroundTruthLiveStatus;
}

export interface ReplyInterviewInput {
  sessionId: string;
  answer: string;
  nearDuplicateThreshold?: number;
}

export interface ReplyInterviewResult {
  session: InterviewSessionRecord;
  user_message: InterviewMessageRecord;
  agent_message: InterviewMessageRecord | null;
  proposals: ProposedNoteRecord[];
  gaps: InterviewGapReport;
  floor: GroundTruthLiveStatus;
}

const DEFAULT_NEAR_DUP_THRESHOLD = 0.86;

function mapMessageRow(row: Record<string, unknown>): InterviewMessageRecord {
  return {
    ...(row as unknown as InterviewMessageRecord),
    gap_ref:
      row.gap_ref && typeof row.gap_ref === "object" ? (row.gap_ref as InterviewGapTarget) : null,
    proposed_note_ids: Array.isArray(row.proposed_note_ids)
      ? (row.proposed_note_ids as string[])
      : [],
  };
}

export async function scanInterviewGaps(db: Db): Promise<InterviewGapReport> {
  const { rows } = await db.query<{ report: InterviewGapReport }>(
    `SELECT zg_interview_scan_gaps() AS report`,
  );
  const report = rows[0]?.report;
  if (!report) {
    const floor = await getGroundTruthLiveStatus(db);
    return {
      floor,
      thin_clusters: [],
      unverified_areas: [],
      open_contradictions: [],
      pending_escalations: [],
      summary_stats: {
        active_notes: floor.active_notes,
        verified_notes: floor.verified_notes,
        locked_rules: 0,
        open_contradictions: 0,
        thin_cluster_count: 0,
        unverified_area_count: 0,
        pending_escalations: 0,
      },
    };
  }
  return report;
}

export async function listInterviewSessions(db: Db, limit = 50): Promise<InterviewSessionRecord[]> {
  const { rows } = await db.query<InterviewSessionRecord>(
    `SELECT * FROM interview_sessions
      WHERE tenant_id = zg_current_tenant()
      ORDER BY updated_at DESC, created_at DESC
      LIMIT $1`,
    [Math.max(1, Math.min(200, limit))],
  );
  return rows;
}

export async function getInterviewSessionDetail(
  db: Db,
  sessionId: string,
): Promise<{
  session: InterviewSessionRecord;
  messages: InterviewMessageRecord[];
  proposals: ProposedNoteRecord[];
} | null> {
  const { rows: sessionRows } = await db.query<InterviewSessionRecord>(
    `SELECT * FROM interview_sessions
      WHERE id = $1::uuid
        AND tenant_id = zg_current_tenant()`,
    [sessionId],
  );
  const session = sessionRows[0];
  if (!session) return null;

  const { rows: msgRows } = await db.query<Record<string, unknown>>(
    `SELECT * FROM interview_messages
      WHERE session_id = $1::uuid
        AND tenant_id = zg_current_tenant()
      ORDER BY turn_index ASC`,
    [sessionId],
  );
  const proposals = await listProposedNotes(db, {
    status: "all",
    interviewSessionId: sessionId,
    limit: 200,
  });

  return {
    session,
    messages: msgRows.map(mapMessageRow),
    proposals,
  };
}

export async function startInterviewSession(
  deps: InterviewStoreDeps,
  ctx: TxContext,
  input: StartInterviewInput = {},
): Promise<StartInterviewResult> {
  // 1. Read workspace profile + current gap scan inside tenant RLS transaction
  const context = await deps.tx(ctx, async (db) => {
    const gaps = await scanInterviewGaps(db);
    const { rows: tRows } = await db.query<{
      name: string | null;
      domain: string | null;
      description: string | null;
    }>(
      `SELECT name, domain, description
         FROM tenants
        WHERE id = zg_current_tenant()
        LIMIT 1`,
    );
    return {
      gaps,
      tenant: tRows[0] ?? { name: null, domain: null, description: null },
    };
  });

  // 2. Call interview agent outside DB transaction (network call when using Claude)
  const opening = await deps.interviewer.opening({
    workspaceName: context.tenant.name,
    domain: context.tenant.domain,
    description: context.tenant.description,
    focusTopic: input.focusTopic,
    gaps: context.gaps,
  });

  const title =
    input.title?.trim() ||
    (input.focusTopic?.trim()
      ? `Interview: ${input.focusTopic.trim().slice(0, 80)}`
      : opening.targetGap?.label
        ? `Interview: ${opening.targetGap.label.slice(0, 80)}`
        : "Onboarding interview");

  // 3. Persist session + opening agent message
  return deps.tx(ctx, async (db) => {
    const { rows: sessionRows } = await db.query<InterviewSessionRecord>(
      `INSERT INTO interview_sessions (
         title, focus_topic, status, agent_model, gaps_snapshot, turn_count, proposal_count
       ) VALUES ($1, $2, 'active', $3, $4::jsonb, 1, 0)
       RETURNING *`,
      [title, input.focusTopic?.trim() || null, opening.model, JSON.stringify(context.gaps)],
    );
    const session = sessionRows[0]!;

    const { rows: msgRows } = await db.query<Record<string, unknown>>(
      `INSERT INTO interview_messages (
         session_id, turn_index, role, content, gap_ref
       ) VALUES ($1::uuid, 0, 'agent', $2, $3::jsonb)
       RETURNING *`,
      [session.id, opening.question, opening.targetGap ? JSON.stringify(opening.targetGap) : null],
    );

    return {
      session,
      messages: [mapMessageRow(msgRows[0]!)],
      gaps: context.gaps,
      floor: context.gaps.floor,
    };
  });
}

export async function replyToInterviewSession(
  deps: InterviewStoreDeps,
  ctx: TxContext,
  input: ReplyInterviewInput,
): Promise<ReplyInterviewResult> {
  const answer = input.answer.replaceAll("\u0000", "").trim();
  if (!answer) {
    throw Object.assign(new Error("ERR-INVALID-ANSWER: answer must not be blank"), {
      code: "22023",
    });
  }

  // 1. Load session, history, gaps, and existing active titles
  const loaded = await deps.tx(ctx, async (db) => {
    const detail = await getInterviewSessionDetail(db, input.sessionId);
    if (!detail) return null;
    const gaps = await scanInterviewGaps(db);
    const { rows: tRows } = await db.query<{
      name: string | null;
      domain: string | null;
      description: string | null;
    }>(
      `SELECT name, domain, description
         FROM tenants
        WHERE id = zg_current_tenant()
        LIMIT 1`,
    );
    const { rows: titleRows } = await db.query<{ title: string | null; summary: string | null }>(
      `SELECT title, summary
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
        ORDER BY created_at DESC
        LIMIT 40`,
    );
    return {
      session: detail.session,
      messages: detail.messages,
      gaps,
      tenant: tRows[0] ?? { name: null, domain: null, description: null },
      existingTitles: titleRows
        .map((r) => (r.title || r.summary || "").trim())
        .filter((s) => s.length > 0),
    };
  });

  if (!loaded) {
    throw Object.assign(
      new Error(`ERR-NOT-FOUND: interview session ${input.sessionId} not found`),
      {
        code: "P0002",
      },
    );
  }
  if (loaded.session.status !== "active") {
    throw Object.assign(
      new Error(`ERR-CONFLICT: interview session ${input.sessionId} is ${loaded.session.status}`),
      { code: "23505" },
    );
  }

  const history: InterviewTurnMessage[] = loaded.messages.map((m) => ({
    role: m.role,
    content: m.content,
    gap_ref: m.gap_ref,
  }));

  // 2. Call interview agent outside DB transaction
  const agentReply = await deps.interviewer.respond({
    workspaceName: loaded.tenant.name,
    domain: loaded.tenant.domain,
    description: loaded.tenant.description,
    focusTopic: loaded.session.focus_topic,
    gaps: loaded.gaps,
    history,
    userAnswer: answer,
    existingTitles: loaded.existingTitles,
  });

  // 3. Embed proposals (outside DB transaction) for semantic near-duplicate hints
  const proposalEmbeddings: number[][] =
    agentReply.proposals.length > 0
      ? await deps.embedder.embed(
          agentReply.proposals.map((p) =>
            `${p.title}\n${p.content}`.slice(0, EMBED_INPUT_MAX_CHARS),
          ),
        )
      : [];

  const nearDupThreshold = input.nearDuplicateThreshold ?? DEFAULT_NEAR_DUP_THRESHOLD;
  const lastAgent = [...loaded.messages].reverse().find((m) => m.role === "agent");
  const activeGapLabel = lastAgent?.gap_ref?.label ?? loaded.session.focus_topic ?? "Interview";

  // 4. Persist user turn, proposed_notes, agent follow-up turn, and update session
  return deps.tx(ctx, async (db) => {
    const { rows: maxTurnRows } = await db.query<{ next_turn: number }>(
      `SELECT coalesce(max(turn_index) + 1, 0)::int AS next_turn
         FROM interview_messages
        WHERE session_id = $1::uuid
          AND tenant_id = zg_current_tenant()`,
      [loaded.session.id],
    );
    const userTurnIndex = maxTurnRows[0]?.next_turn ?? loaded.messages.length;

    const insertedProposals: ProposedNoteRecord[] = [];
    for (let i = 0; i < agentReply.proposals.length; i++) {
      const p = agentReply.proposals[i]!;
      const emb = proposalEmbeddings[i];
      const contentHash = computeContentHash(p.content);
      const externalRefId = `interview:${loaded.session.id}:t${userTurnIndex}:n${i + 1}`;

      let dedupeStatus: ProposalDedupeStatus = "new";
      let matchedNoteId: string | null = null;
      let matchedSimilarity: number | null = null;

      if (emb) {
        const vec = toVectorLiteral(emb);
        const { rows: nearRows } = await db.query<{ id: string; sim: number }>(
          `SELECT id, (1 - (embedding <=> $1::vector))::float8 AS sim
             FROM atomic_notes
            WHERE tenant_id = zg_current_tenant()
              AND status = 'active'
              AND embedding IS NOT NULL
            ORDER BY embedding <=> $1::vector
            LIMIT 1`,
          [vec],
        );
        const top = nearRows[0];
        if (top && top.sim >= nearDupThreshold) {
          dedupeStatus = "near_duplicate";
          matchedNoteId = top.id;
          matchedSimilarity = Math.round(top.sim * 10_000) / 10_000;
        }
      }

      const tags = p.tags.map((t) => sanitizeProposedTag(t)).filter((t): t is string => t !== null);

      const { rows: propRows } = await db.query<Record<string, unknown>>(
        `INSERT INTO proposed_notes (
           interview_session_id, source_kind, source_name, source_section,
           source_excerpt, external_ref_id, content_hash,
           title, summary, content, proposed_tags, suggested_edges,
           dedupe_status, matched_note_id, matched_similarity,
           suggest_lock_as_rule
         ) VALUES (
           $1::uuid, 'interview', $2, $3,
           $4, $5, $6,
           $7, $8, $9, $10::text[], $11::jsonb,
           $12, $13::uuid, $14,
           $15
         )
         RETURNING *`,
        [
          loaded.session.id,
          loaded.session.title,
          activeGapLabel,
          answer.slice(0, 600),
          externalRefId,
          contentHash,
          p.title,
          p.summary,
          p.content,
          tags,
          JSON.stringify(p.suggested_edges),
          dedupeStatus,
          matchedNoteId,
          matchedSimilarity,
          Boolean(p.suggest_lock_as_rule),
        ],
      );
      if (propRows[0]) {
        const r = propRows[0];
        insertedProposals.push({
          ...(r as unknown as ProposedNoteRecord),
          matched_similarity:
            r.matched_similarity === null || r.matched_similarity === undefined
              ? null
              : Number(r.matched_similarity),
          suggested_edges: Array.isArray(r.suggested_edges) ? r.suggested_edges : [],
          proposed_tags: Array.isArray(r.proposed_tags) ? (r.proposed_tags as string[]) : [],
          interview_session_id:
            typeof r.interview_session_id === "string" ? r.interview_session_id : null,
          suggest_lock_as_rule: Boolean(r.suggest_lock_as_rule),
        });
      }
    }

    const proposalIds = insertedProposals.map((p) => p.id);

    const { rows: userMsgRows } = await db.query<Record<string, unknown>>(
      `INSERT INTO interview_messages (
         session_id, turn_index, role, content, proposed_note_ids
       ) VALUES ($1::uuid, $2, 'user', $3, $4::uuid[])
       RETURNING *`,
      [loaded.session.id, userTurnIndex, answer, proposalIds],
    );
    const userMessage = mapMessageRow(userMsgRows[0]!);

    const agentText = [agentReply.reply, agentReply.nextQuestion].filter(Boolean).join("\n\n");
    const { rows: agentMsgRows } = await db.query<Record<string, unknown>>(
      `INSERT INTO interview_messages (
         session_id, turn_index, role, content, gap_ref
       ) VALUES ($1::uuid, $2, 'agent', $3, $4::jsonb)
       RETURNING *`,
      [
        loaded.session.id,
        userTurnIndex + 1,
        agentText,
        agentReply.targetGap ? JSON.stringify(agentReply.targetGap) : null,
      ],
    );
    const agentMessage = mapMessageRow(agentMsgRows[0]!);

    const freshGaps = await scanInterviewGaps(db);
    const nextStatus: InterviewSessionStatus = agentReply.done ? "completed" : "active";

    const { rows: updatedSessionRows } = await db.query<InterviewSessionRecord>(
      `UPDATE interview_sessions
          SET status = $2,
              agent_model = $3,
              gaps_snapshot = $4::jsonb,
              turn_count = turn_count + 2,
              proposal_count = proposal_count + $5,
              updated_at = clock_timestamp(),
              completed_at = CASE WHEN $2 = 'completed' THEN clock_timestamp() ELSE completed_at END
        WHERE id = $1::uuid
        RETURNING *`,
      [
        loaded.session.id,
        nextStatus,
        agentReply.model,
        JSON.stringify(freshGaps),
        insertedProposals.length,
      ],
    );

    return {
      session: updatedSessionRows[0]!,
      user_message: userMessage,
      agent_message: agentMessage,
      proposals: insertedProposals,
      gaps: freshGaps,
      floor: freshGaps.floor,
    };
  });
}

export async function completeInterviewSession(
  db: Db,
  sessionId: string,
): Promise<InterviewSessionRecord | null> {
  const { rows } = await db.query<InterviewSessionRecord>(
    `UPDATE interview_sessions
        SET status = 'completed',
            completed_at = coalesce(completed_at, clock_timestamp()),
            updated_at = clock_timestamp()
      WHERE id = $1::uuid
        AND tenant_id = zg_current_tenant()
      RETURNING *`,
    [sessionId],
  );
  return rows[0] ?? null;
}
