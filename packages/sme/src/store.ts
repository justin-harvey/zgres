/**
 * Postgres-backed SME store: idempotency, identity resolution, Flow A passive
 * queue & persistence, and Memory Radar graph query (ADR-0003 D1, D2, D3, D7).
 */
import type { MemoryRing } from "@zgres/core";
import type { Embedder } from "@zgres/llm";
import {
  type Db,
  type IngestResult,
  ingestNote,
  type TxContext,
  type TxRunner,
} from "@zgres/store";
import {
  type ChannelEvent,
  normalizeExplicitPriority,
  ringToSmeTier,
  type SmePlatform,
  type SmeRingTier,
  type SmeRole,
  smeTierToRing,
} from "./contracts.ts";

export interface IdempotencyStore {
  /** Returns true if this (platform, eventId) is new and claimed; false on replay. */
  claim(db: Db, platform: SmePlatform, eventId: string, ttlSeconds?: number): Promise<boolean>;
  /** Removes expired idempotency rows; returns count deleted. */
  pruneExpired(db: Db): Promise<number>;
}

/** Postgres UNLOGGED-table idempotency gate (ADR-0003 D2). */
export class PostgresIdempotencyStore implements IdempotencyStore {
  async claim(
    db: Db,
    platform: SmePlatform,
    eventId: string,
    ttlSeconds = 86_400,
  ): Promise<boolean> {
    const { rowCount } = await db.query(
      `INSERT INTO sme_event_idempotency (platform, event_id, expires_at)
       VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3))
       ON CONFLICT (tenant_id, platform, event_id) DO NOTHING`,
      [platform, eventId, ttlSeconds],
    );
    return (rowCount ?? 0) > 0;
  }

  async pruneExpired(db: Db): Promise<number> {
    const { rowCount } = await db.query(
      "DELETE FROM sme_event_idempotency WHERE expires_at <= clock_timestamp()",
    );
    return rowCount ?? 0;
  }
}

export interface IdentityRecord {
  id: string;
  internal_user_id: string;
  role: SmeRole;
  platform: SmePlatform;
  platform_user_id: string;
  created_at?: string;
}

export interface UpsertIdentityInput {
  internal_user_id: string;
  role: SmeRole;
  platform: SmePlatform;
  platform_user_id: string;
}

/** Looks up a platform user's internal identity and role for the session tenant. */
export async function resolveIdentity(
  db: Db,
  platform: SmePlatform,
  platformUserId: string,
): Promise<IdentityRecord | null> {
  const { rows } = await db.query<IdentityRecord>(
    `SELECT id, internal_user_id, role, platform, platform_user_id
       FROM identities
      WHERE platform = $1 AND platform_user_id = $2`,
    [platform, platformUserId],
  );
  return rows[0] ?? null;
}

/** Upserts a cross-platform identity mapping for the session tenant. */
export async function upsertIdentity(db: Db, input: UpsertIdentityInput): Promise<IdentityRecord> {
  const { rows } = await db.query<{
    id: string;
    internal_user_id: string;
    role: SmeRole;
    platform: SmePlatform;
    platform_user_id: string;
    created_at: Date;
  }>(
    `INSERT INTO identities (internal_user_id, role, platform, platform_user_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, platform, platform_user_id) DO UPDATE
       SET internal_user_id = EXCLUDED.internal_user_id,
           role = EXCLUDED.role
     RETURNING id, internal_user_id, role, platform, platform_user_id, created_at`,
    [input.internal_user_id, input.role, input.platform, input.platform_user_id],
  );
  const row = rows[0];
  if (!row) throw new Error("Failed to upsert identity");
  return {
    id: row.id,
    internal_user_id: row.internal_user_id,
    role: row.role,
    platform: row.platform,
    platform_user_id: row.platform_user_id,
    created_at: row.created_at.toISOString(),
  };
}

/** Lists cross-platform identities for the session tenant. */
export async function listIdentities(
  db: Db,
  opts: { internalUserId?: string; platform?: SmePlatform } = {},
): Promise<IdentityRecord[]> {
  const { rows } = await db.query<{
    id: string;
    internal_user_id: string;
    role: SmeRole;
    platform: SmePlatform;
    platform_user_id: string;
    created_at: Date;
  }>(
    `SELECT id, internal_user_id, role, platform, platform_user_id, created_at
       FROM identities
      WHERE tenant_id = zg_current_tenant()
        AND ($1::text IS NULL OR internal_user_id = $1)
        AND ($2::text IS NULL OR platform = $2)
      ORDER BY created_at ASC, id ASC`,
    [opts.internalUserId ?? null, opts.platform ?? null],
  );
  return rows.map((row) => ({
    id: row.id,
    internal_user_id: row.internal_user_id,
    role: row.role,
    platform: row.platform,
    platform_user_id: row.platform_user_id,
    created_at: row.created_at.toISOString(),
  }));
}

/** Deletes an identity mapping by ID for the session tenant. */
export async function deleteIdentity(db: Db, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "DELETE FROM identities WHERE tenant_id = zg_current_tenant() AND id = $1::uuid",
    [id],
  );
  return (rowCount ?? 0) > 0;
}

/** Returns all platform accounts linked to a single internal tenant user. */
export async function findUserIdentities(
  db: Db,
  internalUserId: string,
): Promise<IdentityRecord[]> {
  return listIdentities(db, { internalUserId });
}

/** Enqueues a substantive leadership passive message into sme_ingest_queue. */
export async function enqueuePassiveEvent(
  db: Db,
  event: ChannelEvent,
  extractedTags: readonly string[],
  explicitPriority: 1 | 2 | 3 | 4 | null,
): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO sme_ingest_queue (event_id, platform, payload)
     VALUES ($1, $2, $3::jsonb)
     RETURNING id`,
    [event.event_id, event.platform, JSON.stringify({ event, extractedTags, explicitPriority })],
  );
  return Number(rows[0]?.id ?? 0);
}

/** Derives a compact title from the first line of an event text. */
function deriveTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "Untitled note";
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

/**
 * Executes Flow A persistence into atomic_notes (ring_hint = exterior /
 * perimeter) and updates SME metadata + chat prevalence (mention_count) or
 * workflow explicit_priority (ADR-0003 D1, D7).
 */
export async function persistPassiveEvent(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  event: ChannelEvent,
  extractedTags: readonly string[],
): Promise<IngestResult> {
  const explicitPriority = normalizeExplicitPriority(event.artifact_context);
  const artifactType = event.artifact_context?.artifact_type ?? null;
  const sourceUri = event.artifact_context
    ? `${event.platform}://${event.artifact_context.artifact_type}/${event.artifact_context.external_id}`
    : `${event.platform}://${event.channel_id}/${event.event_id}`;
  // For ticket comments, scope external_ref_id per event so multiple founder
  // comments on the same ticket do not collide on idx_atomic_notes_tenant_external_ref.
  const externalRefId = event.artifact_context
    ? artifactType === "ticket"
      ? `${event.platform}:ticket:${event.artifact_context.external_id}:${event.event_id}`
      : event.artifact_context.external_id
    : null;
  const artifactMeta = event.artifact_context
    ? {
        artifact_type: event.artifact_context.artifact_type,
        external_id: event.artifact_context.external_id,
        list_or_folder: event.artifact_context.list_or_folder,
        custom_fields: event.artifact_context.custom_fields ?? {},
      }
    : null;

  const result = await ingestNote(deps, ctx, {
    content: event.text,
    source_uri: sourceUri,
    initial_tags: extractedTags,
    ring_hint: "exterior",
  });

  await deps.tx(ctx, async (db) => {
    await db.query(
      `UPDATE atomic_notes
          SET title = coalesce(title, $2),
              source_event_id = coalesce(source_event_id, $3),
              external_ref_id = coalesce(external_ref_id, $4),
              content_hash = coalesce(content_hash, $5),
              created_by_role = coalesce(created_by_role, $6),
              explicit_priority = coalesce(explicit_priority, $7),
              artifact_type = coalesce(artifact_type, $8),
              metadata = CASE
                WHEN $9::jsonb IS NOT NULL THEN coalesce(metadata, '{}'::jsonb) || $9::jsonb
                ELSE metadata
              END
        WHERE id = $1`,
      [
        result.note_id,
        deriveTitle(event.text),
        event.event_id,
        externalRefId,
        event.artifact_context?.content_hash ?? null,
        event.resolved_role,
        explicitPriority,
        artifactType,
        artifactMeta ? JSON.stringify(artifactMeta) : null,
      ],
    );

    // ADR-0003 D7: when the likeness gate reinforces an existing note, bump its
    // chat prevalence counter (mention_count).
    if (result.reinforced_note_id) {
      await db.query(
        `UPDATE atomic_notes
            SET mention_count = mention_count + 1,
                last_touched_at = clock_timestamp()
          WHERE id = $1`,
        [result.reinforced_note_id],
      );
    }
  });

  return result;
}

export interface MemoryGraphNode {
  id: string;
  title: string;
  content: string;
  ring_tier: SmeRingTier;
  mutability: "immutable" | "malleable";
  effective_tier: number;
  confidence: number;
  touch_count: number;
  mention_count: number;
  explicit_priority: number | null;
  created_by_role: SmeRole | null;
  created_at: string;
  /** Tag names on the note, sorted (Control Center orb sectors). */
  tags: string[];
  /** Last recall touch, or null if never touched. */
  last_touched_at: string | null;
}

export interface MemoryGraphEdge {
  id: string;
  source_node_id: string;
  target_node_id: string;
  relation_type: string;
  hebbian_weight: number;
}

export interface MemoryGraphResponse {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  rings: { core: number; active: number; perimeter: number };
}

export interface MemoryGraphQuery {
  tiers?: readonly SmeRingTier[];
  limit?: number;
}

/** Queries tenant memory graph for GET /api/v1/memory/graph (doc 06 §6). */
export async function getMemoryGraph(
  db: Db,
  opts: MemoryGraphQuery = {},
): Promise<MemoryGraphResponse> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const ringsFilter: MemoryRing[] | null =
    opts.tiers && opts.tiers.length > 0 ? opts.tiers.map(smeTierToRing) : null;

  const { rows: ringCounts } = await db.query<{ ring: MemoryRing; cnt: string }>(
    `SELECT ring, count(*)::text AS cnt
       FROM atomic_notes
      WHERE tenant_id = zg_current_tenant()
        AND status = 'active'
      GROUP BY ring`,
  );
  const rings = { core: 0, active: 0, perimeter: 0 };
  for (const r of ringCounts) {
    const tier = ringToSmeTier(r.ring);
    rings[tier] = Number(r.cnt);
  }

  const { rows: nodeRows } = await db.query<{
    id: string;
    title: string | null;
    summary: string | null;
    content: string;
    ring: MemoryRing;
    effective_tier: number;
    human_verified: boolean;
    confidence: string;
    touch_count: number;
    mention_count: number;
    explicit_priority: number | null;
    created_by_role: SmeRole | null;
    created_at: Date;
    tags: string[];
    last_touched_at: Date | null;
  }>(
    `SELECT id, title, summary, content, ring, effective_tier, human_verified,
            confidence::text AS confidence, touch_count, mention_count,
            explicit_priority, created_by_role, created_at, last_touched_at,
            ARRAY(SELECT t.name FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
                   WHERE nt.note_id = atomic_notes.id ORDER BY t.name) AS tags
       FROM atomic_notes
      WHERE tenant_id = zg_current_tenant()
        AND status = 'active'
        AND ($1::memory_ring[] IS NULL OR ring = ANY($1::memory_ring[]))
      ORDER BY
        CASE ring WHEN 'core' THEN 3 WHEN 'connective' THEN 2 ELSE 1 END DESC,
        coalesce(explicit_priority, 0) DESC,
        (mention_count + touch_count) DESC,
        created_at DESC
      LIMIT $2`,
    [ringsFilter, limit],
  );

  const nodes: MemoryGraphNode[] = nodeRows.map((n) => ({
    id: n.id,
    title: n.title ?? n.summary ?? deriveTitle(n.content),
    content: n.content,
    ring_tier: ringToSmeTier(n.ring),
    mutability: n.effective_tier <= 1 || n.human_verified ? "immutable" : "malleable",
    effective_tier: n.effective_tier,
    confidence: Number(n.confidence),
    touch_count: n.touch_count,
    mention_count: n.mention_count,
    explicit_priority: n.explicit_priority,
    created_by_role: n.created_by_role,
    created_at: n.created_at.toISOString(),
    tags: n.tags ?? [],
    last_touched_at: n.last_touched_at ? n.last_touched_at.toISOString() : null,
  }));

  if (nodes.length === 0) {
    return { nodes: [], edges: [], rings };
  }

  const nodeIds = nodes.map((n) => n.id);
  const { rows: edgeRows } = await db.query<{
    id: string;
    source_note_id: string;
    target_note_id: string;
    relation_type: string;
    hebbian_weight: string;
  }>(
    `SELECT id, source_note_id, target_note_id, relation_type, hebbian_weight::text AS hebbian_weight
       FROM memory_edges
      WHERE tenant_id = zg_current_tenant()
        AND source_note_id = ANY($1::uuid[])
        AND target_note_id = ANY($1::uuid[])`,
    [nodeIds],
  );

  const edges: MemoryGraphEdge[] = edgeRows.map((e) => ({
    id: e.id,
    source_node_id: e.source_note_id,
    target_node_id: e.target_note_id,
    relation_type: e.relation_type,
    hebbian_weight: Number(e.hebbian_weight),
  }));

  return { nodes, edges, rings };
}

export interface WorkflowFrictionEventInput {
  platform: SmePlatform;
  externalRefId: string;
  frictionType: string;
  metadata?: Record<string, unknown>;
}

export interface WorkflowFrictionEventRecord {
  id: string;
  platform: SmePlatform;
  external_ref_id: string;
  friction_type: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

/** Logs a workflow friction event (e.g. ClickUp Review -> Rework loop, doc 06 §9.1). */
export async function recordWorkflowFrictionEvent(
  db: Db,
  input: WorkflowFrictionEventInput,
): Promise<WorkflowFrictionEventRecord> {
  const { rows } = await db.query<{
    id: string;
    platform: SmePlatform;
    external_ref_id: string;
    friction_type: string;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    `INSERT INTO workflow_friction_events (platform, external_ref_id, friction_type, metadata)
     VALUES ($1, $2, $3, $4::jsonb)
     RETURNING id, platform, external_ref_id, friction_type, metadata, created_at`,
    [input.platform, input.externalRefId, input.frictionType, JSON.stringify(input.metadata ?? {})],
  );
  const row = rows[0];
  if (!row) throw new Error("Failed to insert workflow_friction_events row");
  return {
    id: row.id,
    platform: row.platform,
    external_ref_id: row.external_ref_id,
    friction_type: row.friction_type,
    metadata: row.metadata,
    created_at: row.created_at.toISOString(),
  };
}
