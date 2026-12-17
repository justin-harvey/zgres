/**
 * CC-5 platform connection store (ADR-0005 D4 path 3, D5, CC-5; migration 0028).
 *
 * Credentials never live on the connection row: they go to `tenant_secrets`
 * under `platform.<connection id>.<kind>` (envelope-encrypted, audited) and are
 * decrypted only at call time by the API process.
 */
import { resolveTenantSecret, type SecretProvider, upsertTenantSecret } from "./secrets.ts";
import type { Db } from "./tx.ts";

export const PLATFORM_CONNECTION_PLATFORMS = ["slack", "discord", "clickup"] as const;
export type PlatformConnectionPlatform = (typeof PLATFORM_CONNECTION_PLATFORMS)[number];

export const PLATFORM_SECRET_KINDS = [
  "bot_token",
  "signing_secret",
  "public_key",
  "api_token",
  "webhook_secret",
] as const;
export type PlatformSecretKind = (typeof PLATFORM_SECRET_KINDS)[number];

/** Bumped whenever the privacy notice text in the Control Center changes. */
export const PLATFORM_PRIVACY_NOTICE_VERSION = "cc5-2026-12-17";

export interface PlatformConnectionRecord {
  id: string;
  tenant_id: string;
  platform: PlatformConnectionPlatform;
  display_name: string;
  external_workspace_id: string;
  external_workspace_name: string | null;
  status: "active" | "disconnected";
  live_capture: boolean;
  privacy_notice_version: string;
  privacy_confirmed_by: string;
  privacy_confirmed_at: string;
  last_backfill_at: string | null;
  disconnected_by: string | null;
  disconnected_at: string | null;
  removed_notes: boolean | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface PlatformConnectionRoute {
  tenant_id: string;
  platform: PlatformConnectionPlatform;
  external_workspace_id: string;
  live_capture: boolean;
}

export interface DisconnectResult {
  connection_id: string;
  secrets_deleted: number;
  proposals_rejected: number;
  notes_quarantined: number;
  notes_kept_locked: number;
}

export function platformSecretName(connectionId: string, kind: PlatformSecretKind): string {
  return `platform.${connectionId.toLowerCase()}.${kind}`;
}

const COLS = `id, tenant_id, platform, display_name, external_workspace_id, external_workspace_name,
  status, live_capture, privacy_notice_version, privacy_confirmed_by,
  privacy_confirmed_at::text AS privacy_confirmed_at, last_backfill_at::text AS last_backfill_at,
  disconnected_by, disconnected_at::text AS disconnected_at, removed_notes, created_by,
  created_at::text AS created_at, updated_at::text AS updated_at`;

export interface CreatePlatformConnectionInput {
  tenantId: string;
  platform: PlatformConnectionPlatform;
  displayName: string;
  externalWorkspaceId: string;
  externalWorkspaceName?: string | null;
  liveCapture?: boolean;
  /** Plaintext credentials, keyed by kind; stored encrypted. */
  secrets: Partial<Record<PlatformSecretKind, string>>;
}

/**
 * Creates the connection and stores its credentials in one transaction.
 * Throws a pg unique violation (23505) if the workspace is already connected.
 */
export async function createPlatformConnection(
  db: Db,
  input: CreatePlatformConnectionInput,
  masterKey: Buffer | null,
): Promise<PlatformConnectionRecord> {
  const { rows } = await db.query<PlatformConnectionRecord>(
    `INSERT INTO platform_connections (
       platform, display_name, external_workspace_id, external_workspace_name,
       live_capture, privacy_notice_version
     ) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${COLS}`,
    [
      input.platform,
      input.displayName,
      input.externalWorkspaceId,
      input.externalWorkspaceName ?? null,
      input.liveCapture ?? true,
      PLATFORM_PRIVACY_NOTICE_VERSION,
    ],
  );
  const conn = rows[0];
  if (!conn) throw new Error("failed to create platform connection");
  for (const [kind, value] of Object.entries(input.secrets)) {
    if (!value) continue;
    await upsertTenantSecret(
      db,
      {
        tenantId: input.tenantId,
        name: platformSecretName(conn.id, kind as PlatformSecretKind),
        provider: input.platform as SecretProvider,
        value,
      },
      masterKey,
    );
  }
  return conn;
}

export async function listPlatformConnections(
  db: Db,
  opts: { includeDisconnected?: boolean } = {},
): Promise<PlatformConnectionRecord[]> {
  const { rows } = await db.query<PlatformConnectionRecord>(
    `SELECT ${COLS} FROM platform_connections
      WHERE tenant_id = zg_current_tenant()
        ${opts.includeDisconnected ? "" : "AND status = 'active'"}
      ORDER BY created_at DESC`,
  );
  return rows;
}

export async function getPlatformConnection(
  db: Db,
  id: string,
): Promise<PlatformConnectionRecord | null> {
  const { rows } = await db.query<PlatformConnectionRecord>(
    `SELECT ${COLS} FROM platform_connections
      WHERE tenant_id = zg_current_tenant() AND id = $1::uuid`,
    [id],
  );
  return rows[0] ?? null;
}

export async function setPlatformLiveCapture(
  db: Db,
  id: string,
  liveCapture: boolean,
): Promise<PlatformConnectionRecord | null> {
  const { rows } = await db.query<PlatformConnectionRecord>(
    `UPDATE platform_connections
        SET live_capture = $2, updated_at = clock_timestamp()
      WHERE tenant_id = zg_current_tenant() AND id = $1::uuid AND status = 'active'
      RETURNING ${COLS}`,
    [id, liveCapture],
  );
  return rows[0] ?? null;
}

export async function markPlatformBackfilled(db: Db, id: string): Promise<void> {
  await db.query(
    `UPDATE platform_connections
        SET last_backfill_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE tenant_id = zg_current_tenant() AND id = $1::uuid`,
    [id],
  );
}

/** Decrypts every credential a connection owns (call time only). */
export async function resolvePlatformSecrets(
  db: Db,
  connectionId: string,
  masterKey: Buffer | null,
): Promise<Partial<Record<PlatformSecretKind, string>>> {
  const out: Partial<Record<PlatformSecretKind, string>> = {};
  for (const kind of PLATFORM_SECRET_KINDS) {
    const v = await resolveTenantSecret(db, platformSecretName(connectionId, kind), masterKey);
    if (v) out[kind] = v;
  }
  return out;
}

/** Cross-tenant webhook routing (SECURITY DEFINER; no credentials returned). */
export async function routePlatformConnection(
  db: Db,
  connectionId: string,
): Promise<PlatformConnectionRoute | null> {
  const { rows } = await db.query<PlatformConnectionRoute>(
    `SELECT * FROM zg_platform_connection_route($1::uuid)`,
    [connectionId],
  );
  return rows[0] ?? null;
}

export async function disconnectPlatformConnection(
  db: Db,
  connectionId: string,
  removeNotes: boolean,
): Promise<DisconnectResult> {
  const { rows } = await db.query<DisconnectResult>(
    `SELECT * FROM zg_platform_disconnect($1::uuid, $2)`,
    [connectionId, removeNotes],
  );
  const r = rows[0];
  if (!r) throw new Error("zg_platform_disconnect returned no row");
  return r;
}

export interface BackfillJobProgress {
  itemsScanned?: number;
  itemsCaptured?: number;
  itemsDropped?: number;
  dropReasons?: Record<string, number>;
  chunkCount?: number;
  status?: "pending" | "extracting" | "ready" | "failed";
  errorMessage?: string | null;
  /** Phase snapshot merged into import_jobs.progress. */
  progress?: Record<string, unknown>;
}

export async function createBackfillJob(
  db: Db,
  input: {
    connectionId: string;
    sourceName: string;
    scope: Record<string, unknown>;
    scopeHash: string;
    extractorModel: string;
  },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO import_jobs (
       source_kind, source_name, mime_type, file_hash, byte_size,
       extractor_model, status, connection_id, scope
     ) VALUES ('platform', $1, 'application/x-platform-history', $2, 0, $3, 'pending', $4::uuid, $5::jsonb)
     RETURNING id`,
    [
      input.sourceName,
      input.scopeHash,
      input.extractorModel,
      input.connectionId,
      JSON.stringify(input.scope),
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("failed to create backfill job");
  return id;
}

export async function updateBackfillJob(
  db: Db,
  jobId: string,
  p: BackfillJobProgress,
): Promise<void> {
  await db.query(
    `UPDATE import_jobs
        SET items_scanned = coalesce($2, items_scanned),
            items_captured = coalesce($3, items_captured),
            items_dropped = coalesce($4, items_dropped),
            drop_reasons = coalesce($5::jsonb, drop_reasons),
            chunk_count = coalesce($6, chunk_count),
            status = coalesce($7, status),
            error_message = CASE WHEN $8::boolean THEN $9 ELSE error_message END,
            progress = CASE WHEN $10::jsonb IS NULL THEN progress ELSE progress || $10::jsonb END,
            updated_at = clock_timestamp()
      WHERE tenant_id = zg_current_tenant() AND id = $1::uuid`,
    [
      jobId,
      p.itemsScanned ?? null,
      p.itemsCaptured ?? null,
      p.itemsDropped ?? null,
      p.dropReasons ? JSON.stringify(p.dropReasons) : null,
      p.chunkCount ?? null,
      p.status ?? null,
      p.errorMessage !== undefined,
      p.errorMessage ?? null,
      p.progress ? JSON.stringify(p.progress) : null,
    ],
  );
}
