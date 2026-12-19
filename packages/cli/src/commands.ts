/**
 * zg admin commands (doc 05 §6 Procedures A to C, M6). Each command is one
 * human admin transaction: tenant and actor set LOCAL, the governance
 * override on, and a zg_is_admin() check before anything runs. The SQL
 * functions in migration 0013 hold the rules; this module validates input
 * the database cannot (JavaScript regex syntax, structural predicate names)
 * and shapes the output.
 */
import { compilePattern, type RuleExpression, STRUCTURAL_PREDICATES } from "@zgres/core";
import {
  buildEscalationModel,
  checkModelFamilyConsistency,
  parseAllowedEscalationHosts,
  testEscalationConnection,
  validateEscalationEndpoint,
} from "@zgres/llm";
import {
  checkCredentialStatus,
  createAuditCheckpoint,
  type Db,
  ESCALATION_ENDPOINT_KINDS,
  ESCALATION_MODES,
  type EscalationMode,
  type EscalationPolicyEndpointKind,
  getEscalationShadowReport,
  getEscalationUsageSummary,
  getGovernanceHealth,
  getTenantEscalationPolicy,
  parseSecretsMasterKey,
  recordEscalationTestResult,
  resolveTenantSecret,
  type TxRunner,
  type UpsertEscalationPolicyInput,
  UUID_RE,
  upsertTenantEscalationPolicy,
  verifyAuditWithCheckpoints,
} from "@zgres/store";

export const SYSTEM_TENANT = "00000000-0000-0000-0000-000000000000";
export const ACTOR_RE = /^[A-Za-z0-9._@-]{1,64}$/;

export class CliError extends Error {}

export interface AdminCtx {
  tx: TxRunner;
  actor: string;
  /** SET LOCAL ROLE for the admin session (e.g. zg_admin when the login is a superuser). */
  role?: string;
}

/** One admin transaction for `tenant` (null = no tenant, for chain checks). */
export async function asAdmin<T>(
  a: AdminCtx,
  tenant: string | null,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  if (!ACTOR_RE.test(a.actor)) throw new CliError("--actor must be 1 to 64 of A-Z a-z 0-9 . _ @ -");
  if (tenant !== null && !UUID_RE.test(tenant)) throw new CliError("tenant must be a uuid");
  return a.tx(
    { tenant: tenant?.toLowerCase() ?? null, actor: a.actor, role: a.role, adminOverride: true },
    async (db) => {
      const ok = await db.query<{ ok: boolean }>("SELECT zg_is_admin() AS ok");
      if (!ok.rows[0]?.ok)
        throw new CliError(
          "this login is not a human admin: use a superuser, or a zg_admin member that is not in zg_api or zg_worker",
        );
      return fn(db);
    },
  );
}

/**
 * Checks a rule expression before it reaches the database: the shape the
 * tags CHECK constraint enforces, plus what only the gate can tell (does the
 * regex compile in JavaScript, is the structural predicate one it knows).
 */
export function validateRule(rule: unknown, tier: 0 | 1): RuleExpression {
  if (typeof rule !== "object" || rule === null || Array.isArray(rule))
    throw new CliError("the rule must be a JSON object");
  const r = rule as Record<string, unknown>;
  if (typeof r.version !== "number") throw new CliError("rule.version must be a number");
  const checks =
    tier === 0
      ? ["regex_deny", "sql_invariant", "structural_check"]
      : ["regex_deny", "semantic_veto", "structural_check"];
  if (!checks.includes(String(r.check_type)))
    throw new CliError(`Tier ${tier} rule.check_type must be one of ${checks.join(", ")}`);
  if (!["output", "ingest", "sleep_cycle", "db_write"].includes(String(r.scope)))
    throw new CliError("rule.scope must be output, ingest, sleep_cycle or db_write");
  if (!["veto", "friction"].includes(String(r.severity)))
    throw new CliError("rule.severity must be veto or friction");
  if (tier === 0 && r.severity !== "veto") throw new CliError("Tier 0 rules are vetoes");
  if (typeof r.fallback_instruction !== "string" || !r.fallback_instruction.trim())
    throw new CliError("rule.fallback_instruction is required");
  if (r.check_type === "regex_deny") {
    if (typeof r.pattern !== "string" || !r.pattern)
      throw new CliError("regex_deny needs rule.pattern");
    try {
      compilePattern(r.pattern);
    } catch (err) {
      throw new CliError(
        `rule.pattern does not compile as a JavaScript RegExp: ${(err as Error).message}`,
      );
    }
    if (r.on_match !== undefined && r.on_match !== "mask" && r.on_match !== "block")
      throw new CliError("rule.on_match must be mask or block");
  }
  if (r.check_type === "structural_check" && !STRUCTURAL_PREDICATES.has(String(r.predicate)))
    throw new CliError(
      `structural_check predicate must be one of ${[...STRUCTURAL_PREDICATES].join(", ")}`,
    );
  return r as unknown as RuleExpression;
}

const requireReason = (reason: string | undefined) => {
  if (!reason?.trim()) throw new CliError("--reason is required (it goes in the audit log)");
  return reason.trim();
};

// --- Procedure C: governance audit -----------------------------------------

export interface AuditRow {
  audit_id: string;
  created_at: string;
  actor: string;
  action: string;
  target_table: string;
  target_id: string | null;
  reason: string | null;
  new_state: unknown;
  resolved_by: string | null;
}

export async function auditList(
  a: AdminCtx,
  tenant: string,
  opts: { status?: "open" | "resolved" | "all"; limit?: number } = {},
): Promise<AuditRow[]> {
  const status = opts.status ?? "open";
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<AuditRow>(
      `SELECT a.id::text AS audit_id, a.created_at, a.actor, a.action, a.target_table,
              a.target_id::text, a.reason, a.new_state, r.id::text AS resolved_by
       FROM governance_audit_log a
       LEFT JOIN governance_audit_log r ON r.resolves_audit_id = a.id
       WHERE a.tenant_id = $1 AND a.requires_review
         AND ($2 = 'all' OR ($2 = 'open') = (r.id IS NULL))
       ORDER BY a.id DESC LIMIT $3`,
      [tenant, status, Math.min(Math.max(opts.limit ?? 50, 1), 500)],
    );
    return rows;
  });
}

export async function auditResolve(
  a: AdminCtx,
  tenant: string,
  auditId: string,
  action: string,
  reason: string | undefined,
) {
  if (!/^[0-9]{1,18}$/.test(auditId)) throw new CliError("audit id must be a number");
  if (!["approve_mutation", "reject_mutation", "acknowledge"].includes(action))
    throw new CliError("--action must be approve_mutation, reject_mutation or acknowledge");
  const why = requireReason(reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ id: string; resolves_audit_id: string; action: string }>(
      "SELECT id::text, resolves_audit_id::text, action FROM zg_resolve_audit($1, $2, $3)",
      [auditId, action, why],
    );
    const r = rows[0] as { id: string; resolves_audit_id: string; action: string };
    return {
      resolution_audit_id: r.id,
      resolves_audit_id: r.resolves_audit_id,
      action: r.action,
      reviewer: a.actor,
    };
  });
}

/** Verifies the global audit hash chain and all RFC 9162 Merkle checkpoints. */
export async function auditVerify(a: AdminCtx) {
  const v = await verifyAuditWithCheckpoints(a.tx, { actor: a.actor, role: a.role });
  return {
    intact: v.ok,
    chain_ok: v.chain_ok,
    first_bad_audit_id: v.broken_audit_id,
    rows: v.chain_length,
    checkpoints_checked: v.checkpoints_checked,
    broken_checkpoint_id: v.broken_checkpoint_id,
    consistency_ok: v.consistency_ok,
    latest_checkpoint: v.latest_checkpoint,
  };
}

/** Creates an RFC 9162 Merkle checkpoint over governance_audit_log (ADR-0001 D12). */
export async function auditCheckpoint(a: AdminCtx) {
  return createAuditCheckpoint(a.tx, { actor: a.actor, role: a.role, adminOverride: true });
}

/** Returns ring distribution, ratios, alerts, and recent ring events (M7/M8). */
export async function ringsStatus(a: AdminCtx, tenant: string) {
  if (!UUID_RE.test(tenant)) throw new CliError("tenant must be a uuid");
  const health = await getGovernanceHealth(a.tx, {
    tenant: tenant.toLowerCase(),
    actor: a.actor,
    role: a.role,
    adminOverride: true,
  });
  return {
    tenant_id: health.tenant_id,
    rings: health.rings,
    recent_ring_events: health.recent_ring_events,
  };
}

/**
 * The ring edge floor the tenant's next rings run would use, and how it was
 * chosen (fixed, or adaptive from the edge-weight percentile; ADR-0001 D28).
 */
export async function ringsFloor(a: AdminCtx, tenant: string) {
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>("SELECT zg_ring_floor() AS r");
    return rows[0]?.r;
  });
}

/** Formats a compact terminal dashboard of audit, ring, floor, and checkpoint health. */
export async function governanceDashboard(a: AdminCtx, tenant: string): Promise<string> {
  if (!UUID_RE.test(tenant)) throw new CliError("tenant must be a uuid");
  const [health, verify] = await Promise.all([
    getGovernanceHealth(a.tx, {
      tenant: tenant.toLowerCase(),
      actor: a.actor,
      role: a.role,
      adminOverride: true,
    }),
    verifyAuditWithCheckpoints(a.tx, { actor: a.actor, role: a.role }),
  ]);
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const cp = verify.latest_checkpoint;
  const lines = [
    `=== Zettel-Gres Governance & Ring Health (${health.tenant_id}) ===`,
    "",
    `Rings (active=${health.rings.total_active}):`,
    `  core:       ${String(health.rings.counts.core).padStart(6)} (${pct(health.rings.ratios.core)})${health.rings.core_alert ? " [ALERT >20%]" : ""}`,
    `  connective: ${String(health.rings.counts.connective).padStart(6)} (${pct(health.rings.ratios.connective)})`,
    `  exterior:   ${String(health.rings.counts.exterior).padStart(6)} (${pct(health.rings.ratios.exterior)})${health.rings.exterior_alert ? " [ALERT >60%]" : ""}`,
    "",
    `Ground-Truth Floor:`,
    `  verified:   ${health.ground_truth.overall_verified_notes}/${health.rings.total_active} (${pct(health.ground_truth.overall_verified_ratio)})`,
    `  paused:     ${health.ground_truth.paused_clusters} of ${health.ground_truth.clusters.length} cluster(s)`,
    "",
    `Sleep Cycle:`,
    `  lag:        ${health.sleep.sleep_lag_minutes} min`,
    `  last run:   ${health.sleep.last_completed_at ?? "never"}`,
    "",
    `Audit & Merkle Integrity:`,
    `  open escalations: ${health.audit.open_escalations}`,
    `  chain status:     ${verify.ok ? "INTACT" : "BROKEN"} (${verify.chain_length} rows, ${verify.checkpoints_checked} checkpoints)`,
    `  latest root:      ${cp ? `${cp.root_hash.slice(0, 16)}... (size=${cp.tree_size}, id=${cp.id})` : "none"}`,
  ];
  return `${lines.join("\n")}\n`;
}

// --- Approved Tier 0/1 sleep verdicts ---------------------------------------

export async function verdictList(a: AdminCtx, tenant: string, status = "approved") {
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query(
      `SELECT v.id::text AS verdict_id, v.job, v.status, v.teacher_mode, v.teacher_model,
              v.verdict, v.audit_id::text, c.note_a, c.note_b,
              least(na.effective_tier, nb.effective_tier) AS min_tier
       FROM sleep_verdicts v
       JOIN sleep_candidates c ON c.id = v.candidate_id
       LEFT JOIN atomic_notes na ON na.id = c.note_a
       LEFT JOIN atomic_notes nb ON nb.id = c.note_b
       WHERE v.tenant_id = $1 AND ($2 = 'all' OR v.status = $2)
       ORDER BY v.id`,
      [tenant, status],
    );
    return rows;
  });
}

export async function verdictApply(
  a: AdminCtx,
  tenant: string,
  verdictId: string,
  reason: string | undefined,
) {
  if (!/^[0-9]{1,18}$/.test(verdictId)) throw new CliError("verdict id must be a number");
  const why = requireReason(reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      "SELECT zg_admin_apply_verdict($1, $2) AS r",
      [verdictId, why],
    );
    return rows[0]?.r;
  });
}

// --- Procedure B: Tier 0 axioms ---------------------------------------------

export async function axiomList(a: AdminCtx) {
  return asAdmin(a, SYSTEM_TENANT, async (db) => {
    const { rows } = await db.query(
      `SELECT id::text AS tag_id, name, rule_expression FROM tags
       WHERE tenant_id = $1 AND criticality_tier = 0 ORDER BY name`,
      [SYSTEM_TENANT],
    );
    return rows;
  });
}

export async function axiomUpsert(
  a: AdminCtx,
  name: string,
  rule: unknown,
  reason: string | undefined,
) {
  const r = validateRule(rule, 0);
  const why = requireReason(reason);
  return asAdmin(a, SYSTEM_TENANT, async (db) => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      "SELECT zg_admin_upsert_axiom($1, $2::jsonb, $3) AS r",
      [name, JSON.stringify(r), why],
    );
    return rows[0]?.r;
  });
}

// --- Procedure A: Tier 1 anchors --------------------------------------------

export async function anchorPromote(
  a: AdminCtx,
  tenant: string,
  noteId: string,
  tag: string,
  opts: { rule?: unknown; reason?: string; force?: boolean },
) {
  if (!UUID_RE.test(noteId)) throw new CliError("note id must be a uuid");
  const rule = opts.rule === undefined ? null : validateRule(opts.rule, 1);
  const why = requireReason(opts.reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      "SELECT zg_admin_promote_anchor($1, $2, $3::jsonb, $4, $5) AS r",
      [
        noteId.toLowerCase(),
        tag,
        rule === null ? null : JSON.stringify(rule),
        why,
        opts.force === true,
      ],
    );
    return rows[0]?.r;
  });
}

// --- Ground truth (M7, axiom:human_ground_truth_floor) -----------------------

/** Marks (or, with undo, unmarks) a note human_verified. */
export async function noteVerify(
  a: AdminCtx,
  tenant: string,
  noteId: string,
  opts: { undo?: boolean; reason?: string },
) {
  if (!UUID_RE.test(noteId)) throw new CliError("note id must be a uuid");
  const why = requireReason(opts.reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      "SELECT zg_admin_verify_note($1, $2, $3) AS r",
      [noteId.toLowerCase(), opts.undo !== true, why],
    );
    return rows[0]?.r;
  });
}

// --- Tag hygiene (M7, doc 03 Job 3) -------------------------------------------

/** Aliased and hub-flagged Tier 2 tags of a tenant. */
export async function tagList(a: AdminCtx, tenant: string) {
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query(
      `SELECT t.id::text AS tag_id, t.name, c.name AS alias_of, t.aliased_at, t.alias_blocked,
              t.hub_flagged_at
       FROM tags t LEFT JOIN tags c ON c.id = t.canonical_tag_id
       WHERE t.tenant_id = zg_current_tenant()
         AND (t.canonical_tag_id IS NOT NULL OR t.alias_blocked OR t.hub_flagged_at IS NOT NULL)
       ORDER BY t.hub_flagged_at IS NULL, c.name NULLS LAST, t.name`,
    );
    return rows;
  });
}

/** Undoes an automated synonym alias and blocks the tag from re-aliasing. */
export async function tagUnalias(
  a: AdminCtx,
  tenant: string,
  tagId: string,
  opts: { reason?: string },
) {
  if (!UUID_RE.test(tagId)) throw new CliError("tag id must be a uuid");
  const why = requireReason(opts.reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      "SELECT zg_admin_unalias_tag($1, $2) AS r",
      [tagId.toLowerCase(), why],
    );
    return rows[0]?.r;
  });
}

/**
 * Re-evaluates the tenant's ground-truth clusters (no escalation is raised:
 * sleep runs do that) and lists them, paused first.
 */
export async function floorStatus(a: AdminCtx, tenant: string) {
  return asAdmin(a, tenant, async (db) => {
    const ev = await db.query<{ r: Record<string, unknown> }>(
      "SELECT zg_ground_truth_evaluate(NULL, false) AS r",
    );
    const { rows } = await db.query(
      `SELECT kind, label, cluster_key::text, active_notes, verified_notes, ratio, floor,
              breached, paused, waived_until, escalation_audit_id::text AS escalation_audit_id
       FROM ground_truth_clusters WHERE tenant_id = $1
       ORDER BY paused DESC, ratio NULLS LAST, label`,
      [tenant.toLowerCase()],
    );
    return { summary: ev.rows[0]?.r, clusters: rows };
  });
}

// --- Parked ingest jobs -----------------------------------------------------

export async function ingestParked(a: AdminCtx, tenant: string) {
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query(
      `SELECT j.note_id::text, j.attempts, j.last_error, j.created_at
       FROM ingest_jobs j
       WHERE j.tenant_id = $1 AND j.completed_at IS NULL AND j.next_attempt_at = 'infinity'::timestamptz
       ORDER BY j.id`,
      [tenant],
    );
    return rows;
  });
}

export async function ingestRequeue(a: AdminCtx, tenant: string, noteId?: string) {
  if (noteId !== undefined && !UUID_RE.test(noteId)) throw new CliError("--note must be a uuid");
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ n: number }>("SELECT zg_admin_requeue_ingest($1) AS n", [
      noteId?.toLowerCase() ?? null,
    ]);
    return { requeued: rows[0]?.n ?? 0 };
  });
}

// --- Per-tenant config overrides (migration 0035, ADR-0001 D27) -------------

export interface TenantConfigRow {
  key: string;
  install_value: number | null;
  override_value: number | null;
  effective_value: number | null;
  source: "tenant" | "install";
  min_value: number;
  max_value: number;
  integer_only: boolean;
  set_by: string | null;
  reason: string | null;
  updated_at: string | null;
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Every key a tenant may override, with the install value, override and bounds. */
export async function configShow(a: AdminCtx, tenant: string): Promise<TenantConfigRow[]> {
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<Record<string, unknown>>(
      "SELECT key, install_value, override_value, effective_value, source, min_value, max_value, integer_only, set_by, reason, updated_at::text FROM zg_tenant_config()",
    );
    return rows.map((r) => ({
      key: r.key as string,
      install_value: num(r.install_value),
      override_value: num(r.override_value),
      effective_value: num(r.effective_value),
      source: r.source as "tenant" | "install",
      min_value: Number(r.min_value),
      max_value: Number(r.max_value),
      integer_only: r.integer_only as boolean,
      set_by: (r.set_by as string | null) ?? null,
      reason: (r.reason as string | null) ?? null,
      updated_at: (r.updated_at as string | null) ?? null,
    }));
  });
}

/** Parses a config value; bounds and whole-number rules are the database's. */
export function parseConfigValue(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") throw new CliError("config set: missing <value>");
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new CliError(`config set: <value> must be a number, got ${raw}`);
  return v;
}

export async function configSet(
  a: AdminCtx,
  tenant: string,
  key: string,
  value: number,
  reason: string | undefined,
) {
  const why = requireReason(reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: unknown }>(
      "SELECT zg_admin_set_config($1, $2::numeric, $3) AS r",
      [key, String(value), why],
    );
    return rows[0]?.r;
  });
}

export async function configReset(
  a: AdminCtx,
  tenant: string,
  key: string,
  reason: string | undefined,
) {
  const why = requireReason(reason);
  return asAdmin(a, tenant, async (db) => {
    const { rows } = await db.query<{ r: unknown }>("SELECT zg_admin_reset_config($1, $2) AS r", [
      key,
      why,
    ]);
    return rows[0]?.r;
  });
}

// --- Escalation model configuration (ADR-0004 ESC-2, ESC-3) -----------------

export async function escalationShow(a: AdminCtx, tenant: string) {
  const tid = tenant.toLowerCase();
  const masterKey = parseSecretsMasterKey(process.env.ZG_SECRETS_KEY);
  return asAdmin(a, tid, async (db) => {
    const policy = await getTenantEscalationPolicy(db, tid);
    const usage = await getEscalationUsageSummary(db, tid);
    const key_status =
      policy.secret_name || policy.credential_ref
        ? await checkCredentialStatus(db, {
            secretName: policy.secret_name,
            credentialRef: policy.credential_ref,
            masterKey,
          })
        : "not_configured";
    return { policy, key_status, usage };
  });
}

export async function escalationSet(
  a: AdminCtx,
  tenant: string,
  input: UpsertEscalationPolicyInput,
) {
  const tid = tenant.toLowerCase();
  if (input.mode && !ESCALATION_MODES.includes(input.mode)) {
    throw new CliError(`--mode must be one of ${ESCALATION_MODES.join(", ")}`);
  }
  if (input.endpoint_kind && !ESCALATION_ENDPOINT_KINDS.includes(input.endpoint_kind)) {
    throw new CliError(`--kind must be one of ${ESCALATION_ENDPOINT_KINDS.join(", ")}`);
  }
  const allowedHosts = parseAllowedEscalationHosts(process.env.ZG_ESCALATION_ALLOWED_HOSTS);
  if (input.endpoint_url && input.endpoint_kind !== "stub") {
    const v = validateEscalationEndpoint(input.endpoint_url, allowedHosts);
    if (!v.ok) throw new CliError(v.message);
  }
  if (input.model_id && input.model_family) {
    const fc = checkModelFamilyConsistency(input.model_id, input.model_family);
    if (!fc.ok) throw new CliError(fc.message);
  }
  return asAdmin(a, tid, (db) =>
    upsertTenantEscalationPolicy(db, tid, { ...input, consent_actor: a.actor }),
  );
}

export async function escalationConsent(a: AdminCtx, tenant: string, consent: boolean) {
  const tid = tenant.toLowerCase();
  return asAdmin(a, tid, (db) =>
    upsertTenantEscalationPolicy(db, tid, {
      external_egress_consent: consent,
      consent_actor: a.actor,
      ...(!consent ? { mode: "none" } : {}),
    }),
  );
}

export async function escalationEnable(
  a: AdminCtx,
  tenant: string,
  mode: "live" | "shadow" = "live",
) {
  return escalationSet(a, tenant, { mode });
}

export async function escalationDisable(a: AdminCtx, tenant: string) {
  return escalationSet(a, tenant, { mode: "none" });
}

export async function escalationTest(a: AdminCtx, tenant: string) {
  const tid = tenant.toLowerCase();
  const masterKey = parseSecretsMasterKey(process.env.ZG_SECRETS_KEY);
  const allowedHosts = parseAllowedEscalationHosts(process.env.ZG_ESCALATION_ALLOWED_HOSTS);
  const cfg = await asAdmin(a, tid, async (db) => {
    const policy = await getTenantEscalationPolicy(db, tid);
    const kind: EscalationPolicyEndpointKind = policy.endpoint_kind;
    const url = policy.endpoint_url ?? (kind === "anthropic" ? "https://api.anthropic.com" : null);
    const modelId = policy.model_id ?? (kind === "stub" ? "stub-escalation-v1" : "");
    const modelFamily = policy.model_family ?? (kind === "stub" ? "stub" : "");
    if (!modelId || !modelFamily) {
      throw new CliError("configure --model and --family before running escalation test");
    }
    if (kind !== "stub") {
      if (!url) throw new CliError("configure --url before running escalation test");
      const v = validateEscalationEndpoint(url, allowedHosts);
      if (!v.ok) throw new CliError(v.message);
    }
    let apiKey: string | undefined;
    if (policy.secret_name) {
      apiKey = (await resolveTenantSecret(db, policy.secret_name, masterKey)) ?? undefined;
    }
    if (!apiKey && policy.credential_ref) {
      apiKey = process.env[policy.credential_ref]?.trim() || undefined;
    }
    return { kind, url, modelId, modelFamily, apiKey, timeoutMs: policy.timeout_ms };
  });
  const model = buildEscalationModel({
    endpointKind: cfg.kind,
    endpointUrl: cfg.url,
    modelId: cfg.modelId,
    modelFamily: cfg.modelFamily,
    apiKey: cfg.apiKey,
    timeoutMs: cfg.timeoutMs,
  });
  const result = await testEscalationConnection(model, { timeoutMs: cfg.timeoutMs });
  await asAdmin(a, tid, (db) =>
    recordEscalationTestResult(db, tid, result as unknown as Record<string, unknown>),
  );
  return result;
}

export async function escalationShadowReport(a: AdminCtx, tenant: string, days = 30) {
  const tid = tenant.toLowerCase();
  return asAdmin(a, tid, (db) => getEscalationShadowReport(db, tid, days, 20));
}

export type { EscalationMode, EscalationPolicyEndpointKind };
