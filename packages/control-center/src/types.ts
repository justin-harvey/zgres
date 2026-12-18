/**
 * Headless Section 6 REST API contracts for the zgres Multi-Channel SME
 * Control Center (doc 06 §6, §11). Strictly decoupled from backend internals.
 */

export const SME_RING_TIERS = ["core", "active", "perimeter"] as const;
export type SmeRingTier = (typeof SME_RING_TIERS)[number];

export const SME_PLATFORMS = ["simulator", "discord", "slack", "sms", "email", "clickup"] as const;
export type SmePlatform = (typeof SME_PLATFORMS)[number];

export const SME_ROLES = ["founder", "admin", "employee", "external"] as const;
export type SmeRole = (typeof SME_ROLES)[number];

export const SME_EVENT_TYPES = ["direct_query", "passive_message", "approval_action"] as const;
export type SmeEventType = (typeof SME_EVENT_TYPES)[number];

export const ESCALATION_STATUSES = [
  "pending",
  "approved",
  "edited_and_approved",
  "rejected",
] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

export const DEFLECTION_TIMEFRAMES = ["24h", "7d", "30d", "90d", "all"] as const;
export type DeflectionTimeframe = (typeof DEFLECTION_TIMEFRAMES)[number];

// 1. Memory Radar (GET /api/v1/memory/graph)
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
  tags: string[];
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
  rings: {
    core: number;
    active: number;
    perimeter: number;
  };
}

// 2. Escalation Triage (GET /api/v1/escalations, POST /api/v1/escalations/:id/resolve)
export interface OutboundCitation {
  node_id: string;
  title: string;
  ring_tier: SmeRingTier;
}

export interface ChannelOutboundAction {
  action_type: "thread_reply" | "approval_card" | "dm_notification";
  target_platform: SmePlatform;
  channel_id: string;
  thread_id?: string | null;
  recipient_user_id?: string | null;
  body_markdown: string;
  citations?: OutboundCitation[];
  interactive_payload?: {
    approval_id: string;
    callbacks?: {
      approve_action?: string;
      edit_action?: string;
      reject_action?: string;
    };
  } | null;
}

export interface ArtifactContext {
  artifact_type: "ticket" | "doc";
  external_id: string;
  list_or_folder: string;
  status_from?: string | null;
  status_to?: string | null;
  custom_fields?: Record<string, unknown>;
  content_hash?: string | null;
}

export interface ChannelEventPayload {
  event_id?: string;
  platform?: SmePlatform;
  channel_id?: string;
  thread_id?: string | null;
  platform_user_id?: string;
  resolved_role?: SmeRole;
  event_type?: SmeEventType;
  text: string;
  timestamp?: string;
  artifact_context?: ArtifactContext | null;
  raw_metadata?: Record<string, unknown>;
}

export interface EscalationItem {
  id: string;
  source_event: Record<string, unknown>;
  employee_question: string;
  question: string;
  detected_gap: string;
  candidate_note_ids: string[];
  status: EscalationStatus;
  routed_platform: SmePlatform;
  founder_response: string | null;
  locked_note_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface EscalationsListResponse {
  escalations: EscalationItem[];
}

export interface ResolveEscalationRequest {
  action: "approve" | "edit" | "reject";
  content?: string;
  title?: string;
  resolver_identity_id?: string;
}

export interface ResolveEscalationResponse {
  status: "resolved";
  escalation_id: string;
  resolution_status: EscalationStatus;
  locked_node_id: string | null;
  resolved_at: string;
  dispatched_platforms: SmePlatform[];
  closure_action: ChannelOutboundAction;
}

// 3. Living Wiki (GET /api/v1/wiki, GET /api/v1/wiki/:slug)
export interface WikiDocumentSummary {
  id: string;
  slug: string;
  title: string;
  version: number;
  source_node_ids: string[];
  updated_at: string;
}

export interface WikiListResponse {
  documents: WikiDocumentSummary[];
}

export interface WikiSourceCitation {
  node_id: string;
  title: string;
  ring_tier: SmeRingTier;
  status: string;
}

export interface WikiDocumentDetail {
  id: string;
  slug: string;
  title: string;
  markdown_body: string;
  version: number;
  updated_at: string;
  sources: WikiSourceCitation[];
}

// 4. Morning Diff / Beauty Sleep Compaction (GET /api/v1/compaction/latest, POST /api/v1/compaction/run)
export interface StaleDocSectionReport {
  doc_note_id: string;
  doc_external_ref_id: string | null;
  doc_title: string;
  ticket_note_id: string;
  ticket_title: string;
  inline_comment_posted: boolean;
}

export interface WorkflowFrictionBottleneck {
  platform: SmePlatform;
  external_ref_id: string;
  friction_type: string;
  occurrences: number;
}

export interface CompactionDiffSummary {
  clusters_processed: number;
  merged_note_ids: string[];
  promoted_note_ids: string[];
  decayed_note_ids: string[];
  contradiction_edges: { source_note_id: string; target_note_id: string }[];
  tags_normalized: number;
  wiki_slugs_updated: string[];
  tier1_promotion_candidates: { note_id: string; title: string; prevalence: number }[];
  stale_doc_sections: StaleDocSectionReport[];
  workflow_friction_bottlenecks: WorkflowFrictionBottleneck[];
}

export interface CompactionRunRecord {
  run_id: string;
  sleep_run_id: string | null;
  started_at: string;
  completed_at: string | null;
  nodes_merged: number;
  conflicts_flagged: number;
  nodes_promoted: number;
  nodes_decayed: number;
  diff_summary: CompactionDiffSummary;
}

export interface CompactionRunRequest {
  force_full?: boolean;
  lookback_hours?: number;
  decay_days?: number;
  post_drift_comments?: boolean;
}

export interface CompactionRunResponse {
  job_id: string;
  status: "completed" | "enqueued";
  run?: CompactionRunRecord;
}

// 5. Executive KPI Deflection Dashboard (GET /api/v1/metrics/deflection)
export interface DeflectionMetricsResponse {
  timeframe: DeflectionTimeframe;
  deflection_rate: number;
  total_queries: number;
  automated_resolutions: number;
  escalations: number;
  /** CC-6: per-platform split of the same window, busiest first. */
  by_platform?: DeflectionBreakdownRow[];
  /** CC-6: one row per UTC day with queries, oldest first. */
  daily?: (DeflectionBreakdownRow & { day: string })[];
}

export interface DeflectionBreakdownRow {
  platform?: string;
  total_queries: number;
  automated_resolutions: number;
  escalations: number;
  deflection_rate: number;
}

// CC-6 Morning Diff (GET /api/v1/dashboards/morning-diff)
export interface MorningDiffTotals {
  runs: number;
  runs_failed: number;
  runs_dry: number;
  exterior_to_connective: number;
  connective_to_core: number;
  core_to_connective: number;
  promotion_floor_held: number;
  promotion_capacity_held: number;
  tags_aliased: number;
  hubs_flagged: number;
  hubs_cleared: number;
  noise_quarantined: number;
  quarantine_released: number;
  pruned: number;
  edges_decayed: number;
  edges_pruned: number;
  verdicts_accepted: number;
  verdicts_rejected: number;
}

export interface MorningDiffResponse {
  since_hours: number;
  since: string;
  until: string;
  totals: MorningDiffTotals;
  runs: {
    id: string;
    trigger: string;
    jobs: string[];
    dry_run: boolean;
    status: string;
    stage: string | null;
    teacher_mode: string | null;
    teacher_model: string | null;
    stats: Record<string, unknown>;
    error: string | null;
    created_at: string;
    started_at: string | null;
    finished_at: string | null;
  }[];
  rings_now: { core: number; connective: number; exterior: number };
  ring_changes: { id: string; title: string | null; ring: string; ring_changed_at: string }[];
  ring_changes_total: number;
  tags_aliased: { id: string; name: string; canonical_name: string | null; aliased_at: string }[];
  hubs_flagged: { id: string; name: string; hub_flagged_at: string }[];
  verdicts: {
    id: string;
    job: string;
    status: string;
    teacher_mode: string | null;
    teacher_model: string | null;
    verdict: Record<string, unknown>;
    outcome: Record<string, unknown> | null;
    created_at: string;
    decided_at: string | null;
  }[];
  verdicts_by_status: Record<string, number>;
  alerts: { event_type: string; severity: string; payload: unknown; created_at: string }[];
  review_opened: number;
  /** null before migration 0026. */
  floor: GroundTruthLiveStatus | null;
}

// CC-6 audit history (GET /v1/governance/audit)
export type AuditStatusFilter = "open" | "resolved" | "all";

export interface AuditHistoryItem {
  audit_id: string;
  action: string;
  target_table: string;
  target_id: string | null;
  actor: string;
  reason: string | null;
  requires_review: boolean;
  new_state: unknown;
  created_at: string;
  resolution: {
    audit_id: string;
    action: string;
    actor: string;
    reason: string | null;
    created_at: string;
  } | null;
  conflicted_note_id: string | null;
}

export interface AuditHistoryResponse {
  status: AuditStatusFilter;
  pending_escalations: AuditHistoryItem[];
  next_before: string | null;
}

// 6. Multi-Channel Simulator (POST /api/v1/events/ingest)
export interface IngestEventResponse {
  status: "processed" | "escalated" | "enqueued" | "dropped" | "duplicate" | "accepted_async";
  event_id: string;
  reason?: string;
  note_id?: string;
  queue_id?: number;
  friction_event_id?: string;
  escalation_id?: string;
  locked_node_id?: string | null;
  response_action?: ChannelOutboundAction;
  approval_card?: ChannelOutboundAction;
}

// 7. CC-1 Auth, SME Workspaces, and Tenant Members (ADR-0005 D1, D6)
export type TenantMemberRole = "owner" | "admin" | "member";

export interface AuthConfigResponse {
  supabase_auth_enabled: boolean;
  supabase_url: string | null;
  supabase_anon_key: string | null;
  read_only: boolean;
}

export interface UserTenantMembership {
  tenant_id: string;
  tenant_name: string;
  role: TenantMemberRole;
  email?: string;
  display_name?: string | null;
  founder_preferred_channel?: SmePlatform;
  created_at?: string;
}

export interface AuthMeResponse {
  auth_kind: "api_key" | "jwt";
  user: {
    id: string;
    email: string | null;
    display_name: string | null;
  };
  tenants: UserTenantMembership[];
}

export interface CreateTenantRequest {
  name: string;
  founder_preferred_channel?: SmePlatform;
}

export interface CreatedTenantResponse {
  tenant_id: string;
  tenant_name: string;
  role: TenantMemberRole;
  founder_preferred_channel: SmePlatform;
  created_at: string;
}

export interface TenantMemberItem {
  id: string;
  tenant_id: string;
  user_id: string;
  email: string;
  display_name: string | null;
  role: TenantMemberRole;
  created_at: string;
  updated_at: string;
}

export interface AddTenantMemberRequest {
  user_id: string;
  email: string;
  display_name?: string;
  role?: TenantMemberRole;
}

// 8. CC-2 Setup Wizard, Encrypted Secrets, Teacher & Escalation Policy (ADR-0004, ADR-0005)
export interface TenantProfile {
  id: string;
  name: string;
  domain: string | null;
  description: string | null;
  founder_preferred_channel: SmePlatform;
  setup_completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProfileSettingsResponse {
  profile: TenantProfile;
  role: TenantMemberRole;
  secrets_encryption_configured: boolean;
  allowed_escalation_hosts: string[];
  read_only: boolean;
}

export interface UpdateProfileRequest {
  name?: string;
  domain?: string | null;
  description?: string | null;
  founder_preferred_channel?: SmePlatform;
  mark_setup_complete?: boolean;
  owner_display_name?: string;
}

export type SecretProvider =
  | "anthropic"
  | "openai"
  | "mistral"
  | "gemini"
  | "openrouter"
  | "local"
  | "custom";

export interface TenantSecretMeta {
  id: string;
  tenant_id: string;
  name: string;
  provider: SecretProvider;
  storage_kind: "envelope" | "vault" | "env_ref";
  env_var_name: string | null;
  last4: string;
  key_version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertSecretRequest {
  provider?: SecretProvider;
  value?: string;
  env_var_name?: string;
}

export interface TeacherPolicy {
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

export interface TeacherSettingsResponse {
  policy: TeacherPolicy;
  key_status: "found" | "missing";
}

export type EscalationMode = "none" | "shadow" | "live";
export type EscalationEndpointKind = "openai_compatible" | "anthropic" | "stub";

export interface EscalationTriggers {
  on_contradictions: boolean;
  on_max_hops: boolean;
  on_ambiguity: boolean;
  ambiguity_margin: number;
}

export interface EscalationPolicy {
  tenant_id: string;
  mode: EscalationMode;
  endpoint_kind: EscalationEndpointKind;
  endpoint_url: string | null;
  model_id: string | null;
  model_family: string | null;
  secret_name: string | null;
  credential_ref: string | null;
  triggers: EscalationTriggers;
  timeout_ms: number;
  max_output_tokens: number;
  max_escalations_per_hour: number;
  monthly_token_cap: number;
  external_egress_consent: boolean;
  consent_recorded_by: string | null;
  consent_recorded_at: string | null;
  last_test_at: string | null;
  last_test_result: EscalationTestResult | null;
  updated_by: string | null;
  updated_at: string | null;
  is_default: boolean;
}

export interface EscalationTestResult {
  ok: boolean;
  model_id: string;
  family: string;
  endpoint_kind: EscalationEndpointKind;
  streaming: boolean;
  ttft_ms: number | null;
  total_ms: number;
  approx_tokens: number;
  tokens_per_sec: number | null;
  output_preview: string;
  error?: string;
}

export interface EscalationUsageSummary {
  escalations_last_hour: number;
  tokens_this_month: number;
  escalations_this_month: number;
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

export interface EscalationSettingsResponse {
  policy: EscalationPolicy;
  key_status: "found" | "missing" | "not_required";
  is_local: boolean;
  usage: EscalationUsageSummary;
  allowed_hosts: string[];
  audit_history: EscalationAuditEntry[];
}

export interface UpdateEscalationPolicyRequest {
  mode?: EscalationMode;
  endpoint_kind?: EscalationEndpointKind;
  endpoint_url?: string | null;
  model_id?: string | null;
  model_family?: string | null;
  secret_name?: string | null;
  credential_ref?: string | null;
  triggers?: Partial<EscalationTriggers>;
  timeout_ms?: number;
  max_output_tokens?: number;
  max_escalations_per_hour?: number;
  monthly_token_cap?: number;
  external_egress_consent?: boolean;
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

// ---------------------------------------------------------------------------
// CC-3: Document import, extraction agent, review queue, live floor meter
// ---------------------------------------------------------------------------

export type ImportSourceKind = "document" | "interview" | "platform";
export type ProposalStatus = "pending" | "approved" | "edited_and_approved" | "merged" | "rejected";
export type ProposalDedupeStatus = "new" | "update_existing" | "near_duplicate";

export interface ImportJobRecord {
  id: string;
  tenant_id: string;
  source_kind: ImportSourceKind;
  source_name: string;
  mime_type: string;
  file_hash: string;
  byte_size: number;
  extractor_model: string;
  status: "pending" | "extracting" | "ready" | "failed";
  chunk_count: number;
  proposal_count: number;
  unchanged_count: number;
  error_message: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  /** CC-5 platform backfill fields. */
  connection_id?: string | null;
  scope?: Record<string, unknown>;
  items_scanned?: number;
  items_captured?: number;
  items_dropped?: number;
  drop_reasons?: Record<string, number>;
  progress?: Record<string, unknown>;
}

export interface SuggestedEdge {
  target_ref: string;
  relation_type: string;
  reason?: string;
}

export interface ProposedNoteRecord {
  id: string;
  tenant_id: string;
  import_job_id: string | null;
  interview_session_id: string | null;
  source_kind: ImportSourceKind;
  source_name: string;
  source_section: string | null;
  source_excerpt: string;
  external_ref_id: string | null;
  content_hash: string;
  title: string | null;
  summary: string;
  content: string;
  proposed_tags: string[];
  suggested_edges: SuggestedEdge[];
  dedupe_status: ProposalDedupeStatus;
  matched_note_id: string | null;
  matched_similarity: number | null;
  status: ProposalStatus;
  suggest_lock_as_rule: boolean;
  lock_as_rule: boolean;
  published_note_id: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface GroundTruthClusterStatus {
  cluster_key: string;
  kind: "tag" | "residual";
  label: string;
  active_notes: number;
  verified_notes: number;
  ratio: number | null;
  floor: number;
  breached: boolean;
  paused: boolean;
  waived_until: string | null;
  needed_to_clear: number;
}

export interface GroundTruthLiveStatus {
  floor: number;
  min_cluster_size: number;
  active_notes: number;
  verified_notes: number;
  overall_ratio: number;
  needed_overall: number;
  any_breached: boolean;
  any_paused: boolean;
  clusters: GroundTruthClusterStatus[];
}

export interface ImportDocumentRequest {
  filename: string;
  mime_type?: string;
  content_text?: string;
  content_base64?: string;
  tags?: string[];
  use_claude?: boolean;
  consent_confirmed?: boolean;
  model?: string;
}

export interface ImportDocumentResponse {
  job: ImportJobRecord;
  proposals: ProposedNoteRecord[];
  skipped_unchanged: number;
  floor: GroundTruthLiveStatus;
}

export interface ReviewProposalsListResponse {
  proposals: ProposedNoteRecord[];
  counts: { pending: number; approved: number; rejected: number; total: number };
  floor: GroundTruthLiveStatus;
}

export interface DecideProposalRequest {
  action: "approve" | "edit" | "merge" | "reject";
  title?: string;
  summary?: string;
  content?: string;
  tags?: string[];
  merge_target_note_id?: string;
  lock_as_rule?: boolean;
  review_note?: string;
}

export interface DecideProposalResult {
  proposal_id: string;
  status: ProposalStatus;
  published_note_id: string | null;
  superseded_note_id: string | null;
  reviewed_at: string;
}

export interface DecideProposalResponse {
  decision: DecideProposalResult;
  floor: GroundTruthLiveStatus;
}

export type ConflictAction = "keep_a" | "keep_b" | "reconcile" | "scope_both";

export interface ConflictNoteCard {
  id: string;
  title: string;
  summary: string;
  content: string;
  ring: "core" | "connective" | "exterior";
  tier: number;
  human_verified: boolean;
  locked_rule: boolean;
  tags: string[];
  created_at: string;
  source_kind: string;
  source_name: string | null;
  source_section: string | null;
  author: string | null;
}

/** An open contradiction (CC-4): A is the older version, B the newer. */
export interface ConflictCard {
  conflict_id: string;
  flagged_at: string;
  flagged_by: string;
  a: ConflictNoteCard;
  b: ConflictNoteCard;
}

export interface ResolveConflictRequest {
  action: ConflictAction;
  /** reconcile: the reconciled text; scope_both: the scoped version of A. */
  content_a?: string;
  /** scope_both: the scoped version of B. */
  content_b?: string;
  title_a?: string;
  title_b?: string;
  /** Required when the action supersedes a locked rule. */
  confirm_rule?: boolean;
  reason?: string;
}

export interface ResolveConflictResponse {
  resolution: {
    conflict_id: string;
    action: ConflictAction;
    kept_note_ids: string[];
    published_note_ids: string[];
    superseded_note_ids: string[];
    audit_id: number;
  };
  floor: GroundTruthLiveStatus;
}

export interface BulkDecideProposalsRequest {
  proposal_ids: string[];
  action: "approve" | "reject";
  lock_as_rule?: boolean;
  review_note?: string;
}

export interface BulkDecideProposalsResponse {
  succeeded: DecideProposalResult[];
  failed: Array<{ proposal_id: string; error: string }>;
  floor: GroundTruthLiveStatus;
}

// ---------------------------------------------------------------------------
// CC-4: Onboarding interview mode, gap scanner, and "lock as rule"
// ---------------------------------------------------------------------------

export interface InterviewGapTarget {
  kind:
    | "contradiction"
    | "escalation"
    | "unverified_area"
    | "thin_cluster"
    | "empty_workspace"
    | "general";
  label: string;
  detail: string;
  note_ids: string[];
}

export interface InterviewGapReport {
  floor: GroundTruthLiveStatus;
  thin_clusters: Array<{
    tag: string;
    active_notes: number;
    verified_notes: number;
    sample_note_ids: string[];
    sample_titles: string[];
  }>;
  unverified_areas: Array<{
    tag: string;
    active_notes: number;
    verified_notes: number;
    needed_to_clear: number;
    sample_note_ids: string[];
    sample_titles: string[];
  }>;
  open_contradictions: Array<{
    edge_id: string;
    source_note_id: string;
    source_title: string;
    source_summary: string;
    target_note_id: string;
    target_title: string;
    target_summary: string;
  }>;
  pending_escalations: Array<{
    id: string;
    question: string;
    detected_gap: string;
    created_at: string;
  }>;
  summary_stats: {
    active_notes: number;
    verified_notes: number;
    locked_rules: number;
    open_contradictions: number;
    thin_cluster_count: number;
    unverified_area_count: number;
    pending_escalations: number;
  };
}

export interface InterviewSessionRecord {
  id: string;
  tenant_id: string;
  title: string;
  focus_topic: string | null;
  status: "active" | "completed" | "archived";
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

export interface StartInterviewRequest {
  title?: string;
  focus_topic?: string;
  use_claude?: boolean;
  consent_confirmed?: boolean;
  model?: string;
}

export interface StartInterviewResponse {
  session: InterviewSessionRecord;
  messages: InterviewMessageRecord[];
  gaps: InterviewGapReport;
  floor: GroundTruthLiveStatus;
}

export interface InterviewSessionDetailResponse {
  session: InterviewSessionRecord;
  messages: InterviewMessageRecord[];
  proposals: ProposedNoteRecord[];
  gaps: InterviewGapReport;
  floor: GroundTruthLiveStatus;
}

export interface ReplyInterviewRequest {
  answer: string;
  use_claude?: boolean;
  consent_confirmed?: boolean;
  model?: string;
}

export interface ReplyInterviewResponse {
  session: InterviewSessionRecord;
  user_message: InterviewMessageRecord;
  agent_message: InterviewMessageRecord | null;
  proposals: ProposedNoteRecord[];
  gaps: InterviewGapReport;
  floor: GroundTruthLiveStatus;
}

// ---------------------------------------------------------------------------
// CC-5: Platform connections and backfill
// ---------------------------------------------------------------------------

export type PlatformName = "slack" | "discord" | "clickup";

export interface PlatformConnectionRecord {
  id: string;
  tenant_id: string;
  platform: PlatformName;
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
  webhook_path: string;
}

export interface PlatformConnectionsListResponse {
  connections: PlatformConnectionRecord[];
  platforms: PlatformName[];
  privacy_notice: { version: string; text: string };
  secrets_configured: boolean;
}

export type ConnectPlatformRequest =
  | {
      platform: "slack";
      display_name?: string;
      bot_token: string;
      signing_secret: string;
      privacy_notice_confirmed: true;
      live_capture?: boolean;
    }
  | {
      platform: "discord";
      display_name?: string;
      guild_id: string;
      bot_token: string;
      public_key: string;
      privacy_notice_confirmed: true;
      live_capture?: boolean;
    }
  | {
      platform: "clickup";
      display_name?: string;
      workspace_id: string;
      api_token: string;
      webhook_secret: string;
      privacy_notice_confirmed: true;
      live_capture?: boolean;
    };

export interface BackfillChannel {
  id: string;
  name: string;
  kind: "public" | "private" | "list" | "doc";
  parent?: string | null;
}

export interface StartBackfillRequest {
  channel_ids: string[];
  oldest: string;
  latest?: string;
  include_all_members?: boolean;
  include_private?: boolean;
  max_messages_per_channel?: number;
  use_claude?: boolean;
  consent_confirmed?: boolean;
}

export interface StartBackfillResponse {
  job_id: string;
  channels: BackfillChannel[];
  status: "pending";
}

export interface DisconnectPlatformResponse {
  connection_id: string;
  secrets_deleted: number;
  proposals_rejected: number;
  notes_quarantined: number;
  notes_kept_locked: number;
  revocation: { revoked: boolean; detail: string };
}

// 11. LFC-3/LFC-4 External Context-Graph Projections & Federation (ADR-0006 D3, D4)
export interface ProjectionLastResult {
  cards?: number;
  inserted?: number;
  updated?: number;
  unchanged?: number;
  restored?: number;
  retired?: number;
  held?: number;
  edges_added?: number;
  edges_removed?: number;
  active_edges?: number;
}

export interface ExternalGraphSourceRecord {
  id: string;
  system: string;
  graph_id: string;
  title: string | null;
  fetch_url: string | null;
  enabled: boolean;
  sync_interval_min: number;
  node_count: number;
  last_synced_at: string | null;
  last_status: "never" | "ok" | "error";
  last_error: string | null;
  last_result: ProjectionLastResult | null;
  created_by: string;
  created_at: string;
  federation_url?: string | null;
  federation_tool?: string;
  federation_secret_name?: string | null;
  federation_timeout_ms?: number;
  federation_enabled?: boolean;
  federation_egress_consent?: boolean;
}

export interface ProjectionCardChange {
  node_id: string;
  external_ref_id: string;
  action: "inserted" | "updated" | "unchanged" | "restored" | "retired" | "held";
  note_id: string | null;
  prior_note_id?: string;
  reason?: string;
}

export interface ProjectionSyncRequest {
  graph: unknown;
  fetch_url?: string | null;
  sync_interval_min?: number;
  force?: boolean;
}

export interface ProjectionSyncResponse {
  source_id: string;
  system: string;
  graph_id: string;
  graph_hash: string;
  skipped: boolean;
  cards: number;
  inserted: number;
  updated: number;
  unchanged: number;
  restored: number;
  retired: number;
  held: number;
  edges_added: number;
  edges_removed: number;
  active_edges: number;
  estimated_card_tokens: number;
  changes: ProjectionCardChange[];
  audit_id: string | null;
}

export interface FederationConfigInput {
  url?: string | null;
  tool?: string;
  secret_name?: string | null;
  timeout_ms?: number;
  enabled?: boolean;
  external_egress_consent?: boolean;
}

export interface FederationConfigRecord {
  federation_url: string | null;
  federation_tool: string;
  federation_secret_name: string | null;
  federation_timeout_ms: number;
  federation_enabled: boolean;
  federation_egress_consent: boolean;
  federation_consent_recorded_by: string | null;
  federation_consent_recorded_at: string | null;
}
