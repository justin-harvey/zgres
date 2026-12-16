/**
 * Layer 1 ClickUp workflow artifact adapter (doc 06 §9; ADR-0003 D1, D7).
 *
 * - HMAC-SHA256 webhook signature verification via `X-Signature`
 * - Inbound webhook normalization:
 *   - `taskCommentPosted` -> Flow A passive capture tagged with List/Folder & custom fields
 *   - `taskCreated` / `taskStatusUpdated` (`Blocked` | `Needs Founder`) -> Flow B/C preflight or escalation
 *   - `taskStatusUpdated` (`Review -> Rework`) -> Flow D `workflow_friction_events` prep
 * - Outbound dispatch: posts cited rules / escalation rulings to ClickUp task threads
 * - Docs API client: polls updated ClickUp Docs and optionally posts inline drift comments
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type AdapterHttpRequest,
  type ArtifactContext,
  ChannelEvent,
  type ChannelOutboundAction,
  type IChannelAdapter,
  type OutboundDelivery,
  SME_ROLES,
  type SmeRole,
} from "../contracts.ts";
import { formatCitationsMarkdown, getHeader } from "./common.ts";

export interface ClickUpAdapterConfig {
  /** ClickUp webhook signing secret for `X-Signature` HMAC-SHA256 verification. */
  webhookSecret: string;
  /** ClickUp API token (`Authorization: <token>`). */
  apiToken: string;
  /** Default ClickUp workspace/team ID for Docs API calls. */
  workspaceId?: string;
  /** Default tenant UUID when workspaceTenantMap does not match. */
  tenantId?: string;
  /** Optional workspace/team ID -> tenant UUID mapping. */
  workspaceTenantMap?: Record<string, string>;
  /** Override ClickUp API base URL (defaults to https://api.clickup.com/api). */
  apiBaseUrl?: string;
  /** Injectable fetch implementation for tests. */
  fetch?: typeof fetch;
  /** Injectable clock in epoch ms for deterministic tests. */
  now?: () => number;
}

export interface ClickUpDocSummary {
  id: string;
  name: string;
  date_updated: number;
  parent?: { id?: string; name?: string } | null;
}

export interface ClickUpDocPage {
  id: string;
  doc_id: string;
  name: string;
  content: string;
  date_updated: number;
}

const VALID_ROLES = new Set<string>(SME_ROLES);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

/** Normalizes ClickUp custom fields (array of `{name, value}` or record) to a plain object. */
export function extractClickUpCustomFields(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {};
    for (const item of raw) {
      const rec = asRecord(item);
      const name = firstString(rec.name, rec.id);
      if (!name) continue;
      if (rec.value !== undefined && rec.value !== null && rec.value !== "") {
        out[name] = rec.value;
      }
    }
    return out;
  }
  if (typeof raw === "object") {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

/** Extracts normalized priority string from ClickUp task payload. */
function extractClickUpPriority(
  task: Record<string, unknown>,
  body: Record<string, unknown>,
): string | null {
  const taskPrio = task.priority;
  if (typeof taskPrio === "string" && taskPrio.trim()) return taskPrio.trim();
  const taskPrioRec = asRecord(taskPrio);
  const nested = firstString(taskPrioRec.priority, taskPrioRec.id, body.priority);
  return nested ?? null;
}

/** Extracts severity from custom fields or top-level payload. */
function extractClickUpSeverity(
  customFields: Record<string, unknown>,
  body: Record<string, unknown>,
): string | null {
  for (const [k, v] of Object.entries(customFields)) {
    if (k.trim().toLowerCase() === "severity" && (typeof v === "string" || typeof v === "number")) {
      const s = String(v).trim();
      if (s) return s;
    }
  }
  return firstString(body.severity) ?? null;
}

/** Returns true if a ClickUp status should trigger zero-prompt preflight / escalation. */
export function isClickUpEscalationStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const norm = status.trim().toLowerCase().replace(/[_-]+/g, " ");
  return norm === "blocked" || norm === "needs founder" || norm === "need founder";
}

/** Returns true if a status transition represents a Review -> Rework friction loop. */
export function isClickUpReviewReworkTransition(
  statusFrom: string | null | undefined,
  statusTo: string | null | undefined,
): boolean {
  if (!statusFrom || !statusTo) return false;
  const from = statusFrom.trim().toLowerCase().replace(/[_-]+/g, " ");
  const to = statusTo.trim().toLowerCase().replace(/[_-]+/g, " ");
  const isReview = from === "review" || from === "in review" || from.endsWith(" review");
  const isRework =
    to === "rework" || to === "in rework" || to === "changes requested" || to === "needs rework";
  return isReview && isRework;
}

function buildListOrFolder(task: Record<string, unknown>, body: Record<string, unknown>): string {
  const explicit = firstString(body.list_or_folder);
  if (explicit) return explicit;
  const folder = firstString(asRecord(task.folder).name, asRecord(body.folder).name);
  const list = firstString(asRecord(task.list).name, asRecord(body.list).name);
  if (folder && list && folder.toLowerCase() !== "hidden") {
    return `${folder}/${list}`;
  }
  return list ?? folder ?? "clickup";
}

function extractTaskIdFromAction(action: ChannelOutboundAction): string {
  const raw = action.thread_id || action.channel_id;
  return raw.replace(/^task:/i, "").trim();
}

export class ClickUpAdapter implements IChannelAdapter {
  readonly platform = "clickup" as const;
  private readonly config: ClickUpAdapterConfig;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  constructor(config: ClickUpAdapterConfig) {
    this.config = config;
    this.apiBaseUrl = (config.apiBaseUrl ?? "https://api.clickup.com/api").replace(/\/+$/, "");
    this.fetchImpl = config.fetch ?? fetch;
    this.nowMs = config.now ?? (() => Date.now());
  }

  async verifySignature(req: AdapterHttpRequest): Promise<boolean> {
    const signature = getHeader(req.headers, "x-signature");
    if (!signature || !/^[0-9a-f]{64}$/i.test(signature.trim())) return false;

    const expectedHex = createHmac("sha256", this.config.webhookSecret)
      .update(req.rawBody)
      .digest("hex");
    const providedBuf = Buffer.from(signature.trim().toLowerCase(), "hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    if (providedBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedBuf);
  }

  private resolveTenantId(req: AdapterHttpRequest, body: Record<string, unknown>): string {
    const headerTenant = getHeader(req.headers, "x-zgres-tenant-id");
    const workspaceId = firstString(body.team_id, body.workspace_id, this.config.workspaceId);
    const mapped = workspaceId ? this.config.workspaceTenantMap?.[workspaceId] : undefined;
    const tenantId = firstString(headerTenant, mapped, body.tenant_id, this.config.tenantId);
    if (!tenantId) {
      throw new Error("Unable to resolve tenant_id for ClickUp event");
    }
    return tenantId;
  }

  async normalizeInbound(req: AdapterHttpRequest): Promise<ChannelEvent> {
    let body = asRecord(req.body);
    if (Object.keys(body).length === 0 && req.rawBody) {
      body = asRecord(JSON.parse(req.rawBody));
    }

    const tenantId = this.resolveTenantId(req, body);
    const eventName = firstString(body.event) ?? "taskCommentPosted";
    const historyItems = asArray(body.history_items).map(asRecord);
    const primaryHistory = historyItems[0] ?? {};
    const task = asRecord(body.task);

    const taskId = firstString(body.task_id, task.id, primaryHistory.task_id) ?? "unknown-task";
    const listOrFolder = buildListOrFolder(task, body);
    const customFields = extractClickUpCustomFields(task.custom_fields ?? body.custom_fields);
    const priority = extractClickUpPriority(task, body);
    const severity = extractClickUpSeverity(customFields, body);

    const roleRaw = firstString(body.resolved_role);
    const resolvedRole: SmeRole =
      roleRaw && VALID_ROLES.has(roleRaw) ? (roleRaw as SmeRole) : "employee";

    const rawDate = firstString(primaryHistory.date, body.timestamp);
    const timestamp =
      rawDate && /^\d+$/.test(rawDate)
        ? new Date(Number(rawDate)).toISOString()
        : rawDate && !Number.isNaN(Date.parse(rawDate))
          ? new Date(rawDate).toISOString()
          : new Date(this.nowMs()).toISOString();

    if (eventName === "taskCommentPosted") {
      const comment = asRecord(primaryHistory.comment ?? body.comment);
      const commentText = firstString(comment.text_content, comment.comment_text, body.text) ?? "";
      const commentId =
        firstString(comment.id, primaryHistory.id, body.event_id) ?? `${taskId}-${this.nowMs()}`;
      const user = asRecord(primaryHistory.user ?? comment.user ?? body.user);
      const userId = firstString(user.id, user.username, body.platform_user_id) ?? "unknown";

      const artifactContext: ArtifactContext = {
        artifact_type: "ticket",
        external_id: taskId,
        list_or_folder: listOrFolder,
        status_from: null,
        status_to: firstString(asRecord(task.status).status) ?? null,
        priority,
        severity,
        custom_fields: customFields,
        content_hash: null,
      };

      return ChannelEvent.parse({
        event_id: firstString(body.event_id) ?? `clickup:comment:${commentId}`,
        tenant_id: tenantId,
        platform: "clickup",
        channel_id: `task:${taskId}`,
        thread_id: taskId,
        platform_user_id: userId,
        resolved_role: resolvedRole,
        event_type: "passive_message",
        text: commentText,
        timestamp,
        artifact_context: artifactContext,
        raw_metadata: {
          clickup_event: eventName,
          webhook_id: body.webhook_id ?? null,
          task_id: taskId,
          comment_id: commentId,
        },
      });
    }

    if (eventName === "taskCreated") {
      const user = asRecord(primaryHistory.user ?? task.creator ?? body.user);
      const userId = firstString(user.id, user.username, body.platform_user_id) ?? "unknown";
      const taskName = firstString(task.name, body.task_name) ?? "";
      const taskDesc = firstString(task.description, task.text_content, body.text) ?? "";
      const queryText = [taskName, taskDesc].filter(Boolean).join("\n").trim() || `Task ${taskId}`;
      const statusTo = firstString(asRecord(task.status).status, body.status_to) ?? "open";
      const eventId = firstString(body.event_id, primaryHistory.id) ?? `clickup:created:${taskId}`;

      const artifactContext: ArtifactContext = {
        artifact_type: "ticket",
        external_id: taskId,
        list_or_folder: listOrFolder,
        status_from: null,
        status_to: statusTo,
        priority,
        severity,
        custom_fields: customFields,
        content_hash: null,
      };

      return ChannelEvent.parse({
        event_id: eventId,
        tenant_id: tenantId,
        platform: "clickup",
        channel_id: `task:${taskId}`,
        thread_id: taskId,
        platform_user_id: userId,
        resolved_role: resolvedRole,
        event_type: "direct_query",
        text: queryText,
        timestamp,
        artifact_context: artifactContext,
        raw_metadata: {
          clickup_event: eventName,
          webhook_id: body.webhook_id ?? null,
          task_id: taskId,
          trigger: "task_created_preflight",
        },
      });
    }

    if (eventName === "taskStatusUpdated") {
      const statusItem = historyItems.find((item) => item.field === "status") ?? primaryHistory;
      const before = asRecord(statusItem.before);
      const after = asRecord(statusItem.after);
      const statusFrom = firstString(before.status, statusItem.before, body.status_from) ?? null;
      const statusTo =
        firstString(after.status, statusItem.after, asRecord(task.status).status, body.status_to) ??
        null;
      const user = asRecord(statusItem.user ?? primaryHistory.user ?? body.user);
      const userId = firstString(user.id, user.username, body.platform_user_id) ?? "unknown";
      const taskName = firstString(task.name, body.task_name) ?? "";
      const taskDesc = firstString(task.description, task.text_content, body.text) ?? "";
      const eventId =
        firstString(body.event_id, statusItem.id) ??
        `clickup:status:${taskId}:${statusFrom ?? "none"}->${statusTo ?? "none"}`;

      const artifactContext: ArtifactContext = {
        artifact_type: "ticket",
        external_id: taskId,
        list_or_folder: listOrFolder,
        status_from: statusFrom,
        status_to: statusTo,
        priority,
        severity,
        custom_fields: customFields,
        content_hash: null,
      };

      if (isClickUpEscalationStatus(statusTo)) {
        const queryText =
          [taskName, taskDesc].filter(Boolean).join("\n").trim() ||
          `Task ${taskId} moved to ${statusTo}`;
        return ChannelEvent.parse({
          event_id: eventId,
          tenant_id: tenantId,
          platform: "clickup",
          channel_id: `task:${taskId}`,
          thread_id: taskId,
          platform_user_id: userId,
          resolved_role: resolvedRole,
          event_type: "direct_query",
          text: queryText,
          timestamp,
          artifact_context: artifactContext,
          raw_metadata: {
            clickup_event: eventName,
            webhook_id: body.webhook_id ?? null,
            task_id: taskId,
            trigger: "status_preflight",
            status_from: statusFrom,
            status_to: statusTo,
          },
        });
      }

      if (isClickUpReviewReworkTransition(statusFrom, statusTo)) {
        return ChannelEvent.parse({
          event_id: eventId,
          tenant_id: tenantId,
          platform: "clickup",
          channel_id: `task:${taskId}`,
          thread_id: taskId,
          platform_user_id: userId,
          resolved_role: resolvedRole,
          event_type: "passive_message",
          text: [taskName, `Status moved from ${statusFrom} to ${statusTo}`]
            .filter(Boolean)
            .join(": "),
          timestamp,
          artifact_context: artifactContext,
          raw_metadata: {
            clickup_event: eventName,
            webhook_id: body.webhook_id ?? null,
            task_id: taskId,
            workflow_friction: {
              friction_type: "review_rework_loop",
              status_from: statusFrom,
              status_to: statusTo,
              task_id: taskId,
              task_name: taskName || null,
              list_or_folder: listOrFolder,
            },
          },
        });
      }

      return ChannelEvent.parse({
        event_id: eventId,
        tenant_id: tenantId,
        platform: "clickup",
        channel_id: `task:${taskId}`,
        thread_id: taskId,
        platform_user_id: userId,
        resolved_role: resolvedRole,
        event_type: "passive_message",
        text: `Status updated from ${statusFrom ?? "unknown"} to ${statusTo ?? "unknown"}`,
        timestamp,
        artifact_context: artifactContext,
        raw_metadata: {
          clickup_event: eventName,
          webhook_id: body.webhook_id ?? null,
          task_id: taskId,
          ignored_status_transition: true,
          status_from: statusFrom,
          status_to: statusTo,
        },
      });
    }

    throw new Error(`Unsupported ClickUp webhook event: ${eventName}`);
  }

  async dispatchOutbound(action: ChannelOutboundAction): Promise<OutboundDelivery> {
    const taskId = extractTaskIdFromAction(action);
    if (!taskId) {
      throw new Error("ClickUp outbound action requires thread_id or channel_id with task id");
    }

    const commentText = `${action.body_markdown}${formatCitationsMarkdown(action.citations)}`;
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/v2/task/${encodeURIComponent(taskId)}/comment`,
      {
        method: "POST",
        headers: {
          Authorization: this.config.apiToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          comment_text: commentText,
          notify_all: false,
        }),
      },
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`ClickUp comment post failed (${res.status}): ${errText}`);
    }

    const data = asRecord(await res.json().catch(() => ({})));
    return {
      delivery_id: firstString(data.id, data.hist_id) ?? `clickup:${taskId}:${this.nowMs()}`,
      timestamp: new Date(this.nowMs()),
    };
  }

  /** Polls ClickUp Docs API v3 for docs updated after `sinceDateUpdatedMs`. */
  async listUpdatedDocs(
    workspaceId = this.config.workspaceId,
    sinceDateUpdatedMs = 0,
  ): Promise<ClickUpDocSummary[]> {
    if (!workspaceId) {
      throw new Error("ClickUp workspaceId is required to list docs");
    }
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/v3/workspaces/${encodeURIComponent(workspaceId)}/docs`,
      {
        method: "GET",
        headers: { Authorization: this.config.apiToken },
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`ClickUp list docs failed (${res.status}): ${errText}`);
    }
    const data = asRecord(await res.json());
    const docs = asArray(data.docs).map((raw) => {
      const d = asRecord(raw);
      return {
        id: firstString(d.id) ?? "",
        name: firstString(d.name) ?? "Untitled Doc",
        date_updated: Number(d.date_updated ?? 0),
        parent: d.parent ? (asRecord(d.parent) as { id?: string; name?: string }) : null,
      } satisfies ClickUpDocSummary;
    });
    return docs.filter((d) => d.id && d.date_updated > sinceDateUpdatedMs);
  }

  /** Fetches all pages for a ClickUp Doc (Docs API v3). */
  async getDocPages(
    docId: string,
    workspaceId = this.config.workspaceId,
  ): Promise<ClickUpDocPage[]> {
    if (!workspaceId) {
      throw new Error("ClickUp workspaceId is required to fetch doc pages");
    }
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/v3/workspaces/${encodeURIComponent(workspaceId)}/docs/${encodeURIComponent(docId)}/pages`,
      {
        method: "GET",
        headers: { Authorization: this.config.apiToken },
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`ClickUp get doc pages failed (${res.status}): ${errText}`);
    }
    const raw = await res.json();
    const pagesRaw = Array.isArray(raw) ? raw : asArray(asRecord(raw).pages);
    return pagesRaw
      .map((item) => {
        const p = asRecord(item);
        return {
          id: firstString(p.id) ?? "",
          doc_id: docId,
          name: firstString(p.name) ?? "Untitled Page",
          content: typeof p.content === "string" ? p.content : "",
          date_updated: Number(p.date_updated ?? 0),
        } satisfies ClickUpDocPage;
      })
      .filter((p) => p.id);
  }

  /**
   * Optionally posts an inline proposed-change comment on an outdated ClickUp Doc
   * page when Flow D detects SOP drift (doc 06 §9.4).
   */
  async postDocInlineComment(
    docId: string,
    pageId: string,
    commentText: string,
    workspaceId = this.config.workspaceId,
  ): Promise<OutboundDelivery> {
    if (!workspaceId) {
      throw new Error("ClickUp workspaceId is required to post doc comments");
    }
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/v3/workspaces/${encodeURIComponent(workspaceId)}/docs/${encodeURIComponent(docId)}/pages/${encodeURIComponent(pageId)}/comments`,
      {
        method: "POST",
        headers: {
          Authorization: this.config.apiToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ comment_text: commentText }),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`ClickUp doc comment post failed (${res.status}): ${errText}`);
    }
    const data = asRecord(await res.json().catch(() => ({})));
    return {
      delivery_id: firstString(data.id) ?? `clickup:doc-comment:${docId}:${pageId}:${this.nowMs()}`,
      timestamp: new Date(this.nowMs()),
    };
  }
}
