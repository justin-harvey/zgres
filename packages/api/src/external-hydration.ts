/**
 * LFC-4 governed MCP federation proxy (ADR-0006 D4 mode 2). zgres fetches up
 * to two targeted high-fidelity upstream nodes on the caller's behalf, from
 * the MCP endpoint configured on the card's projection source:
 *
 *   * only projected process cards of the caller's tenant (RLS) are targets;
 *   * federation must be enabled on the source, with recorded egress consent
 *     for any non-local endpoint (migration 0031 trigger, re-checked here);
 *   * the endpoint host must be on ZG_FEDERATION_ALLOWED_HOSTS (empty = off),
 *     https unless local, no credentials in the URL, no redirects, bounded time;
 *   * upstream text is untrusted: control characters stripped, capped, then run
 *     through the Tier 0 output gate (masking / blocking) before it is returned;
 *   * nothing upstream is stored; each source called gets one hash-chained
 *     `lfc:external_hydration` audit row (ids, host, outcome, no text).
 */
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  type GateOutcome,
  type GateRule,
  gateOutcome,
  type HydratableNote,
  MAX_EXTERNAL_TARGETS,
  maskTier0Text,
  type PackedHydratedNote,
  packHydratedNotes,
  type Violation,
} from "@zgres/core";
import { isLocalEscalationEndpoint } from "@zgres/llm";
import {
  type ExternalHydrationAuditNode,
  type FederationRefusal,
  type FederationTarget,
  loadGateRules,
  recordContextEfficiency,
  recordExternalHydrationAudit,
  resolveFederationTargets,
  resolveTenantSecret,
} from "@zgres/store";
import type { Caller } from "./auth.ts";
import type { ServerDeps } from "./server.ts";

/** Raw upstream text kept per node before masking and packing. */
export const MAX_UPSTREAM_NODE_CHARS = 64 * 1024;

export type ExternalHydrateDeps = Pick<
  ServerDeps,
  | "tx"
  | "dbRole"
  | "readOnly"
  | "secretsMasterKey"
  | "federationAllowedHosts"
  | "federationFetch"
  | "federationCallHook"
>;

export interface ExternalHydrateInput {
  note_ids: readonly string[];
  token_budget: number;
  /** Why the fetch happens; recorded in the audit row. */
  reasons?: readonly string[];
  trigger?: "explicit" | "recall";
}

export type ExternalNodeStatus = "ok" | "error" | "blocked" | "refused";

export interface ExternalHydratedNode {
  note_id: string;
  external_ref_id: string | null;
  source_uri: string | null;
  status: ExternalNodeStatus;
  /** Refusal or error code; no upstream detail. */
  reason?: FederationRefusal | "host_not_allowed" | "over_limit" | "upstream_error" | "read_only";
  content: string | null;
  estimated_tokens: number;
  truncated: boolean;
}

export interface ExternalHydrateResponse {
  nodes: ExternalHydratedNode[];
  /** Upstream MCP tool calls actually made. */
  upstream_calls: number;
  omitted_note_ids: string[];
  estimated_tokens: number;
  governance: {
    post_check: GateOutcome;
    tier_0_conflicts: number;
    violations: { rule: string; tier: number; action: string; count: number }[];
    audit_ids: string[];
    audit?: "failed";
  };
}

/** Parses ZG_FEDERATION_ALLOWED_HOSTS. No defaults: empty means federation is off. */
export function parseAllowedFederationHosts(env?: string | null): string[] {
  return [
    ...new Set(
      (env ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/** Checks an endpoint against the allow-list; returns the host or null when refused. */
export function federationHostAllowed(url: string, allowed: readonly string[]): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalEscalationEndpoint(url)))
    return null;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return allowed.includes(host) ? host : null;
}

// Strips C0/C1 controls except tab and newline.
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Normalises untrusted upstream text: no control characters, bounded length. */
export function sanitizeUpstreamText(text: string): { text: string; cut: boolean } {
  const clean = text.replace(/\r\n?/g, "\n").replace(CONTROL_RE, "");
  if (clean.length <= MAX_UPSTREAM_NODE_CHARS) return { text: clean, cut: false };
  return { text: clean.slice(0, MAX_UPSTREAM_NODE_CHARS), cut: true };
}

/** Calls one upstream MCP tool and returns its text content. Throws on failure. */
export async function callUpstreamNode(opts: {
  url: string;
  tool: string;
  graphId: string;
  nodeId: string;
  bearer?: string | null;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const baseFetch = opts.fetchImpl ?? fetch;
  const guardedFetch: typeof fetch = (input, init) =>
    baseFetch(input, { ...init, redirect: "error" });
  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    fetch: guardedFetch,
    ...(opts.bearer
      ? { requestInit: { headers: { authorization: `Bearer ${opts.bearer}` } } }
      : {}),
  });
  const client = new Client({ name: "zettel-gres-federation", version: "0.1.0" });
  const signal = AbortSignal.timeout(opts.timeoutMs);
  try {
    await client.connect(transport, { signal, timeout: opts.timeoutMs });
    const res = await client.callTool(
      { name: opts.tool, arguments: { graph_id: opts.graphId, node_id: opts.nodeId } },
      { signal, timeout: opts.timeoutMs },
    );
    if (res.isError) throw new Error("upstream tool reported an error");
    const parts = Array.isArray(res.content) ? res.content : [];
    const text = parts
      .filter((p): p is { type: "text"; text: string } => p?.type === "text")
      .map((p) => p.text)
      .join("\n");
    if (!text.trim()) throw new Error("upstream returned no text");
    return text;
  } finally {
    await client.close().catch(() => {});
  }
}

function mergeViolations(into: Map<string, Violation>, vs: readonly Violation[]) {
  for (const v of vs) {
    const key = `${v.rule}:${v.action}`;
    const cur = into.get(key);
    if (cur) cur.count += v.count;
    else into.set(key, { ...v });
  }
}

/**
 * Fetches up to MAX_EXTERNAL_TARGETS upstream nodes for the given projected
 * cards. Shared by POST /v1/memories/hydrate-external, tool_memory_hydrate_external
 * and recall's `external_hydration: "federate"`.
 */
export async function runExternalHydrate(
  deps: ExternalHydrateDeps,
  caller: Caller,
  input: ExternalHydrateInput,
  log: { error(obj: unknown, msg: string): void },
): Promise<ExternalHydrateResponse> {
  const ids = [...new Set(input.note_ids.map((i) => i.toLowerCase()))];
  const empty = (nodes: ExternalHydratedNode[]): ExternalHydrateResponse => ({
    nodes,
    upstream_calls: 0,
    omitted_note_ids: [],
    estimated_tokens: 0,
    governance: { post_check: "passed", tier_0_conflicts: 0, violations: [], audit_ids: [] },
  });
  const refusedNode = (
    note_id: string,
    reason: ExternalHydratedNode["reason"],
  ): ExternalHydratedNode => ({
    note_id,
    external_ref_id: null,
    source_uri: null,
    status: "refused",
    reason,
    content: null,
    estimated_tokens: 0,
    truncated: false,
  });

  // The public demo never makes outbound calls on a visitor's behalf.
  if (deps.readOnly) return empty(ids.map((id) => refusedNode(id, "read_only")));

  const allowed = deps.federationAllowedHosts
    ? [...deps.federationAllowedHosts].map((h) => h.toLowerCase())
    : parseAllowedFederationHosts(process.env.ZG_FEDERATION_ALLOWED_HOSTS);
  const txCtx = { tenant: caller.tenant, actor: caller.actor, role: deps.dbRole };

  const resolved = await deps.tx(txCtx, async (db) => {
    const r = await resolveFederationTargets(db, ids);
    const rules: GateRule[] =
      r.targets.length > 0
        ? await loadGateRules(
            db,
            r.targets.map((t) => t.note_id),
          )
        : [];
    const secrets = new Map<string, string | null>();
    for (const t of r.targets) {
      const name = t.config.federation_secret_name;
      if (name && !secrets.has(name)) {
        secrets.set(name, await resolveTenantSecret(db, name, deps.secretsMasterKey ?? null));
      }
    }
    return { ...r, rules, secrets };
  });

  const nodes = new Map<string, ExternalHydratedNode>();
  for (const r of resolved.refused) nodes.set(r.note_id, refusedNode(r.note_id, r.reason));

  // At most MAX_EXTERNAL_TARGETS upstream calls, in the caller's order.
  const order = ids.filter((id) => resolved.targets.some((t) => t.note_id === id));
  const toCall: FederationTarget[] = [];
  for (const id of order) {
    const t = resolved.targets.find((x) => x.note_id === id) as FederationTarget;
    if (toCall.length >= MAX_EXTERNAL_TARGETS) {
      nodes.set(id, {
        ...refusedNode(id, "over_limit"),
        external_ref_id: t.external_ref_id,
        source_uri: t.source_uri,
      });
      continue;
    }
    if (!federationHostAllowed(t.config.federation_url as string, allowed)) {
      nodes.set(id, {
        ...refusedNode(id, "host_not_allowed"),
        external_ref_id: t.external_ref_id,
        source_uri: t.source_uri,
      });
      continue;
    }
    toCall.push(t);
  }

  // Network calls happen outside any database transaction.
  const violationMap = new Map<string, Violation>();
  let anyBlocked = false;
  const fetched: {
    t: FederationTarget;
    masked: HydratableNote;
    audit: ExternalHydrationAuditNode;
  }[] = [];
  const failed: { t: FederationTarget; audit: ExternalHydrationAuditNode }[] = [];
  await Promise.all(
    toCall.map(async (t) => {
      const url = t.config.federation_url as string;
      deps.federationCallHook?.({ url, tool: t.config.federation_tool, node_id: t.node_id });
      try {
        const raw = await callUpstreamNode({
          url,
          tool: t.config.federation_tool,
          graphId: t.graph_id,
          nodeId: t.node_id,
          bearer: t.config.federation_secret_name
            ? resolved.secrets.get(t.config.federation_secret_name)
            : null,
          timeoutMs: t.config.federation_timeout_ms,
          fetchImpl: deps.federationFetch,
        });
        const clean = sanitizeUpstreamText(raw);
        const res = maskTier0Text(clean.text, resolved.rules);
        mergeViolations(violationMap, res.violations);
        if (res.blocked) anyBlocked = true;
        fetched.push({
          t,
          masked: {
            note_id: t.note_id,
            content: res.text,
            summary: null,
            ring: "exterior",
            effective_tier: 2,
            external_ref_id: t.external_ref_id,
            source_uri: t.source_uri,
            blocked: res.blocked,
          },
          audit: {
            note_id: t.note_id,
            node_id: t.node_id,
            external_ref_id: t.external_ref_id,
            status: res.blocked ? "blocked" : "ok",
            bytes: Buffer.byteLength(raw, "utf8"),
            estimated_tokens: 0,
            truncated: clean.cut,
          },
        });
      } catch (err) {
        log.error(
          { err, host: new URL(url).hostname, node_id: t.node_id },
          "external hydration failed",
        );
        failed.push({
          t,
          audit: {
            note_id: t.note_id,
            node_id: t.node_id,
            external_ref_id: t.external_ref_id,
            status: "error",
            error: "upstream_error",
            bytes: 0,
            estimated_tokens: 0,
            truncated: false,
          },
        });
      }
    }),
  );

  // Keep the caller's order when packing into the token budget.
  fetched.sort((a, b) => order.indexOf(a.t.note_id) - order.indexOf(b.t.note_id));
  const packed = packHydratedNotes(
    fetched.map((f) => f.masked),
    input.token_budget,
  );
  const packedById = new Map<string, PackedHydratedNote>(packed.notes.map((n) => [n.note_id, n]));
  for (const f of fetched) {
    const p = packedById.get(f.t.note_id);
    f.audit.estimated_tokens = p?.estimated_tokens ?? 0;
    f.audit.truncated = f.audit.truncated || Boolean(p?.truncated);
    nodes.set(f.t.note_id, {
      note_id: f.t.note_id,
      external_ref_id: f.t.external_ref_id,
      source_uri: f.t.source_uri,
      status: f.masked.blocked ? "blocked" : "ok",
      content: p ? p.content : null,
      estimated_tokens: p?.estimated_tokens ?? 0,
      truncated: f.audit.truncated,
    });
  }
  for (const f of failed) {
    nodes.set(f.t.note_id, {
      note_id: f.t.note_id,
      external_ref_id: f.t.external_ref_id,
      source_uri: f.t.source_uri,
      status: "error",
      reason: "upstream_error",
      content: null,
      estimated_tokens: 0,
      truncated: false,
    });
  }

  const violations = [...violationMap.values()];
  const outcome = gateOutcome(violations, false, anyBlocked);

  // One audit row per source called (usually one).
  const auditIds: string[] = [];
  let auditFailed = false;
  const bySource = new Map<string, { t: FederationTarget; nodes: ExternalHydrationAuditNode[] }>();
  for (const x of [...fetched, ...failed]) {
    const cur = bySource.get(x.t.source_id) ?? { t: x.t, nodes: [] };
    cur.nodes.push(x.audit);
    bySource.set(x.t.source_id, cur);
  }
  if (bySource.size > 0) {
    const hydrationId = randomUUID();
    try {
      await deps.tx(txCtx, async (db) => {
        for (const { t, nodes: auditNodes } of bySource.values()) {
          auditIds.push(
            await recordExternalHydrationAudit(db, {
              hydration_id: hydrationId,
              source_id: t.source_id,
              system: t.system,
              graph_id: t.graph_id,
              host: new URL(t.config.federation_url as string).hostname,
              tool: t.config.federation_tool,
              trigger: input.trigger ?? "explicit",
              reasons: input.reasons ?? [],
              outcome,
              violations,
              nodes: auditNodes,
            }),
          );
        }
      });
    } catch (err) {
      auditFailed = true;
      log.error({ err }, "external hydration audit failed");
    }
  }

  const response: ExternalHydrateResponse = {
    nodes: ids.map((id) => nodes.get(id) ?? refusedNode(id, "missing")),
    upstream_calls: toCall.length,
    omitted_note_ids: packed.omitted_note_ids,
    estimated_tokens: packed.estimated_tokens,
    governance: {
      post_check: outcome,
      tier_0_conflicts: violations.filter((v) => v.tier === 0).reduce((a, v) => a + v.count, 0),
      violations: violations.map(({ rule, tier, action, count }) => ({
        rule,
        tier,
        action,
        count,
      })),
      audit_ids: auditIds,
      ...(auditFailed ? { audit: "failed" as const } : {}),
    },
  };
  // LFC-5 telemetry: token counts only, best effort (read-only returned above).
  if (toCall.length > 0) {
    try {
      await recordContextEfficiency(deps.tx, txCtx, {
        kind: "hydrate_external",
        delivered_tokens: response.estimated_tokens,
        full_tokens: response.estimated_tokens,
        notes: response.nodes.filter((n) => n.status === "ok").length,
        upstream_calls: toCall.length,
      });
    } catch (err) {
      log.error({ err }, "context efficiency telemetry failed");
    }
  }
  return response;
}
