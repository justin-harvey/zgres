/**
 * CC-5 platform backfill orchestrator (ADR-0005 D4 path 3, D5, CC-5).
 *
 *   history (chosen channels + date range)
 *     -> identity role lookup (DB role wins; unmapped users are team members)
 *     -> Flow A noise gate (`evaluateBackfillMessage`)
 *     -> thread / channel-day chunks (role labels only)
 *     -> the CC-3 strict-JSON extraction agent + dedupe (`proposeFromChunks`)
 *     -> pending `proposed_notes` in the one review queue.
 *
 * The job row (`import_jobs`, source_kind 'platform') carries progress the
 * Control Center polls. Nothing here writes to `atomic_notes`.
 */
import { createHash } from "node:crypto";
import type { Embedder, KnowledgeExtractor } from "@zgres/llm";
import {
  createBackfillJob,
  getPlatformConnection,
  markPlatformBackfilled,
  type PlatformConnectionRecord,
  type PlatformSecretKind,
  proposeFromChunks,
  type RunDocumentImportResult,
  resolvePlatformSecrets,
  type TxContext,
  type TxRunner,
  updateBackfillJob,
} from "@zgres/store";
import {
  type BackfillChannel,
  type BackfillMessage,
  type BackfillPlatform,
  type CapturedBackfillMessage,
  createBackfillSource,
  evaluateBackfillMessage,
  groupBackfillMessages,
  type PlatformBackfillSource,
} from "./backfill.ts";
import type { SmeRole } from "./contracts.ts";
import { resolveIdentity } from "./store.ts";

export const MAX_BACKFILL_CHANNELS = 25;
export const MAX_BACKFILL_DAYS = 366;
export const DEFAULT_MAX_MESSAGES_PER_CHANNEL = 2000;

export type BackfillSourceFactory = (
  platform: BackfillPlatform,
  creds: Partial<Record<PlatformSecretKind, string>>,
  workspaceId: string,
) => PlatformBackfillSource;

export const defaultBackfillSourceFactory: BackfillSourceFactory = (platform, creds, workspaceId) =>
  createBackfillSource(platform, {
    botToken: creds.bot_token ?? null,
    apiToken: creds.api_token ?? null,
    workspaceId,
  });

export interface PlatformBackfillDeps {
  tx: TxRunner;
  embedder: Embedder;
  extractor: KnowledgeExtractor;
  masterKey: Buffer | null;
  sourceFactory?: BackfillSourceFactory;
}

export interface StartPlatformBackfillInput {
  connectionId: string;
  channelIds: readonly string[];
  oldest: Date;
  latest: Date;
  /** Admin opt-in: member messages pass the gate (still review-only). */
  includeAllMembers?: boolean;
  /** Admin opt-in: private channels may be picked. DMs never. */
  includePrivate?: boolean;
  maxMessagesPerChannel?: number;
}

export class BackfillValidationError extends Error {
  override name = "BackfillValidationError";
}

export class ConnectionNotFoundError extends Error {
  override name = "ConnectionNotFoundError";
}

export interface StartedBackfill {
  jobId: string;
  connection: PlatformConnectionRecord;
  channels: BackfillChannel[];
  /** Resolves when the job is 'ready' or 'failed' (never rejects). */
  done: Promise<RunDocumentImportResult | null>;
}

/** Loads a connection's backfill source with decrypted credentials. */
export async function loadConnectionSource(
  deps: Pick<PlatformBackfillDeps, "tx" | "masterKey" | "sourceFactory">,
  ctx: TxContext,
  connectionId: string,
): Promise<{ connection: PlatformConnectionRecord; source: PlatformBackfillSource }> {
  const loaded = await deps.tx(ctx, async (db) => {
    const connection = await getPlatformConnection(db, connectionId);
    if (!connection || connection.status !== "active") return null;
    const creds = await resolvePlatformSecrets(db, connectionId, deps.masterKey);
    return { connection, creds };
  });
  if (!loaded)
    throw new ConnectionNotFoundError(`connection ${connectionId} not found or disconnected`);
  const factory = deps.sourceFactory ?? defaultBackfillSourceFactory;
  return {
    connection: loaded.connection,
    source: factory(
      loaded.connection.platform,
      loaded.creds,
      loaded.connection.external_workspace_id,
    ),
  };
}

/**
 * Validates the request against the live channel list (so a DM or an
 * un-opted private channel can never be fetched), creates the job, and starts
 * the backfill. The returned `done` promise runs in the background.
 */
export async function startPlatformBackfill(
  deps: PlatformBackfillDeps,
  ctx: TxContext,
  input: StartPlatformBackfillInput,
): Promise<StartedBackfill> {
  if (input.channelIds.length === 0) throw new BackfillValidationError("pick at least one channel");
  if (input.channelIds.length > MAX_BACKFILL_CHANNELS) {
    throw new BackfillValidationError(
      `pick at most ${MAX_BACKFILL_CHANNELS} channels per backfill`,
    );
  }
  if (!(input.oldest < input.latest)) throw new BackfillValidationError("date range is empty");
  const days = (input.latest.getTime() - input.oldest.getTime()) / 86_400_000;
  if (days > MAX_BACKFILL_DAYS) {
    throw new BackfillValidationError(`date range is limited to ${MAX_BACKFILL_DAYS} days`);
  }

  const { connection, source } = await loadConnectionSource(deps, ctx, input.connectionId);
  const listed = await source.listChannels({ includePrivate: Boolean(input.includePrivate) });
  const byId = new Map(listed.map((c) => [c.id, c]));
  const unknown = input.channelIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new BackfillValidationError(
      `not an allowed channel for this connection: ${unknown.join(", ")}` +
        (input.includePrivate ? "" : " (private channels need include_private)"),
    );
  }
  const channels = input.channelIds.map((id) => byId.get(id)!);

  const scope = {
    channels: channels.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
    oldest: input.oldest.toISOString(),
    latest: input.latest.toISOString(),
    include_all_members: Boolean(input.includeAllMembers),
    include_private: Boolean(input.includePrivate),
  };
  const scopeHash = createHash("sha256")
    .update(JSON.stringify({ connection: connection.id, ...scope }))
    .digest("hex");
  const sourceName = `${connection.platform}: ${connection.display_name}`;

  const jobId = await deps.tx(ctx, (db) =>
    createBackfillJob(db, {
      connectionId: connection.id,
      sourceName,
      scope,
      scopeHash,
      extractorModel: deps.extractor.model,
    }),
  );

  const done = runBackfillJob(deps, ctx, {
    jobId,
    connection,
    source,
    channels,
    sourceName,
    input,
  }).catch(async (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    await deps
      .tx(ctx, (db) =>
        updateBackfillJob(db, jobId, {
          status: "failed",
          errorMessage: msg.slice(0, 1000),
          progress: { phase: "failed" },
        }),
      )
      .catch(() => {});
    return null;
  });

  return { jobId, connection, channels, done };
}

async function runBackfillJob(
  deps: PlatformBackfillDeps,
  ctx: TxContext,
  job: {
    jobId: string;
    connection: PlatformConnectionRecord;
    source: PlatformBackfillSource;
    channels: BackfillChannel[];
    sourceName: string;
    input: StartPlatformBackfillInput;
  },
): Promise<RunDocumentImportResult> {
  const { jobId, connection, source, channels, input } = job;
  const platform = connection.platform;
  const window = { oldest: input.oldest, latest: input.latest };
  const max = input.maxMessagesPerChannel ?? DEFAULT_MAX_MESSAGES_PER_CHANNEL;

  await deps.tx(ctx, (db) =>
    updateBackfillJob(db, jobId, {
      status: "extracting",
      progress: { phase: "fetching", channels_total: channels.length, channels_done: 0 },
    }),
  );

  const captured: CapturedBackfillMessage[] = [];
  const dropReasons: Record<string, number> = {};
  const roleCache = new Map<string, SmeRole>();
  let scanned = 0;
  let dropped = 0;

  for (let i = 0; i < channels.length; i++) {
    const channel = channels[i]!;
    const messages: BackfillMessage[] = await source.fetchHistory(channel.id, window, {
      maxMessages: max,
    });

    // Identity roles: DB identity wins; unmapped users are team members.
    const unseen = [...new Set(messages.map((m) => m.user_id))].filter((u) => !roleCache.has(u));
    if (unseen.length > 0) {
      await deps.tx(ctx, async (db) => {
        for (const userId of unseen) {
          const identity = await resolveIdentity(db, platform, userId);
          roleCache.set(userId, identity?.role ?? "employee");
        }
      });
    }

    for (const m of messages) {
      scanned++;
      const role = roleCache.get(m.user_id) ?? "employee";
      const gate = evaluateBackfillMessage(m, platform, role, {
        includeAllMembers: input.includeAllMembers,
      });
      if (!gate.capture) {
        dropped++;
        dropReasons[gate.reason] = (dropReasons[gate.reason] ?? 0) + 1;
        continue;
      }
      captured.push({ message: m, role, tags: gate.extractedTags });
    }

    await deps.tx(ctx, (db) =>
      updateBackfillJob(db, jobId, {
        itemsScanned: scanned,
        itemsCaptured: captured.length,
        itemsDropped: dropped,
        dropReasons,
        progress: { phase: "fetching", channels_total: channels.length, channels_done: i + 1 },
      }),
    );
  }

  const chunks = groupBackfillMessages(captured, {
    platform,
    workspaceId: connection.external_workspace_id,
    channelNames: new Map(channels.map((c) => [c.id, c.name])),
  });

  await deps.tx(ctx, (db) =>
    updateBackfillJob(db, jobId, {
      chunkCount: chunks.length,
      progress: { phase: "extracting", chunks_total: chunks.length, chunks_done: 0 },
    }),
  );

  const result = await proposeFromChunks(
    { tx: deps.tx, embedder: deps.embedder, extractor: deps.extractor },
    ctx,
    {
      jobId,
      sourceKind: "platform",
      sourceName: job.sourceName,
      chunks: chunks.map((c) => ({
        heading: c.heading,
        sectionSlug: c.sectionSlug,
        content: c.content,
        externalRefId: c.externalRefId,
        tags: c.tags,
      })),
      onChunkExtracted: async (doneCount, total) => {
        await deps.tx(ctx, (db) =>
          updateBackfillJob(db, jobId, {
            progress: { phase: "extracting", chunks_total: total, chunks_done: doneCount },
          }),
        );
      },
    },
  );

  await deps.tx(ctx, async (db) => {
    await updateBackfillJob(db, jobId, { progress: { phase: "done" } });
    await markPlatformBackfilled(db, connection.id);
  });
  return result;
}
