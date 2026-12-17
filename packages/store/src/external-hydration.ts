/**
 * LFC-4 external hydration bridge (ADR-0006 D4): store side of the optional
 * federation proxy. Resolves which projected cards zgres may fetch upstream,
 * holds each source's federation config, and writes the hash-chained
 * `lfc:external_hydration` audit row. Upstream text is never stored here.
 */
import type { Db } from "./tx.ts";

export interface FederationConfig {
  federation_url: string | null;
  federation_tool: string;
  federation_secret_name: string | null;
  federation_timeout_ms: number;
  federation_enabled: boolean;
  federation_egress_consent: boolean;
  federation_consent_recorded_by: string | null;
  federation_consent_recorded_at: string | null;
}

export type FederationRefusal =
  | "missing"
  | "not_projected"
  | "federation_disabled"
  | "no_endpoint"
  | "egress_consent_required";

export interface FederationTarget {
  note_id: string;
  external_ref_id: string | null;
  source_uri: string | null;
  source_id: string;
  system: string;
  graph_id: string;
  node_id: string;
  kind: string | null;
  config: FederationConfig;
}

export interface ResolvedFederationTargets {
  targets: FederationTarget[];
  refused: { note_id: string; reason: FederationRefusal }[];
}

interface TargetRow extends FederationConfig {
  note_id: string;
  external_ref_id: string | null;
  source_uri: string | null;
  source_id: string | null;
  system: string | null;
  graph_id: string | null;
  node_id: string | null;
  kind: string | null;
  src_id: string | null;
  is_local: boolean | null;
}

/**
 * Maps note ids (caller's tenant, active notes, via RLS) to their projection
 * source and its federation config. Only projected process cards whose source
 * has federation enabled (and consent, for hosted endpoints) are targets; every
 * other id comes back in `refused` with a reason, before any network call.
 */
export async function resolveFederationTargets(
  db: Db,
  noteIds: readonly string[],
): Promise<ResolvedFederationTargets> {
  const ids = [...new Set(noteIds.map((i) => i.toLowerCase()))];
  if (ids.length === 0) return { targets: [], refused: [] };
  const { rows } = await db.query<TargetRow>(
    `SELECT n.id AS note_id, n.external_ref_id, n.source_uri,
            n.metadata->'lfc'->>'source_id' AS source_id,
            n.metadata->'lfc'->>'system' AS system,
            n.metadata->'lfc'->>'graph_id' AS graph_id,
            n.metadata->'lfc'->>'node_id' AS node_id,
            n.metadata->'lfc'->>'kind' AS kind,
            s.id AS src_id, s.federation_url, s.federation_tool, s.federation_secret_name,
            s.federation_timeout_ms, s.federation_enabled, s.federation_egress_consent,
            s.federation_consent_recorded_by, s.federation_consent_recorded_at,
            zg_is_local_endpoint(s.federation_url) AS is_local
       FROM atomic_notes n
       LEFT JOIN external_graph_sources s
         ON s.id::text = n.metadata->'lfc'->>'source_id'
        AND s.tenant_id = n.tenant_id
      WHERE n.id = ANY($1::uuid[])
        AND n.status = 'active'
        AND n.tenant_id = zg_current_tenant()`,
    [ids],
  );
  const byId = new Map(rows.map((r) => [String(r.note_id).toLowerCase(), r]));
  const out: ResolvedFederationTargets = { targets: [], refused: [] };
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) {
      out.refused.push({ note_id: id, reason: "missing" });
      continue;
    }
    if (!r.src_id || !r.node_id || !r.graph_id || !r.system) {
      out.refused.push({ note_id: id, reason: "not_projected" });
      continue;
    }
    if (!r.federation_url) {
      out.refused.push({ note_id: id, reason: "no_endpoint" });
      continue;
    }
    if (!r.federation_enabled) {
      out.refused.push({ note_id: id, reason: "federation_disabled" });
      continue;
    }
    // The table trigger already refuses enabling without consent; re-checked
    // here so a row edited outside the trigger can never cause egress.
    if (!r.is_local && !r.federation_egress_consent) {
      out.refused.push({ note_id: id, reason: "egress_consent_required" });
      continue;
    }
    out.targets.push({
      note_id: id,
      external_ref_id: r.external_ref_id,
      source_uri: r.source_uri,
      source_id: String(r.src_id),
      system: r.system,
      graph_id: r.graph_id,
      node_id: r.node_id,
      kind: r.kind,
      config: {
        federation_url: r.federation_url,
        federation_tool: r.federation_tool,
        federation_secret_name: r.federation_secret_name,
        federation_timeout_ms: Number(r.federation_timeout_ms),
        federation_enabled: r.federation_enabled,
        federation_egress_consent: r.federation_egress_consent,
        federation_consent_recorded_by: r.federation_consent_recorded_by,
        federation_consent_recorded_at: r.federation_consent_recorded_at,
      },
    });
  }
  return out;
}

export interface FederationConfigInput {
  url?: string | null;
  tool?: string;
  secret_name?: string | null;
  timeout_ms?: number;
  enabled?: boolean;
  /** true records consent as the current actor; false withdraws it. */
  external_egress_consent?: boolean;
}

export class FederationConfigError extends Error {
  override name = "FederationConfigError";
  readonly code: "not_found" | "invalid";
  constructor(code: "not_found" | "invalid", message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Updates one source's federation config. The table trigger enforces https
 * (or a local endpoint), consent before enabling a hosted endpoint, and audits
 * the change as `lfc:federation_config`.
 */
export async function setFederationConfig(
  db: Db,
  sourceId: string,
  input: FederationConfigInput,
): Promise<FederationConfig & { id: string }> {
  const sets: string[] = [];
  const args: unknown[] = [sourceId];
  const put = (col: string, v: unknown) => {
    args.push(v);
    sets.push(`${col} = $${args.length}`);
  };
  if (input.url !== undefined) put("federation_url", input.url);
  if (input.tool !== undefined) put("federation_tool", input.tool);
  if (input.secret_name !== undefined) put("federation_secret_name", input.secret_name);
  if (input.timeout_ms !== undefined) put("federation_timeout_ms", input.timeout_ms);
  if (input.enabled !== undefined) put("federation_enabled", input.enabled);
  if (input.external_egress_consent !== undefined) {
    put("federation_egress_consent", input.external_egress_consent);
    sets.push(
      input.external_egress_consent
        ? "federation_consent_recorded_by = zg_current_actor(), federation_consent_recorded_at = clock_timestamp()"
        : "federation_consent_recorded_by = NULL, federation_consent_recorded_at = NULL",
    );
  }
  if (sets.length === 0) throw new FederationConfigError("invalid", "nothing to change");
  sets.push("updated_at = clock_timestamp()");
  const { rows } = await db.query<FederationConfig & { id: string }>(
    `UPDATE external_graph_sources SET ${sets.join(", ")}
      WHERE id = $1::uuid AND tenant_id = zg_current_tenant()
      RETURNING id, federation_url, federation_tool, federation_secret_name, federation_timeout_ms,
                federation_enabled, federation_egress_consent, federation_consent_recorded_by,
                federation_consent_recorded_at`,
    args,
  );
  const row = rows[0];
  if (!row) throw new FederationConfigError("not_found", "projection source not found");
  return row;
}

export interface ExternalHydrationAuditNode {
  note_id: string;
  node_id: string;
  external_ref_id: string | null;
  status: "ok" | "error" | "blocked";
  error?: string;
  bytes: number;
  estimated_tokens: number;
  truncated: boolean;
}

/**
 * One hash-chained `lfc:external_hydration` row per upstream source called.
 * Records who fetched which nodes from where and what the gate did, never
 * the fetched text. `requires_review` when Tier 0 blocked or redacted.
 */
export async function recordExternalHydrationAudit(
  db: Db,
  entry: {
    hydration_id: string;
    source_id: string;
    system: string;
    graph_id: string;
    host: string;
    tool: string;
    trigger: "explicit" | "recall";
    reasons: readonly string[];
    outcome: string;
    violations: readonly { rule: string; tier: number; action: string; count: number }[];
    nodes: readonly ExternalHydrationAuditNode[];
  },
): Promise<string> {
  const flagged = entry.violations.some((v) => v.tier === 0);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO governance_audit_log (action, target_table, target_id, new_state, reason, requires_review)
     VALUES ('lfc:external_hydration', 'external_graph_sources', $1::uuid, $2::jsonb, $3, $4)
     RETURNING id`,
    [
      entry.source_id,
      JSON.stringify({
        hydration_id: entry.hydration_id,
        system: entry.system,
        graph_id: entry.graph_id,
        host: entry.host,
        tool: entry.tool,
        trigger: entry.trigger,
        reasons: entry.reasons,
        outcome: entry.outcome,
        upstream_calls: entry.nodes.length,
        violations: entry.violations.map(({ rule, tier, action, count }) => ({
          rule,
          tier,
          action,
          count,
        })),
        nodes: entry.nodes,
      }),
      `fetched ${entry.nodes.length} node(s) from ${entry.system}/${entry.graph_id} via ${entry.host}`,
      flagged,
    ],
  );
  return String(rows[0]?.id);
}
