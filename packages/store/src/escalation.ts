/**
 * Per-tenant workspace profile, teacher policy, escalation policy, shadow
 * results, and cap usage tracking (CC-2, ADR-0004 ESC-2/ESC-3, ADR-0005).
 */
import type { Db } from "./tx.ts";

export const ESCALATION_MODES = ["none", "shadow", "live"] as const;
export type EscalationMode = (typeof ESCALATION_MODES)[number];

export const ESCALATION_ENDPOINT_KINDS = ["openai_compatible", "anthropic", "stub"] as const;
export type EscalationPolicyEndpointKind = (typeof ESCALATION_ENDPOINT_KINDS)[number];

export interface EscalationTriggersConfig {
  on_contradictions: boolean;
  on_max_hops: boolean;
  on_ambiguity: boolean;
  ambiguity_margin: number;
}

export const DEFAULT_ESCALATION_TRIGGERS: EscalationTriggersConfig = {
  on_contradictions: true,
  on_max_hops: true,
  on_ambiguity: true,
  ambiguity_margin: 0.15,
};

export interface TenantProfileRecord {
  id: string;
  name: string;
  domain: string | null;
  description: string | null;
  founder_preferred_channel: string;
  setup_completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TenantSleepPolicyRecord {
  tenant_id: string;
  enabled: boolean;
  teacher_mode: "none" | "api" | "agent" | "local";
  teacher_family: string;
  external_teacher_consent: boolean;
  consent_recorded_by: string | null;
  consent_recorded_at: string | null;
  stage: "shadow" | "supervised";
  max_verdicts_per_run: number;
  max_supersedes_per_run: number;
  updated_by: string | null;
  updated_at: string | null;
  is_default: boolean;
}

export interface TenantEscalationPolicyRecord {
  tenant_id: string;
  mode: EscalationMode;
  endpoint_kind: EscalationPolicyEndpointKind;
  endpoint_url: string | null;
  model_id: string | null;
  model_family: string | null;
  secret_name: string | null;
  credential_ref: string | null;
  triggers: EscalationTriggersConfig;
  timeout_ms: number;
  max_output_tokens: number;
  max_escalations_per_hour: number;
  monthly_token_cap: number;
  external_egress_consent: boolean;
  consent_recorded_by: string | null;
  consent_recorded_at: string | null;
  last_test_at: string | null;
  last_test_result: Record<string, unknown> | null;
  updated_by: string | null;
  updated_at: string | null;
  is_default: boolean;
}

export interface EscalationUsageSummary {
  escalations_last_hour: number;
  tokens_this_month: number;
  escalations_this_month: number;
}

export interface EscalationShadowSample {
  id: string;
  recall_id: string;
  trigger_reason: "contradictions" | "max_hops" | "ambiguity";
  fast_model: string;
  fast_latency_ms: number;
  fast_citation_count: number;
  escalation_model: string;
  escalation_family: string;
  escalation_latency_ms: number | null;
  escalation_citation_count: number;
  estimated_tokens: number;
  status: "ok" | "timeout" | "error" | "skipped";
  error_message: string | null;
  created_at: string;
}

export interface EscalationShadowReport {
  window_days: number;
  total_runs: number;
  ok_runs: number;
  failed_runs: number;
  triggers: {
    contradictions: number;
    max_hops: number;
    ambiguity: number;
  };
  avg_fast_latency_ms: number | null;
  avg_escalation_latency_ms: number | null;
  fast_citation_rate: number | null;
  escalation_citation_rate: number | null;
  total_estimated_tokens: number;
  recent: EscalationShadowSample[];
}

export interface EscalationAuditEntry {
  id: string;
  actor: string;
  action: string;
  target_table: string;
  reason: string | null;
  new_state: Record<string, unknown> | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Workspace profile
// ---------------------------------------------------------------------------

export async function getTenantProfile(
  db: Db,
  tenantId: string,
): Promise<TenantProfileRecord | null> {
  const { rows } = await db.query<TenantProfileRecord>(
    `SELECT id, name, domain, description, founder_preferred_channel,
            setup_completed_at::text AS setup_completed_at,
            created_at::text AS created_at,
            updated_at::text AS updated_at
     FROM tenants
     WHERE id = $1`,
    [tenantId],
  );
  return rows[0] ?? null;
}

export async function updateTenantProfile(
  db: Db,
  tenantId: string,
  patch: {
    name?: string;
    domain?: string | null;
    description?: string | null;
    founderPreferredChannel?: string;
    markSetupComplete?: boolean;
  },
): Promise<TenantProfileRecord | null> {
  const { rows } = await db.query<TenantProfileRecord>(
    `UPDATE tenants
     SET name = COALESCE($2, name),
         domain = CASE WHEN $3::boolean THEN $4 ELSE domain END,
         description = CASE WHEN $5::boolean THEN $6 ELSE description END,
         founder_preferred_channel = COALESCE($7, founder_preferred_channel),
         setup_completed_at = CASE
           WHEN $8::boolean THEN COALESCE(setup_completed_at, clock_timestamp())
           ELSE setup_completed_at
         END,
         updated_at = clock_timestamp()
     WHERE id = $1
     RETURNING id, name, domain, description, founder_preferred_channel,
               setup_completed_at::text AS setup_completed_at,
               created_at::text AS created_at,
               updated_at::text AS updated_at`,
    [
      tenantId,
      patch.name ?? null,
      patch.domain !== undefined,
      patch.domain ?? null,
      patch.description !== undefined,
      patch.description ?? null,
      patch.founderPreferredChannel ?? null,
      Boolean(patch.markSetupComplete),
    ],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Sleep / teacher policy
// ---------------------------------------------------------------------------

export async function getTenantSleepPolicy(
  db: Db,
  tenantId: string,
): Promise<TenantSleepPolicyRecord> {
  const { rows } = await db.query<Omit<TenantSleepPolicyRecord, "is_default">>(
    `SELECT tenant_id, enabled, teacher_mode, teacher_family,
            external_teacher_consent, consent_recorded_by,
            consent_recorded_at::text AS consent_recorded_at,
            stage, max_verdicts_per_run, max_supersedes_per_run,
            updated_by, updated_at::text AS updated_at
     FROM tenant_sleep_policy
     WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (row) return { ...row, is_default: false };
  return {
    tenant_id: tenantId,
    enabled: true,
    teacher_mode: "api",
    teacher_family: "claude",
    external_teacher_consent: false,
    consent_recorded_by: null,
    consent_recorded_at: null,
    stage: "shadow",
    max_verdicts_per_run: 200,
    max_supersedes_per_run: 25,
    updated_by: null,
    updated_at: null,
    is_default: true,
  };
}

export async function upsertTenantSleepPolicy(
  db: Db,
  tenantId: string,
  input: {
    enabled?: boolean;
    teacher_mode?: "none" | "api" | "agent" | "local";
    teacher_family?: string;
    stage?: "shadow" | "supervised";
    max_verdicts_per_run?: number;
    max_supersedes_per_run?: number;
    external_teacher_consent?: boolean;
    consent_actor?: string;
  },
): Promise<TenantSleepPolicyRecord> {
  const cur = await getTenantSleepPolicy(db, tenantId);
  const consent = input.external_teacher_consent ?? cur.external_teacher_consent;
  const consentBy = consent
    ? input.external_teacher_consent && !cur.external_teacher_consent
      ? (input.consent_actor ?? "api")
      : (cur.consent_recorded_by ?? input.consent_actor ?? "api")
    : null;
  const consentAt = consent
    ? input.external_teacher_consent && !cur.external_teacher_consent
      ? new Date().toISOString()
      : (cur.consent_recorded_at ?? new Date().toISOString())
    : null;

  const { rows } = await db.query<Omit<TenantSleepPolicyRecord, "is_default">>(
    `INSERT INTO tenant_sleep_policy (
       tenant_id, enabled, teacher_mode, teacher_family,
       external_teacher_consent, consent_recorded_by, consent_recorded_at,
       stage, max_verdicts_per_run, max_supersedes_per_run
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10)
     ON CONFLICT (tenant_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       teacher_mode = EXCLUDED.teacher_mode,
       teacher_family = EXCLUDED.teacher_family,
       external_teacher_consent = EXCLUDED.external_teacher_consent,
       consent_recorded_by = EXCLUDED.consent_recorded_by,
       consent_recorded_at = EXCLUDED.consent_recorded_at,
       stage = EXCLUDED.stage,
       max_verdicts_per_run = EXCLUDED.max_verdicts_per_run,
       max_supersedes_per_run = EXCLUDED.max_supersedes_per_run
     RETURNING tenant_id, enabled, teacher_mode, teacher_family,
               external_teacher_consent, consent_recorded_by,
               consent_recorded_at::text AS consent_recorded_at,
               stage, max_verdicts_per_run, max_supersedes_per_run,
               updated_by, updated_at::text AS updated_at`,
    [
      tenantId,
      input.enabled ?? cur.enabled,
      input.teacher_mode ?? cur.teacher_mode,
      (input.teacher_family ?? cur.teacher_family).trim().toLowerCase(),
      consent,
      consentBy,
      consentAt,
      input.stage ?? cur.stage,
      input.max_verdicts_per_run ?? cur.max_verdicts_per_run,
      input.max_supersedes_per_run ?? cur.max_supersedes_per_run,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("failed to upsert tenant_sleep_policy");
  return { ...row, is_default: false };
}

// ---------------------------------------------------------------------------
// Escalation policy (ADR-0004 D2-D4, ESC-2)
// ---------------------------------------------------------------------------

function normalizeTriggers(raw: unknown): EscalationTriggersConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    on_contradictions:
      typeof obj.on_contradictions === "boolean"
        ? obj.on_contradictions
        : DEFAULT_ESCALATION_TRIGGERS.on_contradictions,
    on_max_hops:
      typeof obj.on_max_hops === "boolean"
        ? obj.on_max_hops
        : DEFAULT_ESCALATION_TRIGGERS.on_max_hops,
    on_ambiguity:
      typeof obj.on_ambiguity === "boolean"
        ? obj.on_ambiguity
        : DEFAULT_ESCALATION_TRIGGERS.on_ambiguity,
    ambiguity_margin:
      typeof obj.ambiguity_margin === "number" && Number.isFinite(obj.ambiguity_margin)
        ? obj.ambiguity_margin
        : DEFAULT_ESCALATION_TRIGGERS.ambiguity_margin,
  };
}

export async function getTenantEscalationPolicy(
  db: Db,
  tenantId: string,
): Promise<TenantEscalationPolicyRecord> {
  const { rows } = await db.query<Omit<TenantEscalationPolicyRecord, "is_default">>(
    `SELECT tenant_id, mode, endpoint_kind, endpoint_url, model_id, model_family,
            secret_name, credential_ref, triggers, timeout_ms, max_output_tokens,
            max_escalations_per_hour, monthly_token_cap,
            external_egress_consent, consent_recorded_by,
            consent_recorded_at::text AS consent_recorded_at,
            last_test_at::text AS last_test_at, last_test_result,
            updated_by, updated_at::text AS updated_at
     FROM tenant_escalation_policy
     WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (row) {
    return {
      ...row,
      triggers: normalizeTriggers(row.triggers),
      is_default: false,
    };
  }
  return {
    tenant_id: tenantId,
    mode: "none",
    endpoint_kind: "openai_compatible",
    endpoint_url: null,
    model_id: null,
    model_family: null,
    secret_name: null,
    credential_ref: null,
    triggers: { ...DEFAULT_ESCALATION_TRIGGERS },
    timeout_ms: 15_000,
    max_output_tokens: 512,
    max_escalations_per_hour: 60,
    monthly_token_cap: 2_000_000,
    external_egress_consent: false,
    consent_recorded_by: null,
    consent_recorded_at: null,
    last_test_at: null,
    last_test_result: null,
    updated_by: null,
    updated_at: null,
    is_default: true,
  };
}

export interface UpsertEscalationPolicyInput {
  mode?: EscalationMode;
  endpoint_kind?: EscalationPolicyEndpointKind;
  endpoint_url?: string | null;
  model_id?: string | null;
  model_family?: string | null;
  secret_name?: string | null;
  credential_ref?: string | null;
  triggers?: Partial<EscalationTriggersConfig>;
  timeout_ms?: number;
  max_output_tokens?: number;
  max_escalations_per_hour?: number;
  monthly_token_cap?: number;
  external_egress_consent?: boolean;
  consent_actor?: string;
}

export async function upsertTenantEscalationPolicy(
  db: Db,
  tenantId: string,
  input: UpsertEscalationPolicyInput,
): Promise<TenantEscalationPolicyRecord> {
  const cur = await getTenantEscalationPolicy(db, tenantId);
  const consent = input.external_egress_consent ?? cur.external_egress_consent;
  const consentBy = consent
    ? input.external_egress_consent && !cur.external_egress_consent
      ? (input.consent_actor ?? "api")
      : (cur.consent_recorded_by ?? input.consent_actor ?? "api")
    : null;
  const consentAt = consent
    ? input.external_egress_consent && !cur.external_egress_consent
      ? new Date().toISOString()
      : (cur.consent_recorded_at ?? new Date().toISOString())
    : null;

  const triggers: EscalationTriggersConfig = {
    ...cur.triggers,
    ...(input.triggers ?? {}),
  };

  const { rows } = await db.query<Omit<TenantEscalationPolicyRecord, "is_default">>(
    `INSERT INTO tenant_escalation_policy (
       tenant_id, mode, endpoint_kind, endpoint_url, model_id, model_family,
       secret_name, credential_ref, triggers, timeout_ms, max_output_tokens,
       max_escalations_per_hour, monthly_token_cap,
       external_egress_consent, consent_recorded_by, consent_recorded_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16::timestamptz)
     ON CONFLICT (tenant_id) DO UPDATE SET
       mode = EXCLUDED.mode,
       endpoint_kind = EXCLUDED.endpoint_kind,
       endpoint_url = EXCLUDED.endpoint_url,
       model_id = EXCLUDED.model_id,
       model_family = EXCLUDED.model_family,
       secret_name = EXCLUDED.secret_name,
       credential_ref = EXCLUDED.credential_ref,
       triggers = EXCLUDED.triggers,
       timeout_ms = EXCLUDED.timeout_ms,
       max_output_tokens = EXCLUDED.max_output_tokens,
       max_escalations_per_hour = EXCLUDED.max_escalations_per_hour,
       monthly_token_cap = EXCLUDED.monthly_token_cap,
       external_egress_consent = EXCLUDED.external_egress_consent,
       consent_recorded_by = EXCLUDED.consent_recorded_by,
       consent_recorded_at = EXCLUDED.consent_recorded_at
     RETURNING tenant_id, mode, endpoint_kind, endpoint_url, model_id, model_family,
               secret_name, credential_ref, triggers, timeout_ms, max_output_tokens,
               max_escalations_per_hour, monthly_token_cap,
               external_egress_consent, consent_recorded_by,
               consent_recorded_at::text AS consent_recorded_at,
               last_test_at::text AS last_test_at, last_test_result,
               updated_by, updated_at::text AS updated_at`,
    [
      tenantId,
      input.mode ?? cur.mode,
      input.endpoint_kind ?? cur.endpoint_kind,
      input.endpoint_url !== undefined ? input.endpoint_url : cur.endpoint_url,
      input.model_id !== undefined ? input.model_id : cur.model_id,
      input.model_family !== undefined ? input.model_family : cur.model_family,
      input.secret_name !== undefined ? input.secret_name : cur.secret_name,
      input.credential_ref !== undefined ? input.credential_ref : cur.credential_ref,
      JSON.stringify(triggers),
      input.timeout_ms ?? cur.timeout_ms,
      input.max_output_tokens ?? cur.max_output_tokens,
      input.max_escalations_per_hour ?? cur.max_escalations_per_hour,
      input.monthly_token_cap ?? cur.monthly_token_cap,
      consent,
      consentBy,
      consentAt,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("failed to upsert tenant_escalation_policy");
  return { ...row, triggers: normalizeTriggers(row.triggers), is_default: false };
}

export async function recordEscalationTestResult(
  db: Db,
  tenantId: string,
  result: Record<string, unknown>,
): Promise<TenantEscalationPolicyRecord> {
  // Ensure a row exists before updating last_test_*
  const cur = await getTenantEscalationPolicy(db, tenantId);
  if (cur.is_default) {
    await upsertTenantEscalationPolicy(db, tenantId, {});
  }
  const { rows } = await db.query<Omit<TenantEscalationPolicyRecord, "is_default">>(
    `UPDATE tenant_escalation_policy
     SET last_test_at = clock_timestamp(),
         last_test_result = $2::jsonb
     WHERE tenant_id = $1
     RETURNING tenant_id, mode, endpoint_kind, endpoint_url, model_id, model_family,
               secret_name, credential_ref, triggers, timeout_ms, max_output_tokens,
               max_escalations_per_hour, monthly_token_cap,
               external_egress_consent, consent_recorded_by,
               consent_recorded_at::text AS consent_recorded_at,
               last_test_at::text AS last_test_at, last_test_result,
               updated_by, updated_at::text AS updated_at`,
    [tenantId, JSON.stringify(result)],
  );
  const row = rows[0];
  if (!row) throw new Error("failed to record escalation test result");
  return { ...row, triggers: normalizeTriggers(row.triggers), is_default: false };
}

// ---------------------------------------------------------------------------
// Usage caps, shadow results, & audit history
// ---------------------------------------------------------------------------

export async function getEscalationUsageSummary(
  db: Db,
  tenantId: string,
): Promise<EscalationUsageSummary> {
  const { rows } = await db.query<{
    escalations_last_hour: string;
    tokens_this_month: string;
    escalations_this_month: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE created_at >= clock_timestamp() - interval '1 hour')::text AS escalations_last_hour,
       COALESCE(SUM(estimated_tokens) FILTER (WHERE created_at >= date_trunc('month', clock_timestamp())), 0)::text AS tokens_this_month,
       COUNT(*) FILTER (WHERE created_at >= date_trunc('month', clock_timestamp()))::text AS escalations_this_month
     FROM escalation_usage_events
     WHERE tenant_id = $1`,
    [tenantId],
  );
  const r = rows[0];
  return {
    escalations_last_hour: Number(r?.escalations_last_hour ?? 0),
    tokens_this_month: Number(r?.tokens_this_month ?? 0),
    escalations_this_month: Number(r?.escalations_this_month ?? 0),
  };
}

export async function recordEscalationUsage(
  db: Db,
  input: {
    tenantId: string;
    recallId: string;
    mode: "shadow" | "live";
    triggerReason: "contradictions" | "max_hops" | "ambiguity";
    modelId: string;
    modelFamily: string;
    estimatedTokens: number;
    latencyMs: number;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO escalation_usage_events (
       tenant_id, recall_id, mode, trigger_reason,
       model_id, model_family, estimated_tokens, latency_ms
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      input.tenantId,
      input.recallId,
      input.mode,
      input.triggerReason,
      input.modelId,
      input.modelFamily,
      Math.max(0, Math.round(input.estimatedTokens)),
      Math.max(0, Math.round(input.latencyMs)),
    ],
  );
}

export async function insertEscalationShadowResult(
  db: Db,
  input: {
    tenantId: string;
    recallId: string;
    triggerReason: "contradictions" | "max_hops" | "ambiguity";
    fastModel: string;
    fastAnswer: string;
    fastLatencyMs: number;
    fastCitationCount: number;
    escalationModel: string;
    escalationFamily: string;
    escalationAnswer?: string | null;
    escalationLatencyMs?: number | null;
    escalationCitationCount?: number;
    estimatedTokens?: number;
    status: "ok" | "timeout" | "error" | "skipped";
    errorMessage?: string | null;
  },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO escalation_shadow_results (
       tenant_id, recall_id, trigger_reason,
       fast_model, fast_answer, fast_latency_ms, fast_citation_count,
       escalation_model, escalation_family, escalation_answer,
       escalation_latency_ms, escalation_citation_count, estimated_tokens,
       status, error_message
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING id`,
    [
      input.tenantId,
      input.recallId,
      input.triggerReason,
      input.fastModel,
      input.fastAnswer,
      Math.max(0, Math.round(input.fastLatencyMs)),
      Math.max(0, Math.round(input.fastCitationCount)),
      input.escalationModel,
      input.escalationFamily,
      input.escalationAnswer ?? null,
      input.escalationLatencyMs == null ? null : Math.max(0, Math.round(input.escalationLatencyMs)),
      Math.max(0, Math.round(input.escalationCitationCount ?? 0)),
      Math.max(0, Math.round(input.estimatedTokens ?? 0)),
      input.status,
      input.errorMessage ?? null,
    ],
  );
  return rows[0]?.id ?? "";
}

export async function getEscalationShadowReport(
  db: Db,
  tenantId: string,
  windowDays = 30,
  recentLimit = 20,
): Promise<EscalationShadowReport> {
  const days = Math.max(1, Math.min(365, Math.round(windowDays)));
  const limit = Math.max(1, Math.min(100, Math.round(recentLimit)));
  const { rows: aggRows } = await db.query<{
    total_runs: string;
    ok_runs: string;
    failed_runs: string;
    trig_contradictions: string;
    trig_max_hops: string;
    trig_ambiguity: string;
    avg_fast_latency_ms: string | null;
    avg_esc_latency_ms: string | null;
    fast_cited_runs: string;
    esc_cited_runs: string;
    total_estimated_tokens: string;
  }>(
    `SELECT
       COUNT(*)::text AS total_runs,
       COUNT(*) FILTER (WHERE status = 'ok')::text AS ok_runs,
       COUNT(*) FILTER (WHERE status <> 'ok')::text AS failed_runs,
       COUNT(*) FILTER (WHERE trigger_reason = 'contradictions')::text AS trig_contradictions,
       COUNT(*) FILTER (WHERE trigger_reason = 'max_hops')::text AS trig_max_hops,
       COUNT(*) FILTER (WHERE trigger_reason = 'ambiguity')::text AS trig_ambiguity,
       ROUND(AVG(fast_latency_ms))::text AS avg_fast_latency_ms,
       ROUND(AVG(escalation_latency_ms) FILTER (WHERE status = 'ok'))::text AS avg_esc_latency_ms,
       COUNT(*) FILTER (WHERE fast_citation_count > 0)::text AS fast_cited_runs,
       COUNT(*) FILTER (WHERE status = 'ok' AND escalation_citation_count > 0)::text AS esc_cited_runs,
       COALESCE(SUM(estimated_tokens), 0)::text AS total_estimated_tokens
     FROM escalation_shadow_results
     WHERE tenant_id = $1
       AND created_at >= clock_timestamp() - ($2::int || ' days')::interval`,
    [tenantId, days],
  );
  const a = aggRows[0];
  const total = Number(a?.total_runs ?? 0);
  const ok = Number(a?.ok_runs ?? 0);

  const { rows: recent } = await db.query<EscalationShadowSample>(
    `SELECT id, recall_id, trigger_reason, fast_model, fast_latency_ms, fast_citation_count,
            escalation_model, escalation_family, escalation_latency_ms, escalation_citation_count,
            estimated_tokens, status, error_message, created_at::text AS created_at
     FROM escalation_shadow_results
     WHERE tenant_id = $1
       AND created_at >= clock_timestamp() - ($2::int || ' days')::interval
     ORDER BY created_at DESC
     LIMIT $3`,
    [tenantId, days, limit],
  );

  return {
    window_days: days,
    total_runs: total,
    ok_runs: ok,
    failed_runs: Number(a?.failed_runs ?? 0),
    triggers: {
      contradictions: Number(a?.trig_contradictions ?? 0),
      max_hops: Number(a?.trig_max_hops ?? 0),
      ambiguity: Number(a?.trig_ambiguity ?? 0),
    },
    avg_fast_latency_ms: a?.avg_fast_latency_ms != null ? Number(a.avg_fast_latency_ms) : null,
    avg_escalation_latency_ms: a?.avg_esc_latency_ms != null ? Number(a.avg_esc_latency_ms) : null,
    fast_citation_rate:
      total > 0 ? Math.round((Number(a?.fast_cited_runs ?? 0) / total) * 1000) / 1000 : null,
    escalation_citation_rate:
      ok > 0 ? Math.round((Number(a?.esc_cited_runs ?? 0) / ok) * 1000) / 1000 : null,
    total_estimated_tokens: Number(a?.total_estimated_tokens ?? 0),
    recent,
  };
}

export async function listEscalationAuditHistory(
  db: Db,
  tenantId: string,
  limit = 20,
): Promise<EscalationAuditEntry[]> {
  const { rows } = await db.query<EscalationAuditEntry>(
    `SELECT id, actor, action, target_table, reason, new_state,
            created_at::text AS created_at
     FROM governance_audit_log
     WHERE tenant_id = $1
       AND target_table IN ('tenant_escalation_policy', 'tenant_secrets', 'tenant_sleep_policy')
     ORDER BY created_at DESC
     LIMIT $2`,
    [tenantId, Math.max(1, Math.min(100, limit))],
  );
  return rows;
}
