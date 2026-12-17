/**
 * CC-5 platform backfill sources (ADR-0005 D4 path 3, D5, CC-5).
 *
 * Each source reads history from one connected workspace through the same
 * platform credentials the live SME-3 / SME-5 adapters use:
 *   - `verifyConnection()` proves the credentials work and names the workspace.
 *   - `listChannels()` lists what the admin may pick. Direct messages and
 *     group DMs are never listed or fetched (ADR-0005 D5); private channels
 *     only when the admin explicitly asks for them.
 *   - `fetchHistory()` returns the messages in a date window, oldest first.
 *
 * Everything returned here is untrusted text. It goes through the Flow A
 * noise gate (`evaluateBackfillMessage`) and the strict-JSON extraction agent,
 * and lands only in the review queue; nothing here writes to memory.
 */
import { slugifyImportRef } from "@zgres/core";
import type { ChannelEvent, SmeRole } from "./contracts.ts";
import { evaluatePassiveMessage, type PassiveGateResult } from "./noise-gate.ts";

export const BACKFILL_PLATFORMS = ["slack", "discord", "clickup"] as const;
export type BackfillPlatform = (typeof BACKFILL_PLATFORMS)[number];

export type BackfillChannelKind = "public" | "private" | "list" | "doc";

export interface BackfillChannel {
  id: string;
  name: string;
  kind: BackfillChannelKind;
  /** Where the channel sits (ClickUp space / folder), when the platform has one. */
  parent?: string | null;
}

export interface BackfillMessage {
  id: string;
  channel_id: string;
  /** Thread root (Slack thread_ts, ClickUp task id) or null for a plain message. */
  thread_id: string | null;
  user_id: string;
  text: string;
  /** ISO-8601 timestamp. */
  timestamp: string;
  /** Workflow artifact for ClickUp tasks and docs. */
  artifact?: { type: "ticket" | "doc"; external_id: string; list_or_folder: string } | null;
}

export interface BackfillWindow {
  /** Inclusive lower bound. */
  oldest: Date;
  /** Exclusive upper bound. */
  latest: Date;
}

export interface VerifiedWorkspace {
  external_workspace_id: string;
  external_workspace_name: string;
}

export interface FetchHistoryOptions {
  /** Hard cap on messages returned for one channel (default 2000). */
  maxMessages?: number;
}

export interface PlatformBackfillSource {
  readonly platform: BackfillPlatform;
  verifyConnection(): Promise<VerifiedWorkspace>;
  listChannels(opts?: { includePrivate?: boolean }): Promise<BackfillChannel[]>;
  fetchHistory(
    channelId: string,
    window: BackfillWindow,
    opts?: FetchHistoryOptions,
  ): Promise<BackfillMessage[]>;
  /** Best-effort token revocation on disconnect. Never throws. */
  revoke(): Promise<{ revoked: boolean; detail: string }>;
}

export class BackfillSourceError extends Error {
  override name = "BackfillSourceError";
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

const DEFAULT_MAX_MESSAGES = 2000;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_AFTER_MS = 30_000;

interface HttpOpts {
  fetch?: typeof fetch;
  /** Injectable sleep for rate-limit backoff (tests). */
  sleep?: (ms: number) => Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** GET/POST JSON with 429 Retry-After handling shared by every source. */
async function requestJson(
  http: HttpOpts,
  url: string,
  init: RequestInit,
  label: string,
): Promise<unknown> {
  const fetchFn = http.fetch ?? globalThis.fetch;
  const sleep = http.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, init);
    } catch (err) {
      throw new BackfillSourceError(
        `${label} network error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "1");
      const waitMs = Math.min(
        MAX_RETRY_AFTER_MS,
        Math.max(250, (Number.isFinite(retryAfter) ? retryAfter : 1) * 1000),
      );
      await sleep(waitMs);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new BackfillSourceError(
        `${label} failed (${res.status}): ${body.slice(0, 300)}`,
        res.status,
      );
    }
    return res.json();
  }
}

// ---------------------------------------------------------------------------
// Slack
// ---------------------------------------------------------------------------

export interface SlackBackfillConfig extends HttpOpts {
  botToken: string;
  apiBaseUrl?: string;
}

/** Slack history reader over the Web API (conversations.* with bot token). */
export class SlackBackfillSource implements PlatformBackfillSource {
  readonly platform = "slack" as const;
  private readonly base: string;
  private readonly config: SlackBackfillConfig;
  constructor(config: SlackBackfillConfig) {
    this.config = config;
    this.base = (config.apiBaseUrl ?? "https://slack.com/api").replace(/\/+$/, "");
  }

  private async call(
    method: string,
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const body = new URLSearchParams(params).toString();
    const data = asRecord(
      await requestJson(
        this.config,
        `${this.base}/${method}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.config.botToken}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body,
        },
        `Slack ${method}`,
      ),
    );
    if (data.ok !== true) {
      throw new BackfillSourceError(`Slack ${method} error: ${str(data.error) ?? "unknown"}`);
    }
    return data;
  }

  async verifyConnection(): Promise<VerifiedWorkspace> {
    const data = await this.call("auth.test", {});
    const teamId = str(data.team_id);
    if (!teamId) throw new BackfillSourceError("Slack auth.test returned no team_id");
    return { external_workspace_id: teamId, external_workspace_name: str(data.team) ?? teamId };
  }

  async listChannels(opts: { includePrivate?: boolean } = {}): Promise<BackfillChannel[]> {
    const types = opts.includePrivate ? "public_channel,private_channel" : "public_channel";
    const out: BackfillChannel[] = [];
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const data = await this.call("conversations.list", {
        types,
        exclude_archived: "true",
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      for (const raw of asArray(data.channels)) {
        const c = asRecord(raw);
        // Defence in depth: DMs never appear even if the API returned them.
        if (c.is_im === true || c.is_mpim === true) continue;
        const id = str(c.id);
        if (!id) continue;
        const isPrivate = c.is_private === true;
        if (isPrivate && !opts.includePrivate) continue;
        out.push({ id, name: str(c.name) ?? id, kind: isPrivate ? "private" : "public" });
      }
      cursor = str(asRecord(data.response_metadata).next_cursor) ?? "";
      if (!cursor) break;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async fetchHistory(
    channelId: string,
    window: BackfillWindow,
    opts: FetchHistoryOptions = {},
  ): Promise<BackfillMessage[]> {
    if (channelId.startsWith("D")) {
      throw new BackfillSourceError("direct messages are never backfilled");
    }
    const max = opts.maxMessages ?? DEFAULT_MAX_MESSAGES;
    const oldest = (window.oldest.getTime() / 1000).toFixed(6);
    const latest = (window.latest.getTime() / 1000).toFixed(6);
    const out: BackfillMessage[] = [];
    const threadRoots: string[] = [];
    let cursor = "";

    const toMessage = (m: Record<string, unknown>, threadId: string | null) => {
      const ts = str(m.ts);
      const user = str(m.user);
      const text = typeof m.text === "string" ? m.text : "";
      const subtype = str(m.subtype);
      if (!ts || !user || !text.trim()) return null;
      if (m.bot_id || (subtype && subtype !== "thread_broadcast")) return null;
      return {
        id: ts,
        channel_id: channelId,
        thread_id: threadId,
        user_id: user,
        text,
        timestamp: new Date(Number(ts) * 1000).toISOString(),
      } satisfies BackfillMessage;
    };

    for (let page = 0; page < 200 && out.length < max; page++) {
      const data = await this.call("conversations.history", {
        channel: channelId,
        oldest,
        latest,
        inclusive: "true",
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      for (const raw of asArray(data.messages)) {
        const m = asRecord(raw);
        const replyCount = Number(m.reply_count ?? 0);
        const ts = str(m.ts);
        const msg = toMessage(m, replyCount > 0 && ts ? ts : null);
        if (msg) out.push(msg);
        if (replyCount > 0 && ts) threadRoots.push(ts);
        if (out.length >= max) break;
      }
      cursor = str(asRecord(data.response_metadata).next_cursor) ?? "";
      if (!cursor || data.has_more !== true) break;
    }

    for (const root of threadRoots) {
      if (out.length >= max) break;
      let rCursor = "";
      for (let page = 0; page < 20 && out.length < max; page++) {
        const data = await this.call("conversations.replies", {
          channel: channelId,
          ts: root,
          oldest,
          latest,
          inclusive: "true",
          limit: "200",
          ...(rCursor ? { cursor: rCursor } : {}),
        });
        for (const raw of asArray(data.messages)) {
          const m = asRecord(raw);
          if (str(m.ts) === root) continue; // parent already captured
          const msg = toMessage(m, root);
          if (msg) out.push(msg);
          if (out.length >= max) break;
        }
        rCursor = str(asRecord(data.response_metadata).next_cursor) ?? "";
        if (!rCursor || data.has_more !== true) break;
      }
    }

    return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  async revoke(): Promise<{ revoked: boolean; detail: string }> {
    try {
      await this.call("auth.revoke", {});
      return { revoked: true, detail: "auth.revoke ok" };
    } catch (err) {
      return { revoked: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

export interface DiscordBackfillConfig extends HttpOpts {
  botToken: string;
  guildId: string;
  apiBaseUrl?: string;
}

const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const DISCORD_VIEW_CHANNEL = 1n << 10n;
const DISCORD_TEXT_TYPES = new Set([0, 5]); // GUILD_TEXT, GUILD_ANNOUNCEMENT
const DISCORD_MESSAGE_TYPES = new Set([0, 19]); // DEFAULT, REPLY

/** Converts a date to the smallest Discord snowflake at that instant. */
export function discordSnowflakeAt(date: Date): string {
  const ms = BigInt(Math.max(0, date.getTime()));
  const delta = ms > DISCORD_EPOCH_MS ? ms - DISCORD_EPOCH_MS : 0n;
  return (delta << 22n).toString();
}

/** Discord guild history reader over REST v10 with a bot token. */
export class DiscordBackfillSource implements PlatformBackfillSource {
  readonly platform = "discord" as const;
  private readonly base: string;
  private readonly config: DiscordBackfillConfig;
  constructor(config: DiscordBackfillConfig) {
    this.config = config;
    this.base = (config.apiBaseUrl ?? "https://discord.com/api/v10").replace(/\/+$/, "");
  }

  private get(path: string, label: string) {
    return requestJson(
      this.config,
      `${this.base}${path}`,
      { method: "GET", headers: { authorization: `Bot ${this.config.botToken}` } },
      label,
    );
  }

  async verifyConnection(): Promise<VerifiedWorkspace> {
    await this.get("/users/@me", "Discord /users/@me");
    const guild = asRecord(
      await this.get(`/guilds/${encodeURIComponent(this.config.guildId)}`, "Discord get guild"),
    );
    const id = str(guild.id) ?? this.config.guildId;
    return { external_workspace_id: id, external_workspace_name: str(guild.name) ?? id };
  }

  async listChannels(opts: { includePrivate?: boolean } = {}): Promise<BackfillChannel[]> {
    const guildId = this.config.guildId;
    const raw = asArray(
      await this.get(`/guilds/${encodeURIComponent(guildId)}/channels`, "Discord list channels"),
    );
    const out: BackfillChannel[] = [];
    for (const item of raw) {
      const c = asRecord(item);
      if (!DISCORD_TEXT_TYPES.has(Number(c.type))) continue; // DMs are never guild channels
      const id = str(c.id);
      if (!id) continue;
      // Private = @everyone (overwrite id == guild id) denied VIEW_CHANNEL.
      const isPrivate = asArray(c.permission_overwrites).some((o) => {
        const ow = asRecord(o);
        if (str(ow.id) !== guildId) return false;
        try {
          return (BigInt(String(ow.deny ?? "0")) & DISCORD_VIEW_CHANNEL) !== 0n;
        } catch {
          return false;
        }
      });
      if (isPrivate && !opts.includePrivate) continue;
      out.push({ id, name: str(c.name) ?? id, kind: isPrivate ? "private" : "public" });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async fetchHistory(
    channelId: string,
    window: BackfillWindow,
    opts: FetchHistoryOptions = {},
  ): Promise<BackfillMessage[]> {
    const max = opts.maxMessages ?? DEFAULT_MAX_MESSAGES;
    const oldestMs = window.oldest.getTime();
    const out: BackfillMessage[] = [];
    let before = discordSnowflakeAt(window.latest);
    for (let page = 0; page < 200 && out.length < max; page++) {
      const batch = asArray(
        await this.get(
          `/channels/${encodeURIComponent(channelId)}/messages?limit=100&before=${before}`,
          "Discord channel messages",
        ),
      );
      if (batch.length === 0) break;
      let reachedOldest = false;
      for (const item of batch) {
        const m = asRecord(item);
        const id = str(m.id);
        if (id) before = id;
        const ts = str(m.timestamp);
        if (!id || !ts) continue;
        if (new Date(ts).getTime() < oldestMs) {
          reachedOldest = true;
          continue;
        }
        const author = asRecord(m.author);
        if (author.bot === true || !DISCORD_MESSAGE_TYPES.has(Number(m.type ?? 0))) continue;
        const text = typeof m.content === "string" ? m.content : "";
        const userId = str(author.id);
        if (!userId || !text.trim()) continue;
        const ref = asRecord(m.message_reference);
        out.push({
          id,
          channel_id: channelId,
          thread_id: str(ref.message_id) ?? null,
          user_id: userId,
          text,
          timestamp: new Date(ts).toISOString(),
        });
        if (out.length >= max) break;
      }
      if (reachedOldest || batch.length < 100) break;
    }
    return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  async revoke(): Promise<{ revoked: boolean; detail: string }> {
    try {
      const fetchFn = this.config.fetch ?? globalThis.fetch;
      const res = await fetchFn(
        `${this.base}/users/@me/guilds/${encodeURIComponent(this.config.guildId)}`,
        { method: "DELETE", headers: { authorization: `Bot ${this.config.botToken}` } },
      );
      return res.ok || res.status === 204
        ? { revoked: true, detail: "bot left the guild" }
        : { revoked: false, detail: `leave guild returned ${res.status}` };
    } catch (err) {
      return { revoked: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}

// ---------------------------------------------------------------------------
// ClickUp
// ---------------------------------------------------------------------------

export interface ClickUpBackfillConfig extends HttpOpts {
  apiToken: string;
  workspaceId: string;
  apiBaseUrl?: string;
}

/** ClickUp reader: lists -> tasks (name + description), docs -> pages. */
export class ClickUpBackfillSource implements PlatformBackfillSource {
  readonly platform = "clickup" as const;
  private readonly base: string;
  private readonly config: ClickUpBackfillConfig;
  constructor(config: ClickUpBackfillConfig) {
    this.config = config;
    this.base = (config.apiBaseUrl ?? "https://api.clickup.com/api").replace(/\/+$/, "");
  }

  private get(path: string, label: string) {
    return requestJson(
      this.config,
      `${this.base}${path}`,
      { method: "GET", headers: { Authorization: this.config.apiToken } },
      label,
    );
  }

  async verifyConnection(): Promise<VerifiedWorkspace> {
    const data = asRecord(await this.get("/v2/team", "ClickUp list workspaces"));
    const team = asArray(data.teams)
      .map(asRecord)
      .find((t) => String(t.id ?? "") === this.config.workspaceId);
    if (!team) {
      throw new BackfillSourceError(
        `ClickUp token has no access to workspace ${this.config.workspaceId}`,
        403,
      );
    }
    return {
      external_workspace_id: this.config.workspaceId,
      external_workspace_name: str(team.name) ?? this.config.workspaceId,
    };
  }

  async listChannels(): Promise<BackfillChannel[]> {
    const ws = encodeURIComponent(this.config.workspaceId);
    const spaces = asArray(
      asRecord(await this.get(`/v2/team/${ws}/space?archived=false`, "ClickUp list spaces")).spaces,
    ).map(asRecord);
    const out: BackfillChannel[] = [];
    for (const space of spaces) {
      const spaceId = str(space.id) ?? String(space.id ?? "");
      if (!spaceId) continue;
      const spaceName = str(space.name) ?? spaceId;
      const lists = asArray(
        asRecord(
          await this.get(
            `/v2/space/${encodeURIComponent(spaceId)}/list?archived=false`,
            "ClickUp list lists",
          ),
        ).lists,
      );
      for (const l of lists.map(asRecord)) {
        const id = str(l.id) ?? String(l.id ?? "");
        if (id) out.push({ id, name: str(l.name) ?? id, kind: "list", parent: spaceName });
      }
      const folders = asArray(
        asRecord(
          await this.get(
            `/v2/space/${encodeURIComponent(spaceId)}/folder?archived=false`,
            "ClickUp list folders",
          ),
        ).folders,
      );
      for (const f of folders.map(asRecord)) {
        const folderName = str(f.name) ?? "folder";
        for (const l of asArray(f.lists).map(asRecord)) {
          const id = str(l.id) ?? String(l.id ?? "");
          if (id) {
            out.push({
              id,
              name: str(l.name) ?? id,
              kind: "list",
              parent: `${spaceName} / ${folderName}`,
            });
          }
        }
      }
    }
    try {
      const docs = asArray(
        asRecord(await this.get(`/v3/workspaces/${ws}/docs`, "ClickUp list docs")).docs,
      );
      for (const d of docs.map(asRecord)) {
        const id = str(d.id);
        if (id) out.push({ id: `doc:${id}`, name: str(d.name) ?? id, kind: "doc", parent: "Docs" });
      }
    } catch {
      // Docs API is optional (plan-dependent); lists still work.
    }
    return out;
  }

  async fetchHistory(
    channelId: string,
    window: BackfillWindow,
    opts: FetchHistoryOptions = {},
  ): Promise<BackfillMessage[]> {
    const max = opts.maxMessages ?? DEFAULT_MAX_MESSAGES;
    const lo = window.oldest.getTime();
    const hi = window.latest.getTime();
    const out: BackfillMessage[] = [];

    if (channelId.startsWith("doc:")) {
      const docId = channelId.slice(4);
      const raw = await this.get(
        `/v3/workspaces/${encodeURIComponent(this.config.workspaceId)}/docs/${encodeURIComponent(docId)}/pages`,
        "ClickUp doc pages",
      );
      const pages = Array.isArray(raw) ? raw : asArray(asRecord(raw).pages);
      for (const p of pages.map(asRecord)) {
        const id = str(p.id);
        const updated = Number(p.date_updated ?? 0);
        const content = typeof p.content === "string" ? p.content : "";
        if (!id || !content.trim() || updated < lo || updated >= hi) continue;
        const name = str(p.name) ?? "Untitled page";
        out.push({
          id,
          channel_id: channelId,
          thread_id: id,
          user_id: str(asRecord(p.creator).id) ?? String(asRecord(p.creator).id ?? "clickup"),
          text: `${name}\n\n${content}`,
          timestamp: new Date(updated).toISOString(),
          artifact: { type: "doc", external_id: `${docId}:${id}`, list_or_folder: "docs" },
        });
        if (out.length >= max) break;
      }
      return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    }

    for (let page = 0; page < 100 && out.length < max; page++) {
      const data = asRecord(
        await this.get(
          `/v2/list/${encodeURIComponent(channelId)}/task?include_closed=true&subtasks=true&date_updated_gt=${lo - 1}&date_updated_lt=${hi}&page=${page}`,
          "ClickUp list tasks",
        ),
      );
      const tasks = asArray(data.tasks).map(asRecord);
      for (const t of tasks) {
        const id = str(t.id);
        if (!id) continue;
        const name = str(t.name) ?? "Untitled task";
        const body = (str(t.text_content) ?? str(t.description) ?? "").trim();
        const updated = Number(t.date_updated ?? t.date_created ?? 0);
        const creator = asRecord(t.creator);
        out.push({
          id,
          channel_id: channelId,
          thread_id: id,
          user_id: String(creator.id ?? "clickup"),
          text: body ? `${name}\n\n${body}` : name,
          timestamp: new Date(updated || hi - 1).toISOString(),
          artifact: {
            type: "ticket",
            external_id: id,
            list_or_folder: str(asRecord(t.list).name) ?? channelId,
          },
        });
        if (out.length >= max) break;
      }
      if (tasks.length === 0 || data.last_page === true || tasks.length < 100) break;
    }
    return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  async revoke(): Promise<{ revoked: boolean; detail: string }> {
    return {
      revoked: false,
      detail: "ClickUp personal tokens cannot be revoked by API; the stored token was deleted",
    };
  }
}

// ---------------------------------------------------------------------------
// Gate + chunking
// ---------------------------------------------------------------------------

export interface BackfillGateOptions {
  /**
   * Default false: only founder/admin identities pass, exactly like live Flow A.
   * When the admin opts in, member messages pass too: they still go only to the
   * human review queue, never straight into memory. External guests never pass.
   */
  includeAllMembers?: boolean;
}

/** Flow A noise gate for one historical message (ADR-0005 D4: same gate as live). */
export function evaluateBackfillMessage(
  msg: BackfillMessage,
  platform: BackfillPlatform,
  role: SmeRole,
  opts: BackfillGateOptions = {},
): PassiveGateResult {
  const gateRole: SmeRole = role === "employee" && opts.includeAllMembers ? "admin" : role;
  const event: ChannelEvent = {
    event_id: `backfill:${msg.id}`,
    tenant_id: "00000000-0000-4000-8000-000000000000",
    platform,
    channel_id: msg.channel_id,
    thread_id: msg.thread_id,
    platform_user_id: msg.user_id,
    resolved_role: gateRole,
    event_type: "passive_message",
    text: msg.text,
    timestamp: msg.timestamp,
    artifact_context: msg.artifact
      ? {
          artifact_type: msg.artifact.type,
          external_id: msg.artifact.external_id,
          list_or_folder: msg.artifact.list_or_folder,
        }
      : null,
  };
  return evaluatePassiveMessage(event);
}

export interface BackfillChunk {
  heading: string;
  sectionSlug: string;
  content: string;
  externalRefId: string;
  channelId: string;
  tags: string[];
}

export interface CapturedBackfillMessage {
  message: BackfillMessage;
  /** Role label shown to the extraction agent (never a name or platform id). */
  role: SmeRole;
  tags: readonly string[];
}

const ROLE_LABEL: Record<SmeRole, string> = {
  founder: "founder",
  admin: "admin",
  employee: "team member",
  external: "guest",
};

/**
 * Groups captured messages into extraction chunks with stable refs, so a
 * re-run over the same range updates proposals in place:
 *   - threads (Slack thread, ClickUp task/doc page): one chunk per thread
 *   - everything else: one chunk per channel per UTC day
 * Chunk text uses role labels only; member names and platform ids never reach
 * the extraction agent.
 */
export function groupBackfillMessages(
  captured: readonly CapturedBackfillMessage[],
  ctx: {
    platform: BackfillPlatform;
    workspaceId: string;
    channelNames: ReadonlyMap<string, string>;
    maxChunkChars?: number;
  },
): BackfillChunk[] {
  const maxChars = ctx.maxChunkChars ?? 4000;
  const groups = new Map<
    string,
    { channelId: string; key: string; heading: string; lines: string[]; tags: Set<string> }
  >();

  for (const { message: m, role, tags } of captured) {
    const channelName = ctx.channelNames.get(m.channel_id) ?? m.channel_id;
    const day = m.timestamp.slice(0, 10);
    const key = m.thread_id ? `t-${m.thread_id}` : `d-${day}`;
    const gk = `${m.channel_id}|${key}`;
    let g = groups.get(gk);
    if (!g) {
      const firstLine = m.text.trim().split(/\r?\n/, 1)[0]?.slice(0, 60) ?? "";
      const heading = m.thread_id
        ? `${channelName}: ${firstLine || "thread"}`
        : `${channelName} on ${day}`;
      g = { channelId: m.channel_id, key, heading, lines: [], tags: new Set() };
      groups.set(gk, g);
    }
    const time = m.timestamp.slice(11, 16);
    g.lines.push(`[${day} ${time}] ${ROLE_LABEL[role]}: ${m.text.trim()}`);
    for (const t of tags) g.tags.add(t);
  }

  const chunks: BackfillChunk[] = [];
  const wsSlug = slugifyImportRef(ctx.workspaceId, "ws");
  for (const g of groups.values()) {
    const baseRef = `platform:${ctx.platform}:${wsSlug}:${slugifyImportRef(g.channelId, "ch")}:${slugifyImportRef(g.key, "k")}`;
    const parts: string[] = [];
    let current = "";
    for (const line of g.lines) {
      const clipped = line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
      if (current && current.length + clipped.length + 1 > maxChars) {
        parts.push(current);
        current = clipped;
      } else {
        current = current ? `${current}\n${clipped}` : clipped;
      }
    }
    if (current) parts.push(current);
    parts.forEach((content, i) => {
      chunks.push({
        heading: parts.length > 1 ? `${g.heading} (part ${i + 1})` : g.heading,
        sectionSlug: slugifyImportRef(`${g.channelId}-${g.key}-${i + 1}`),
        content,
        externalRefId: parts.length > 1 ? `${baseRef}:p${i + 1}` : baseRef,
        channelId: g.channelId,
        tags: [...g.tags],
      });
    });
  }
  return chunks;
}

/** Builds the backfill source for a platform from decrypted credentials. */
export function createBackfillSource(
  platform: BackfillPlatform,
  creds: { botToken?: string | null; apiToken?: string | null; workspaceId: string },
  http: HttpOpts & { apiBaseUrl?: string } = {},
): PlatformBackfillSource {
  if (platform === "slack") {
    if (!creds.botToken) throw new BackfillSourceError("Slack bot token is missing");
    return new SlackBackfillSource({ botToken: creds.botToken, ...http });
  }
  if (platform === "discord") {
    if (!creds.botToken) throw new BackfillSourceError("Discord bot token is missing");
    return new DiscordBackfillSource({
      botToken: creds.botToken,
      guildId: creds.workspaceId,
      ...http,
    });
  }
  if (!creds.apiToken) throw new BackfillSourceError("ClickUp API token is missing");
  return new ClickUpBackfillSource({
    apiToken: creds.apiToken,
    workspaceId: creds.workspaceId,
    ...http,
  });
}
