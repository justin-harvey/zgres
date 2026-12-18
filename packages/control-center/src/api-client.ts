/**
 * Typed HTTP client strictly targeting the doc 06 Section 6 REST API surface.
 */
import type {
  AddTenantMemberRequest,
  AuditHistoryResponse,
  AuditStatusFilter,
  AuthConfigResponse,
  AuthMeResponse,
  BackfillChannel,
  BulkDecideProposalsRequest,
  BulkDecideProposalsResponse,
  ChannelEventPayload,
  CompactionRunRecord,
  CompactionRunRequest,
  CompactionRunResponse,
  ConflictCard,
  ConnectPlatformRequest,
  CreatedTenantResponse,
  CreateTenantRequest,
  DecideProposalRequest,
  DecideProposalResponse,
  DeflectionMetricsResponse,
  DeflectionTimeframe,
  DisconnectPlatformResponse,
  EscalationPolicy,
  EscalationSettingsResponse,
  EscalationShadowReport,
  EscalationStatus,
  EscalationsListResponse,
  EscalationTestResult,
  ExternalGraphSourceRecord,
  FederationConfigInput,
  FederationConfigRecord,
  GroundTruthLiveStatus,
  ImportDocumentRequest,
  ImportDocumentResponse,
  ImportJobRecord,
  ImportSourceKind,
  IngestEventResponse,
  InterviewGapReport,
  InterviewSessionDetailResponse,
  InterviewSessionRecord,
  MemoryGraphResponse,
  MorningDiffResponse,
  PlatformConnectionRecord,
  PlatformConnectionsListResponse,
  ProfileSettingsResponse,
  ProjectionSyncRequest,
  ProjectionSyncResponse,
  ProposalStatus,
  ReplyInterviewRequest,
  ReplyInterviewResponse,
  ResolveConflictRequest,
  ResolveConflictResponse,
  ResolveEscalationRequest,
  ResolveEscalationResponse,
  ReviewProposalsListResponse,
  SmeRingTier,
  StartBackfillRequest,
  StartBackfillResponse,
  StartInterviewRequest,
  StartInterviewResponse,
  TeacherPolicy,
  TeacherSettingsResponse,
  TenantMemberItem,
  TenantMemberRole,
  TenantProfile,
  TenantSecretMeta,
  UpdateEscalationPolicyRequest,
  UpdateProfileRequest,
  UpsertSecretRequest,
  UserTenantMembership,
  WikiDocumentDetail,
  WikiListResponse,
} from "./types.ts";

export class SmeApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "SmeApiError";
    this.status = status;
    this.body = body;
  }
}

export interface SmeApiClientOptions {
  baseUrl: string;
  token?: string;
  tenantId?: string;
  fetchImpl?: typeof fetch;
}

export class SmeApiClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private tenantId: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: SmeApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.tenantId = opts.tenantId;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  setTenantId(tenantId: string | undefined): void {
    this.tenantId = tenantId;
  }

  private headers(hasBody: boolean): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json" };
    if (hasBody) h["content-type"] = "application/json";
    if (this.token) h.authorization = `Bearer ${this.token}`;
    if (this.tenantId) h["x-tenant-id"] = this.tenantId;
    return h;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchImpl(url, {
      method,
      headers: this.headers(body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const msg =
        parsed &&
        typeof parsed === "object" &&
        "message" in parsed &&
        typeof parsed.message === "string"
          ? parsed.message
          : parsed &&
              typeof parsed === "object" &&
              "error" in parsed &&
              typeof parsed.error === "string"
            ? parsed.error
            : `HTTP ${res.status}`;
      throw new SmeApiError(res.status, msg, parsed);
    }

    return parsed as T;
  }

  async healthz(): Promise<{ ok: boolean; embedder?: string; chat?: string }> {
    return this.request("GET", "/healthz");
  }

  async getMemoryGraph(
    opts: { tiers?: SmeRingTier[]; limit?: number } = {},
  ): Promise<MemoryGraphResponse> {
    const params = new URLSearchParams();
    if (opts.tiers && opts.tiers.length > 0) params.set("tier", opts.tiers.join(","));
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.request("GET", `/api/v1/memory/graph${qs ? `?${qs}` : ""}`);
  }

  async listEscalations(
    opts: { status?: EscalationStatus; limit?: number } = {},
  ): Promise<EscalationsListResponse> {
    const params = new URLSearchParams();
    if (opts.status) params.set("status", opts.status);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.request("GET", `/api/v1/escalations${qs ? `?${qs}` : ""}`);
  }

  async resolveEscalation(
    id: string,
    body: ResolveEscalationRequest,
  ): Promise<ResolveEscalationResponse> {
    return this.request("POST", `/api/v1/escalations/${encodeURIComponent(id)}/resolve`, body);
  }

  async listWikiDocuments(): Promise<WikiListResponse> {
    return this.request("GET", "/api/v1/wiki");
  }

  async getWikiDocument(slug: string): Promise<WikiDocumentDetail> {
    return this.request("GET", `/api/v1/wiki/${encodeURIComponent(slug)}`);
  }

  async getLatestCompaction(): Promise<CompactionRunRecord | null> {
    try {
      return await this.request<CompactionRunRecord>("GET", "/api/v1/compaction/latest");
    } catch (err) {
      if (err instanceof SmeApiError && err.status === 404) return null;
      throw err;
    }
  }

  async runCompaction(body: CompactionRunRequest = {}): Promise<CompactionRunResponse> {
    return this.request("POST", "/api/v1/compaction/run", body);
  }

  async getDeflectionMetrics(
    timeframe: DeflectionTimeframe = "7d",
  ): Promise<DeflectionMetricsResponse> {
    const params = new URLSearchParams({ timeframe });
    return this.request("GET", `/api/v1/metrics/deflection?${params.toString()}`);
  }

  /** CC-6 Morning Diff: what the sleep cycle changed in the last `sinceHours`. */
  async getMorningDiff(sinceHours = 24): Promise<MorningDiffResponse> {
    const params = new URLSearchParams({ since_hours: String(sinceHours) });
    return this.request("GET", `/api/v1/dashboards/morning-diff?${params.toString()}`);
  }

  /** CC-6 audit history over the hash-chained governance log, newest first. */
  async listAudit(
    opts: { status?: AuditStatusFilter; limit?: number; before?: string } = {},
  ): Promise<AuditHistoryResponse> {
    const params = new URLSearchParams({ status: opts.status ?? "all" });
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.before) params.set("before", opts.before);
    return this.request("GET", `/v1/governance/audit?${params.toString()}`);
  }

  async ingestEvent(payload: ChannelEventPayload): Promise<IngestEventResponse> {
    return this.request("POST", "/api/v1/events/ingest", payload);
  }

  async getAuthConfig(): Promise<AuthConfigResponse> {
    return this.request("GET", "/api/v1/auth/config");
  }

  async getMe(): Promise<AuthMeResponse> {
    return this.request("GET", "/api/v1/auth/me");
  }

  async listTenants(): Promise<{ tenants: UserTenantMembership[] }> {
    return this.request("GET", "/api/v1/tenants");
  }

  async createTenant(body: CreateTenantRequest): Promise<CreatedTenantResponse> {
    return this.request("POST", "/api/v1/tenants", body);
  }

  async listMembers(tenantId: string): Promise<{ tenant_id: string; members: TenantMemberItem[] }> {
    return this.request("GET", `/api/v1/tenants/${encodeURIComponent(tenantId)}/members`);
  }

  async addMember(tenantId: string, body: AddTenantMemberRequest): Promise<TenantMemberItem> {
    return this.request("POST", `/api/v1/tenants/${encodeURIComponent(tenantId)}/members`, body);
  }

  async updateMemberRole(
    tenantId: string,
    memberId: string,
    role: TenantMemberRole,
  ): Promise<TenantMemberItem> {
    return this.request(
      "PATCH",
      `/api/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(memberId)}`,
      { role },
    );
  }

  async removeMember(
    tenantId: string,
    memberId: string,
  ): Promise<{ deleted: true; member_id: string }> {
    return this.request(
      "DELETE",
      `/api/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(memberId)}`,
    );
  }

  // CC-2: Workspace profile, secrets, teacher policy, and escalation settings
  async getProfileSettings(): Promise<ProfileSettingsResponse> {
    return this.request("GET", "/api/v1/settings/profile");
  }

  async updateProfileSettings(body: UpdateProfileRequest): Promise<{ profile: TenantProfile }> {
    return this.request("PATCH", "/api/v1/settings/profile", body);
  }

  async listSecrets(): Promise<{ secrets: TenantSecretMeta[]; encryption_configured: boolean }> {
    return this.request("GET", "/api/v1/secrets");
  }

  async upsertSecret(
    name: string,
    body: UpsertSecretRequest,
  ): Promise<{ secret: TenantSecretMeta }> {
    return this.request("PUT", `/api/v1/secrets/${encodeURIComponent(name)}`, body);
  }

  async deleteSecret(name: string): Promise<{ deleted: true; name: string }> {
    return this.request("DELETE", `/api/v1/secrets/${encodeURIComponent(name)}`);
  }

  async getTeacherSettings(): Promise<TeacherSettingsResponse> {
    return this.request("GET", "/api/v1/settings/teacher");
  }

  async updateTeacherSettings(
    body: Partial<
      Pick<
        TeacherPolicy,
        | "enabled"
        | "teacher_mode"
        | "teacher_family"
        | "stage"
        | "max_verdicts_per_run"
        | "max_supersedes_per_run"
        | "external_teacher_consent"
      >
    >,
  ): Promise<{ policy: TeacherPolicy }> {
    return this.request("PUT", "/api/v1/settings/teacher", body);
  }

  async setTeacherConsent(consent: boolean): Promise<{ policy: TeacherPolicy }> {
    return this.request("POST", "/api/v1/settings/teacher/consent", { consent });
  }

  async getEscalationSettings(): Promise<EscalationSettingsResponse> {
    return this.request("GET", "/api/v1/settings/escalation");
  }

  async updateEscalationSettings(
    body: UpdateEscalationPolicyRequest,
  ): Promise<{ policy: EscalationPolicy }> {
    return this.request("PUT", "/api/v1/settings/escalation", body);
  }

  async setEscalationConsent(consent: boolean): Promise<{ policy: EscalationPolicy }> {
    return this.request("POST", "/api/v1/settings/escalation/consent", { consent });
  }

  async testEscalationConnection(
    body: Partial<
      Pick<
        UpdateEscalationPolicyRequest,
        | "endpoint_kind"
        | "endpoint_url"
        | "model_id"
        | "model_family"
        | "secret_name"
        | "credential_ref"
        | "timeout_ms"
      >
    > = {},
  ): Promise<{ test: EscalationTestResult; policy: EscalationPolicy | null }> {
    return this.request("POST", "/api/v1/settings/escalation/test", body);
  }

  async getEscalationShadowReport(
    opts: { days?: number; limit?: number } = {},
  ): Promise<EscalationShadowReport> {
    const params = new URLSearchParams();
    if (opts.days !== undefined) params.set("days", String(opts.days));
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.request("GET", `/api/v1/settings/escalation/shadow-report${qs ? `?${qs}` : ""}`);
  }

  // -------------------------------------------------------------------------
  // CC-3: Document import, review queue, and live ground-truth floor
  // -------------------------------------------------------------------------

  async importDocument(body: ImportDocumentRequest): Promise<ImportDocumentResponse> {
    return this.request("POST", "/api/v1/imports/documents", body);
  }

  async listImportJobs(limit = 50): Promise<{ jobs: ImportJobRecord[] }> {
    return this.request("GET", `/api/v1/imports/jobs?limit=${encodeURIComponent(String(limit))}`);
  }

  async listProposedNotes(
    opts: {
      status?: ProposalStatus | "all";
      importJobId?: string;
      sourceKind?: ImportSourceKind;
      limit?: number;
    } = {},
  ): Promise<ReviewProposalsListResponse> {
    const params = new URLSearchParams();
    if (opts.status) params.set("status", opts.status);
    if (opts.importJobId) params.set("import_job_id", opts.importJobId);
    if (opts.sourceKind) params.set("source_kind", opts.sourceKind);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.request("GET", `/api/v1/review/proposals${qs ? `?${qs}` : ""}`);
  }

  async decideProposal(
    proposalId: string,
    body: DecideProposalRequest,
  ): Promise<DecideProposalResponse> {
    return this.request(
      "POST",
      `/api/v1/review/proposals/${encodeURIComponent(proposalId)}/decide`,
      body,
    );
  }

  async listConflicts(limit?: number): Promise<{ conflicts: ConflictCard[] }> {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.request("GET", `/api/v1/review/conflicts${qs}`);
  }

  async resolveConflict(
    conflictId: string,
    body: ResolveConflictRequest,
  ): Promise<ResolveConflictResponse> {
    return this.request(
      "POST",
      `/api/v1/review/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      body,
    );
  }

  async bulkDecideProposals(
    body: BulkDecideProposalsRequest,
  ): Promise<BulkDecideProposalsResponse> {
    return this.request("POST", "/api/v1/review/proposals/bulk", body);
  }

  async getGroundTruthFloor(): Promise<{ floor: GroundTruthLiveStatus }> {
    return this.request("GET", "/api/v1/review/floor");
  }

  // -------------------------------------------------------------------------
  // CC-4: Onboarding interview mode and gap scanner
  // -------------------------------------------------------------------------

  async getInterviewGaps(): Promise<{ gaps: InterviewGapReport; floor: GroundTruthLiveStatus }> {
    return this.request("GET", "/api/v1/interviews/gaps");
  }

  async listInterviewSessions(limit = 50): Promise<{ sessions: InterviewSessionRecord[] }> {
    return this.request(
      "GET",
      `/api/v1/interviews/sessions?limit=${encodeURIComponent(String(limit))}`,
    );
  }

  async startInterviewSession(body: StartInterviewRequest = {}): Promise<StartInterviewResponse> {
    return this.request("POST", "/api/v1/interviews/sessions", body);
  }

  async getInterviewSession(sessionId: string): Promise<InterviewSessionDetailResponse> {
    return this.request("GET", `/api/v1/interviews/sessions/${encodeURIComponent(sessionId)}`);
  }

  async replyInterviewSession(
    sessionId: string,
    body: ReplyInterviewRequest,
  ): Promise<ReplyInterviewResponse> {
    return this.request(
      "POST",
      `/api/v1/interviews/sessions/${encodeURIComponent(sessionId)}/reply`,
      body,
    );
  }

  async completeInterviewSession(sessionId: string): Promise<{ session: InterviewSessionRecord }> {
    return this.request(
      "POST",
      `/api/v1/interviews/sessions/${encodeURIComponent(sessionId)}/complete`,
      {},
    );
  }

  // -------------------------------------------------------------------------
  // CC-5: Platform connections and backfill
  // -------------------------------------------------------------------------

  async listConnections(includeDisconnected = false): Promise<PlatformConnectionsListResponse> {
    return this.request(
      "GET",
      `/api/v1/connections${includeDisconnected ? "?include_disconnected=true" : ""}`,
    );
  }

  async connectPlatform(
    body: ConnectPlatformRequest,
  ): Promise<{ connection: PlatformConnectionRecord }> {
    return this.request("POST", "/api/v1/connections", body);
  }

  async listConnectionChannels(
    id: string,
    includePrivate = false,
  ): Promise<{ channels: BackfillChannel[] }> {
    return this.request(
      "GET",
      `/api/v1/connections/${encodeURIComponent(id)}/channels?include_private=${includePrivate}`,
    );
  }

  async startBackfill(id: string, body: StartBackfillRequest): Promise<StartBackfillResponse> {
    return this.request("POST", `/api/v1/connections/${encodeURIComponent(id)}/backfill`, body);
  }

  async listConnectionJobs(id: string): Promise<{ jobs: ImportJobRecord[] }> {
    return this.request("GET", `/api/v1/connections/${encodeURIComponent(id)}/jobs`);
  }

  async setConnectionLiveCapture(
    id: string,
    liveCapture: boolean,
  ): Promise<{ connection: PlatformConnectionRecord }> {
    return this.request("PATCH", `/api/v1/connections/${encodeURIComponent(id)}`, {
      live_capture: liveCapture,
    });
  }

  async disconnectPlatform(id: string, removeNotes: boolean): Promise<DisconnectPlatformResponse> {
    return this.request("DELETE", `/api/v1/connections/${encodeURIComponent(id)}`, {
      remove_notes: removeNotes,
    });
  }

  /** LFC-3: list external context-graph projection sources and their last sync status. */
  async listProjections(): Promise<{ sources: ExternalGraphSourceRecord[] }> {
    return this.request("GET", "/api/v1/projections");
  }

  /** LFC-3: project a validated `zgres.process_graph.v1` JSON export. */
  async syncProjection(body: ProjectionSyncRequest): Promise<ProjectionSyncResponse> {
    return this.request("POST", "/api/v1/projections/sync", body);
  }

  /** LFC-4: update governed MCP federation proxy settings for one projection source. */
  async updateProjectionFederation(
    sourceId: string,
    body: FederationConfigInput,
  ): Promise<FederationConfigRecord> {
    return this.request(
      "PUT",
      `/api/v1/projections/${encodeURIComponent(sourceId)}/federation`,
      body,
    );
  }
}
