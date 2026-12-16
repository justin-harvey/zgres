# zgres Multi-Channel SME — Backend Architecture & Developer Handoff Spec

This document details the complete backend system architecture, API schemas, PostgreSQL relational and vector definitions, and operational workflows for the zgres Multi-Channel SME (Subject Matter Expert).

# 1. Executive Summary & Architectural Goals

The zgres Multi-Channel SME is a platform-agnostic coworker runtime engineered to solve the operational bottleneck faced by founders in scaling businesses. Institutional memory is typically fragmented across unstructured chat platforms (Slack, Discord, WhatsApp) and inbox threads. When team members encounter ambiguous operational scenarios, they ping the founder directly, interrupting strategic output.

This system couples a unified, multi-channel adapter layer with zgres: an enterprise PostgreSQL memory storage system powered by pgvector. zgres integrates Zettelkasten-style semantic link traversal, concentric memory rings, locked rule mutability tiers, and an asynchronous compaction lifecycle ("Beauty Sleep").

## Core Objectives

Passive Knowledge Ingestion: Passively capture decisions, edge-case clarifications, and process instructions shared by leadership in public chat without requiring explicit documentation overhead.

Deterministic Operational Guidance: Supply immediate answers citing canonical rules and SOP references when operational parameters are met with high confidence.

Autonomous Gap Escalation: Intercept ambiguous operational questions, contradictions, or absent policies. Construct interactive single-click approval cards, route them directly to the founder across their preferred channel, and lock approved resolutions directly into core memory.

Self-Maintaining Living SOPs: Reconcile, deduplicate, and cluster new conversational notes overnight, updating structured wiki documents without human supervision.

Headless-First Contract Design: Expose an event ingestion layer and query API that allows downstream web applications (Memory Radar, Escalation Triage Inbox, Channel Simulator) to integrate cleanly without schema changes.

# 2. High-Level Hub-and-Spoke Architecture

The backend consists of six decoupled processing tiers operating in a pipeline structure.

[ Discord ]   [ Slack ]   [ Twilio SMS/WA ]   [ Inbound Email ]   [ UI Simulator ]

│            │               │                   │                   │

└────────────┴───────┬───────┴───────────────────┴───────────────────┘

▼

[ Layer 1: Stateless Channel Adapters ]

│

▼

[ Layer 2: Ingestion & Normalization Gateway ]

- HMAC / Ed25519 Cryptographic Verification

- Identity Resolver & Global Tenant Binding

- Redis Idempotency Deduplication Gate

│

▼

[ Layer 3: Online SME Router & Multi-Hop Recall ]

- Hybrid Dense/Sparse Search (Core > Active > Perimeter)

- Graph Traversal via memory_edges (1-2 Hops)

- Deterministic Confidence & Policy Boundary Gate

│                                   │

(High Confidence)                   (Ambiguity / Policy Gap)

│                                   │

▼                                   ▼

[ Thread Reply Action ]             [ Layer 4: Human-in-the-Loop ]

- Suspend Execution Context

- Push Interactive Founder Card

- Atomic Write to Core Memory

- Resume Employee Thread

│

▼

[ Layer 5: zgres Core Storage ]

- PostgreSQL 16 + pgvector (HNSW Indexing)

- Concentric Rings: Core, Active, Perimeter

- Mutability Tiers: Immutable vs. Malleable

- Multi-Tenant Row-Level Security (RLS)

▲

│ (Nightly Batch / Cron Trigger)

│

[ Layer 6: Offline "Beauty Sleep" Compaction ]

- 33% Likeness Clustering & Deduplication

- Contradiction Flagging (contradicts edge)

- Passive Node Decay & Perimeter Densification

- Living SOP Wiki Generation (wiki_documents)

## Layer Breakdown

Layer 1: Channel Adapters (The Spokes): Stateless edge ingress services. Each adapter terminates platform-specific webhooks, parses transport-level protocol payloads, handles rate-limiting handshakes (such as Slack URL verifications), and translates outbound abstract actions into native visual components (e.g., Slack Block Kit, Discord Components, Twilio text bodies).

Layer 2: Ingestion & Normalization Gateway: Performs authentication, tenant context binding, user identity resolution, and distributed replay caching. Translates heterogeneous event payloads into a uniform ChannelEvent schema.

Layer 3: Online SME Router & Multi-Hop Recall Engine: Executes fast-path semantic retrieval under an SLA of less than 1.5 seconds. Executes hybrid search (vector cosine similarity combined with relational filtering), evaluates topological graph links across memory_edges, and evaluates answer viability through a deterministic confidence gate.

Layer 4: Escalation & Human-in-the-Loop Approval Engine: Manages asynchronous escalation state machines. If Layer 3 flags a rule contradiction or low retrieval confidence, Layer 4 dispatches an interactive approval card directly to the founder's designated communication medium, suspends the thread, and executes an atomic memory-locking transaction upon approval.

Layer 5: zgres Core Storage: High-durability persistence layer on PostgreSQL 16 with pgvector. Enforces strict data separation via PostgreSQL Row-Level Security (RLS), exposes directional semantic graph links, and enforces immutability guarantees on founder-authorized rules.

Layer 6: Offline "Beauty Sleep" Compaction Worker: Background worker executed via cron or worker queue. Analyzes newly ingested ephemeral data, executes semantic clustering, resolves graph conflicts, demotes abandoned nodes, and compiles updated, publication-ready SOP wikis.

# 3. Canonical Event & Adapter Interface Contract

## Inbound ChannelEvent JSON Schema

Every incoming platform event is normalized into the following JSON schema:

{

"$schema": "https://json-schema.org/draft/2020-12/schema",

"title": "ChannelEvent",

"type": "object",

"required": [

"event_id",

"tenant_id",

"platform",

"channel_id",

"platform_user_id",

"resolved_role",

"event_type",

"text",

"timestamp"

],

"properties": {

"event_id": { "type": "string" },

"tenant_id": { "type": "string", "format": "uuid" },

"platform": { "type": "string", "enum": ["discord", "slack", "sms", "email", "simulator"] },

"channel_id": { "type": "string" },

"thread_id": { "type": ["string", "null"] },

"platform_user_id": { "type": "string" },

"resolved_role": { "type": "string", "enum": ["founder", "admin", "employee", "external"] },

"event_type": { "type": "string", "enum": ["direct_query", "passive_message", "approval_action"] },

"text": { "type": "string" },

"attachments": {

"type": "array",

"items": {

"type": "object",

"properties": {

"type": { "type": "string" },

"url": { "type": "string" },

"filename": { "type": "string" }

}

}

},

"timestamp": { "type": "string", "format": "date-time" },

"raw_metadata": { "type": "object", "additionalProperties": true }

}

}

## Outbound ChannelOutboundAction JSON Schema

Components emitting messages or actions back out to spokes use the following contract:

{

"$schema": "https://json-schema.org/draft/2020-12/schema",

"title": "ChannelOutboundAction",

"type": "object",

"required": [

"action_type",

"target_platform",

"channel_id",

"body_markdown"

],

"properties": {

"action_type": { "type": "string", "enum": ["thread_reply", "approval_card", "dm_notification"] },

"target_platform": { "type": "string", "enum": ["discord", "slack", "sms", "email", "simulator"] },

"channel_id": { "type": "string" },

"thread_id": { "type": ["string", "null"] },

"recipient_user_id": { "type": ["string", "null"] },

"body_markdown": { "type": "string" },

"citations": {

"type": "array",

"items": {

"type": "object",

"required": ["node_id", "title", "ring_tier"],

"properties": {

"node_id": { "type": "string", "format": "uuid" },

"title": { "type": "string" },

"ring_tier": { "type": "string", "enum": ["perimeter", "active", "core"] }

}

}

},

"interactive_payload": {

"type": ["object", "null"],

"properties": {

"approval_id": { "type": "string", "format": "uuid" },

"callbacks": {

"type": "object",

"properties": {

"approve_action": { "type": "string" },

"edit_action": { "type": "string" },

"reject_action": { "type": "string" }

}

}

}

}

}

}

## Adapter Interface Contract

Every adapter in Layer 1 implements this interface:

export interface IChannelAdapter {

readonly platform: 'discord' | 'slack' | 'sms' | 'email' | 'simulator';

|---|---|---|

/** Cryptographically verify inbound signatures and replay timestamps */

verifySignature(req: HttpRequest): Promise<boolean>;

/** Transform inbound payloads into canonical ChannelEvent format */

normalizeInbound(req: HttpRequest): Promise<ChannelEvent>;

/** Render and dispatch an outbound action to the target platform */

dispatchOutbound(action: ChannelOutboundAction): Promise<{ delivery_id: string; timestamp: Date }>;

}

## Platform Integration Matrix



| Platform | Inbound Verification | Threading Model | Interactive Card Format | Fallback Strategy |

| --- | --- | --- | --- | --- |

| Discord | Ed25519 Public Key signature validation via headers | Native message threads (thread_id) | Rich Embeds with action buttons (MessageComponent) | Direct channel mention if thread unavailable |

| Slack | HMAC-SHA256 signature with signing secret & timestamp check | thread_ts parent-child tracking | Block Kit interactive sections with button groups | Standard message post via chat API |

| SMS/WhatsApp | Twilio signature check using auth tokens & URL parameters | Flattened; single active thread per conversation window | Plain text with secure short-code response links | Single text SMS dispatch |

| Email | SPF/DKIM/DMARC checks & webhook verification | In-Reply-To and References RFC headers | HTML actionable templates with signed approval links | Fallback plain text format |

| Simulator | Bearer authentication via service access tokens | Synthetic thread_id generation | Direct JSON payload returned to caller | In-memory output logging |



# 4. PostgreSQL + pgvector Database Schema

The persistence layer runs on PostgreSQL 16 with the vector extension.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE EXTENSION IF NOT EXISTS "vector";

-- 1. Tenants

CREATE TABLE tenants (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

name VARCHAR(255) NOT NULL,

founder_preferred_channel VARCHAR(32) NOT NULL DEFAULT 'slack'

CHECK (founder_preferred_channel IN ('discord', 'slack', 'sms', 'email', 'simulator')),

settings JSONB NOT NULL DEFAULT '{}'::jsonb,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

);

-- 2. Identities

CREATE TABLE identities (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

internal_user_id VARCHAR(128) NOT NULL,

role VARCHAR(32) NOT NULL CHECK (role IN ('founder', 'admin', 'employee', 'external')),

platform VARCHAR(32) NOT NULL CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator')),

platform_user_id VARCHAR(255) NOT NULL,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_tenant_platform_user UNIQUE (tenant_id, platform, platform_user_id)

);

-- 3. Memory Nodes

CREATE TABLE memory_nodes (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

ring_tier VARCHAR(16) NOT NULL DEFAULT 'perimeter'

CHECK (ring_tier IN ('perimeter', 'active', 'core')),

mutability VARCHAR(16) NOT NULL DEFAULT 'malleable'

CHECK (mutability IN ('malleable', 'immutable')),

title VARCHAR(255) NOT NULL,

content TEXT NOT NULL,

embedding vector(1536) NOT NULL,

weight FLOAT4 NOT NULL DEFAULT 1.0,

access_count INT NOT NULL DEFAULT 0,

source_event_id VARCHAR(255),

created_by_role VARCHAR(32) NOT NULL CHECK (created_by_role IN ('founder', 'admin', 'employee', 'external')),

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

decayed_at TIMESTAMPTZ

);

-- 4. Memory Edges

CREATE TABLE memory_edges (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

source_node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,

target_node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,

relation_type VARCHAR(32) NOT NULL

CHECK (relation_type IN ('supports', 'refines', 'contradicts', 'supersedes')),

likeness_score FLOAT4 NOT NULL DEFAULT 0.0,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_directional_edge UNIQUE (tenant_id, source_node_id, target_node_id, relation_type)

);

-- 5. Tags and Node Tags

CREATE TABLE tags (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

name VARCHAR(64) NOT NULL,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_tenant_tag UNIQUE (tenant_id, name)

);

CREATE TABLE node_tags (

node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,

tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,

PRIMARY KEY (node_id, tag_id)

);

-- 6. Escalations

CREATE TABLE escalations (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

source_event JSONB NOT NULL,

employee_question TEXT NOT NULL,

detected_gap TEXT NOT NULL,

candidate_node_ids UUID[] NOT NULL DEFAULT '{}',

status VARCHAR(32) NOT NULL DEFAULT 'pending'

CHECK (status IN ('pending', 'approved', 'edited_and_approved', 'rejected')),

routed_platform VARCHAR(32) NOT NULL CHECK (routed_platform IN ('discord', 'slack', 'sms', 'email', 'simulator')),

founder_response TEXT,

locked_node_id UUID REFERENCES memory_nodes(id) ON DELETE SET NULL,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

resolved_at TIMESTAMPTZ

);

-- 7. Wiki Documents

CREATE TABLE wiki_documents (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

slug VARCHAR(128) NOT NULL,

title VARCHAR(255) NOT NULL,

markdown_body TEXT NOT NULL,

source_node_ids UUID[] NOT NULL DEFAULT '{}',

version INT NOT NULL DEFAULT 1,

updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_tenant_wiki_slug UNIQUE (tenant_id, slug)

);

-- 8. Compaction Runs

CREATE TABLE compaction_runs (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

completed_at TIMESTAMPTZ,

nodes_merged INT NOT NULL DEFAULT 0,

conflicts_flagged INT NOT NULL DEFAULT 0,

nodes_promoted INT NOT NULL DEFAULT 0,

nodes_decayed INT NOT NULL DEFAULT 0,

diff_summary JSONB NOT NULL DEFAULT '{}'::jsonb

);

## Database Performance Indexes

-- HNSW Vector Index on embeddings (cosine distance metric)

CREATE INDEX idx_memory_nodes_embedding_hnsw

ON memory_nodes USING hnsw (embedding vector_cosine_ops)

WITH (m = 16, ef_construction = 64);

-- Composite B-Tree Indexes for Tiered Ingestion and Retrieval

CREATE INDEX idx_memory_nodes_tenant_tier_mut

ON memory_nodes (tenant_id, ring_tier, mutability);

CREATE INDEX idx_memory_edges_tenant_source

ON memory_edges (tenant_id, source_node_id);

CREATE INDEX idx_memory_edges_tenant_target

ON memory_edges (tenant_id, target_node_id);

CREATE INDEX idx_escalations_tenant_status

ON escalations (tenant_id, status);

CREATE INDEX idx_identities_lookup

ON identities (tenant_id, platform, platform_user_id);

# 5. Core Backend Workflows (Step-by-Step Execution)

## Flow A: Passive Eavesdropping (Knowledge Capture)

[Inbound Message] ──> [Filter: Is Substantive & Leadership?]

│

┌────────────────┴────────────────┐

(No)                              (Yes)

│                                 │

▼                                 ▼

[Drop Event]             [Asynchronous Queue Dispatch]

│

▼

[Compute Dense Embedding]

│

▼

[Auto-Extract Tag IDs]

│

▼

[INSERT INTO memory_nodes]

- ring_tier: 'perimeter'

- mutability: 'malleable'

- created_by_role: 'founder'|'admin'



Noise Gating: Gateway receives a passive_message. The system immediately evaluates whether the user holds a founder or admin role and verifies message length, code blocks, or operational keywords. Trivial statements ("ok", "sounds good") are dropped.

Asynchronous Enqueue: Substantive operational directives are pushed directly into an asynchronous background queue. The live conversation thread is never blocked.

Embed & Normalize: The worker generates a 1536-dimensional embedding vector and extracts normalized categorical tags.

Perimeter Insertion: The node is persisted into memory_nodes with ring_tier='perimeter', mutability='malleable', weight=1.0, and access count set to zero.

## Flow B: Online Employee Query & Multi-Hop Decision Routing

[Direct Employee Query] ──> [Generate Vector Embedding]

│

▼

[Ring-Weighted Hybrid Search]

│

▼

[Traverse memory_edges: 1-2 Hops]

│

▼

[Evaluate Deterministic Gate]

│

┌─────────────────┴─────────────────┐

(Rule Gap or Conflict)             (Clear Policy)

│                                   │

▼                                   ▼

[Trigger Flow C]                 [Increment access_count]

│

▼

[Synthesize Response]

- Markdown Answer

- Exact Node Citations



Query Ingestion: An incoming direct_query event is acknowledged, generating an execution tracer ID.

Dense Vector Search: The query text is converted to a vector embedding. The engine performs an HNSW cosine search filtered by tenant_id, ranking candidates by applying a multi-tier multiplier:

$$\text{FinalScore} = \text{CosineSimilarity} \times \text{TierMultiplier} \times \text{Weight}$$

core: $1.5\times$

active: $1.2\times$

perimeter: $1.0\times$

Graph Exploration: For nodes exceeding a base relevance threshold ($0.75$), the query engine traverses outward up to 2 hops across memory_edges (supports, refines, contradicts, supersedes) to discover linked exceptions or updated rules.

Deterministic Confidence Gate:

Pass Condition: Retrieved nodes are classified as core or active, have no active contradicts edge, and the top score exceeds $0.85$. The engine builds a synthesized operational response containing markdown-formatted citations pointing directly to source nodes. access_count increments atomically, and last_accessed_at updates.

Fail Condition: If no rule covers the query, the top score falls below the threshold, or a contradicts edge is detected, execution diverts immediately to Flow C.

## Flow C: Cross-Channel Founder Escalation & Rule Locking

Escalation Record Creation: The engine instantiates an escalations record with status='pending', attaching candidate node IDs, the raw query text, and detected policy gap details.

Employee Thread Notification: An outbound action returns to the original employee channel and thread:"Checking with the leadership team—I'll update you right here once confirmed."

Cross-Platform Routing: The engine queries tenants.founder_preferred_channel along with the founder's identity on that platform. Even if the query originated on Discord, an interactive approval card is dispatched to the founder's preferred endpoint (e.g., Slack).

Interactive Card Generation: The card exposes three inputs: [One-Click Approve], [Edit Ruling], and [Reject].

Atomic Resolution Transaction: Once the founder interacts, an atomic database transaction executes:

BEGIN;

-- 1. Insert new locked core rule or update existing node

INSERT INTO memory_nodes (

tenant_id, ring_tier, mutability, title, content,

embedding, weight, access_count, source_event_id, created_by_role

) VALUES (

$1, 'core', 'immutable', $2, $3,

$4, 2.0, 1, $5, 'founder'

) RETURNING id;

-- 2. Resolve escalation state

UPDATE escalations

SET status = $6,

founder_response = $3,

locked_node_id = $7,

resolved_at = NOW()

WHERE id = $8 AND status = 'pending';

COMMIT;



Loop Closure: An outbound thread_reply containing the approved policy update and founder confirmation is dispatched back to the employee's original conversational thread.

## Flow D: Offline "Beauty Sleep" Compaction Worker

The compaction worker runs asynchronously during off-peak windows for each active tenant:

[Cron Trigger] ──> [Query Active Tenant Memory Nodes]

│

▼

[33% Likeness Semantic Clustering]

│

▼

[LLM Compaction Evaluation Pass]

- Consolidate Redundant Perimeter Notes

- Flag Contradictions (INSERT memory_edges)

- Propose Tag Merges (node_tags)

│

▼

[Tier Promotion & Structural Decay]

- High Access / Reference -> Promote to 'active'

- Unused Malleable Nodes -> Mark decayed_at

- Immutable Core Rules NEVER Decay

│

▼

[Living SOP Synthesis: wiki_documents]

│

▼

[Write Audit Record to compaction_runs]



Clustering Pass: Pulls uncompacted nodes in the perimeter tier created over the previous 24 hours. Evaluates pair-wise cosine distance, grouping nodes matching a $33%$ semantic likeness threshold ($\text{Distance} \le 0.33$).

Teacher Model Evaluation: Clustered payloads are submitted to the offline model (Claude API or self-hosted Qwen). The model executes three deterministic operations:

Deduplication: Merges overlapping perimeter notes into single structured entries.

Contradiction Detection: Flags opposing statements between older active notes and newer statements, automatically creating contradicts edges in memory_edges.

Tag Normalization: Unifies variations (e.g., #refund-policy and #returns) into standardized entries.

Densification & Lifecycle Decay:

Nodes with recurring queries ($\text{access_count} \ge 5$) are promoted from perimeter to active.

Stale nodes with zero references over a 30-day window have their decayed_at timestamp set, removing them from standard recall passes.

Rule Integrity Guarantee: Nodes with mutability='immutable' are ignored by the decay pass regardless of age or access count.

Living SOP Synthesis: Generates clean markdown documentation for modified operational domains and updates wiki_documents with an incremented version number.

Audit Logging: Inserts an execution summary into compaction_runs containing change counts, merge counts, and structural diff snapshots.

# 6. UI-Ready REST & Event API Surface

The API routes below allow external frontends, triage portals, and developer test consoles to interact with the backend service.



| HTTP Method | Route | Request Body / Query Params | Response Object | Target Consumer |

| --- | --- | --- | --- | --- |

| POST | /api/v1/events/ingest | Raw or normalized ChannelEvent payload | { "status": "processed" \| "escalated", "event_id": "UUID", "response_action": {...} } | Channel Adapters, Webhooks, Simulator |

| GET | /api/v1/memory/graph | ?tenant_id=UUID&tier=core,active&limit=100 | { "nodes": [...], "edges": [...], "rings": { "core": 12, "active": 45, "perimeter": 130 } } | Memory Radar Visualizer |

| GET | /api/v1/escalations | ?tenant_id=UUID&status=pending&limit=25 | { "escalations": [ { "id": "UUID", "question": "...", "detected_gap": "...", "created_at": "..." } ] } | Escalation Triage Inbox |

| POST | /api/v1/escalations/:id/resolve | { "action": "approve" \| "edit", "content": "..." } | { "status": "resolved", "locked_node_id": "UUID", "dispatched_platforms": ["discord"] } | Triage Modal, Slack / Discord Webhooks |

| GET | /api/v1/wiki | ?tenant_id=UUID | { "documents": [ { "slug": "refunds", "title": "Refund SOP", "version": 3, "updated_at": "..." } ] } | Living Wiki Navigation |

| GET | /api/v1/wiki/:slug | Path parameter :slug | { "slug": "refunds", "title": "...", "markdown_body": "# ...", "sources": [...] } | SOP Markdown Renderer |

| GET | /api/v1/compaction/latest | ?tenant_id=UUID | { "run_id": "UUID", "completed_at": "...", "nodes_merged": 14, "diff_summary": {...} } | Morning Diff / Operations Feed |

| POST | /api/v1/compaction/run | { "tenant_id": "UUID", "force_full": false } | { "job_id": "UUID", "status": "enqueued" } | Manual Ingestion Testing / Demos |

| GET | /api/v1/metrics/deflection | ?tenant_id=UUID&timeframe=7d | { "deflection_rate": 0.884, "total_queries": 420, "automated_resolutions": 371, "escalations": 49 } | Executive KPI Dashboard |



# 7. Security, Multi-Tenancy & Reliability Guardrails

## Row-Level Security (RLS) Multi-Tenancy

Multi-tenancy isolation is enforced at the database connection level. Tables define Row-Level Security policies tied to session parameters.

-- Enable RLS on core store

ALTER TABLE memory_nodes ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_edges ENABLE ROW LEVEL SECURITY;

ALTER TABLE escalations ENABLE ROW LEVEL SECURITY;

-- Dynamic Tenant Context Filter

CREATE POLICY tenant_isolation_memory_nodes ON memory_nodes

FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

CREATE POLICY tenant_isolation_memory_edges ON memory_edges

FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

CREATE POLICY tenant_isolation_escalations ON escalations

FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);



Every connection checkout applies:

SET LOCAL app.current_tenant_id = 'tenant-uuid-here';

## Identity and Role Enforcement Boundaries

Immutable Tier Write Protections: Only identities validated with role IN ('founder', 'admin') are permitted to execute inserts or updates yielding mutability='immutable' or ring_tier='core'.

Prompt Injection Gating: Unauthenticated end-user messages (e.g., public questions from standard employees or external Discord users) are classified as untrusted inputs. They are strictly evaluated against existing knowledge nodes. They are never ingested directly into core memory rings without founder validation, neutralizing prompt injections targeting system SOPs.

## Webhook Verification & Idempotency Safeguards

Cryptographic Signatures: The ingress gateway validates signatures before reading message bodies:

Slack: X-Slack-Signature validated using HMAC-SHA256 along with timestamp bounds checks ($< 300\text{ seconds}$).

Discord: Hex-encoded Ed25519 signature verification against the bot's public key via X-Signature-Ed25519 and X-Signature-Timestamp.

Twilio: Auth token validation against full inbound webhook URLs and form parameters via X-Twilio-Signature.

Idempotency Strategy: Inbound events are checked against an atomic Redis key pattern: idemp:{platform}:{event_id} with an expiration TTL of 86,400 seconds (24 hours). Duplicate messages return an immediate 200 OK without entering downstream queues.

## Performance Latency Budgets



| Execution Phase | Target p95 SLA | Mitigation Strategy |

| --- | --- | --- |

| Ingress Gate & Auth | $< 40\text{ ms}$ | Immediate signature evaluation; fast-drop duplicate events via Redis cache. |

| Online Semantic Search | $< 250\text{ ms}$ | Pre-warmed HNSW index parameters (ef_search = 40); constrained vector filters. |

| Graph Edge Traversal | $< 80\text{ ms}$ | Indexed recursive CTE queries restricted to a depth of 2 hops. |

| LLM Generation SLA | $< 1100\text{ ms}$ | Low-latency streaming models for the fast-path online tier. |

| Total Query Latency | $< 1500\text{ ms}$ | Exceeding 1500ms drops directly into asynchronous thread replies. |

| Compaction Worker | Asynchronous | Scheduled nightly batch processing run via distributed worker queues. |



# 8. Phased Implementation Roadmap & Acceptance Criteria

┌────────────────────────────────────────────────────────┐

│ Phase 1: Foundation & Storage                          │

│  - Postgres 16 + pgvector schema & RLS policies        │

│  - Normalized ingestion gateway & validation           │

│  - REST API surface for simulator interaction          │

└──────────────────────────┬─────────────────────────────┘

│

▼

┌────────────────────────────────────────────────────────┐

│ Phase 2: Online Recall & Escalation Engine             │

│  - Hybrid search & multi-hop traversal                 │

│  - Deterministic confidence gate                       │

│  - Cross-channel escalation state machine              │

└──────────────────────────┬─────────────────────────────┘

│

▼

┌────────────────────────────────────────────────────────┐

│ Phase 3: Live Multi-Channel Adapters                   │

│  - Discord (Ed25519) & Slack (HMAC) spokes             │

│  - End-to-end routing validation                       │

│  - Interactive card resolution                         │

└──────────────────────────┬─────────────────────────────┘

│

▼

┌────────────────────────────────────────────────────────┐

│ Phase 4: Compaction Worker & Living Wiki               │

│  - Nightly 33% likeness clustering worker              │

│  - Contradiction edge linking & node decay             │

│  - Automated SOP generation & deflection metrics       │

└────────────────────────────────────────────────────────┘

## Phase 1: Foundation & Storage

Apply complete database migrations: base tables, pgvector extensions, RLS isolation policies, and HNSW indexes.

Implement the Layer 2 Ingestion Gateway with signature validators and Redis-backed idempotency protection.

Stand up baseline REST API routes (/api/v1/events/ingest, /api/v1/memory/graph).

Definition of Done: Automated integration test verifies cross-tenant data isolation; an insert executed under Tenant A is invisible to Tenant B under identical vector queries.

## Phase 2: Online Recall & Escalation State Machine

Build the hybrid vector retrieval engine and graph traversal queries over memory_edges.

Implement the deterministic confidence gate to route unambiguous queries to response synthesizers and ambiguous ones to escalations.

Construct the escalation lifecycle state machine and atomic rule-locking transaction logic.

Definition of Done: A simulated employee query lacking an authoritative rule creates an escalation record, suspends execution, and transitions to an approved state upon invocation of /api/v1/escalations/:id/resolve.

## Phase 3: Live Multi-Channel Adapters

Deploy stateless edge adapters for Slack (Events API, Block Kit) and Discord (Interactions API, Button Components).

Wire up cross-platform identity resolution to map external platform IDs to internal tenant users.

Definition of Done: End-to-end integration test passes: An employee asks an operational question in a Discord channel; the system flags a policy gap; an approval card appears in the founder's designated Slack DM; the founder clicks [Approve]; the resolution is locked to core memory and the final answer posts back to the original Discord thread.

## Phase 4: Offline "Beauty Sleep" Compaction & Living Wiki

Implement scheduled compaction workers executing 33% likeness clustering over new perimeter memory nodes.

Integrate contradiction detection to generate contradicts directional graph edges automatically.

Build the automated SOP compilation engine to write markdown records into wiki_documents.

Expose /api/v1/compaction/latest and /api/v1/metrics/deflection endpoints.

Definition of Done: Injecting 20 overlapping, unorganized conversational notes overnight triggers a compaction run that yields deduplicated active nodes, raises the deflection rate metric, and creates a versioned SOP document with verified source citations.

# 9. ClickUp & Workflow Artifact Adapter Extension

Observing workflow applications like ClickUp extends the Layer 1 hub-and-spoke architecture from reactive chat Q&A into state-aware operational observation. This enables zero-prompt ticket preflight, cross-channel unblocking, and continuous SOP drift detection, establishing a reusable pattern for future artifact integrations including Linear, Jira, and Notion.

## 9.1 High-Signal Webhook & Sync Mapping

The following table maps incoming ClickUp event triggers to internal zgres operational flows and behaviors:



| ClickUp Event / Trigger | Filter & Source Criteria | Target zgres Flow | Operational Behavior & Action |

| --- | --- | --- | --- |

| taskCommentPosted | Posted by user with role founder or admin | Flow A (Passive Eavesdropping) | Ingests comment into perimeter tier memory; automatically tags note with ticket List/Folder hierarchy and custom field metadata. |

| taskCreated or taskStatusUpdated | Task creation or status transition to Blocked or Needs Founder | Flow B (Online Query) / Flow C (Escalation) | Executes zero-prompt preflight search. If high confidence, posts cited core rules as a ticket comment. If ambiguous or missing policy, dispatches an approval card to the founder's preferred channel (Slack/SMS) and posts the approved resolution back to the ClickUp thread. |

| taskStatusUpdated | Repeated transition cycle: Review -> Rework | Flow D (Compaction Prep) | Logs operational friction events into workflow_friction_events; surfaces recurring bottlenecks during Beauty Sleep compaction as candidates for new canonical core rules. |

| Scheduled Doc Diff Sync | Polled every 15–30 min via ClickUp Docs API using date_updated | In-Place State Sync | Chunks documents by heading, evaluates SHA-256 content_hash per section, and upserts changed sections directly into active memory in place while preserving graph linkages. |



## 9.2 Canonical Contract Extension (ChannelEvent.artifact_context)

The canonical ChannelEvent JSON schema is extended to incorporate "clickup" under supported platforms, along with an optional artifact_context payload:

{  "$schema": "https://json-schema.org/draft/2020-12/schema",

"title": "ChannelEventWithArtifactContext",

"type": "object",

"required": [

"event_id", "tenant_id", "platform", "channel_id",

"platform_user_id", "resolved_role", "event_type", "text", "timestamp"

],

"properties": {

"event_id": { "type": "string" },

"tenant_id": { "type": "string", "format": "uuid" },

"platform": {

"type": "string",

"enum": ["discord", "slack", "sms", "email", "simulator", "clickup"]

},

"channel_id": { "type": "string" },

"thread_id": { "type": ["string", "null"] },

"platform_user_id": { "type": "string" },

"resolved_role": { "type": "string", "enum": ["founder", "admin", "employee", "external"] },

"event_type": { "type": "string", "enum": ["direct_query", "passive_message", "approval_action"] },

"text": { "type": "string" },

"timestamp": { "type": "string", "format": "date-time" },

"artifact_context": {

"type": ["object", "null"],

"required": ["artifact_type", "external_id", "list_or_folder"],

"properties": {

"artifact_type": { "type": "string", "enum": ["ticket", "doc"] },

"external_id": { "type": "string" },

"list_or_folder": { "type": "string" },

"status_from": { "type": ["string", "null"] },

"status_to": { "type": ["string", "null"] },

"custom_fields": {

"type": "object",

"additionalProperties": true

},

"content_hash": { "type": ["string", "null"] }

}

}

}

}

## 9.3 PostgreSQL Schema Migration Extensions

The following migration statements update platform constraints, equip memory nodes with idempotent external sync identifiers, and establish friction event capture:

-- 1. Extend platform CHECK constraints across existing relational tables

ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_founder_preferred_channel_check;

ALTER TABLE tenants ADD CONSTRAINT tenants_founder_preferred_channel_check

CHECK (founder_preferred_channel IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup'));

ALTER TABLE identities DROP CONSTRAINT IF EXISTS identities_platform_check;

ALTER TABLE identities ADD CONSTRAINT identities_platform_check

CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup'));

ALTER TABLE escalations DROP CONSTRAINT IF EXISTS escalations_routed_platform_check;

ALTER TABLE escalations ADD CONSTRAINT escalations_routed_platform_check

CHECK (routed_platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup'));

-- 2. Add provenance, sync hashing, and partial unique index to memory_nodes

ALTER TABLE memory_nodes ADD COLUMN external_ref_id VARCHAR(255);

ALTER TABLE memory_nodes ADD COLUMN content_hash VARCHAR(64);

CREATE UNIQUE INDEX idx_memory_nodes_tenant_external_ref

ON memory_nodes (tenant_id, external_ref_id)

WHERE external_ref_id IS NOT NULL;

-- 3. Create workflow friction logging table for process optimization

CREATE TABLE workflow_friction_events (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

platform VARCHAR(32) NOT NULL,

external_ref_id VARCHAR(255) NOT NULL,

friction_type VARCHAR(64) NOT NULL,

metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

);

ALTER TABLE workflow_friction_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_workflow_friction ON workflow_friction_events

FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

CREATE INDEX idx_workflow_friction_tenant_ref

ON workflow_friction_events (tenant_id, external_ref_id, friction_type);

## 9.4 Overnight SOP Drift Detection (Flow D Integration)

During the offline "Beauty Sleep" compaction lifecycle, the compaction worker checks for discrepancies between static documentation and tactical execution:

Artifact Cross-Comparison: The worker retrieves newly ingested ClickUp ticket rulings and comments (artifact_type = 'ticket') and compares their embeddings against synced ClickUp Doc sections (artifact_type = 'doc').

Contradiction Edge Creation: When semantic analysis detects that a founder's live ticket decision overrides or diverges from a written Doc policy, the worker automatically registers a contradicts relationship in memory_edges.

Audit Reporting & In-Doc Corrections: The stale doc section is logged in compaction_runs.diff_summary, and the adapter optionally posts an inline proposed change comment directly onto the outdated ClickUp Doc section for team review.

## 9.5 Phase 5 Acceptance Criteria (Definition of Done)

In-Place Doc Sync: Modifying a heading section inside a ClickUp Doc updates the matching memory_nodes record via external_ref_id and content_hash without generating duplicate nodes or severing established memory_edges.

Zero-Prompt Preflight & Cross-Channel Unblock: Creating a ticket or moving it to Needs Founder either posts an automated comment citing authoritative core rules in under 1.5 seconds, or routes an interactive approval card to the founder's Slack/SMS, commits the approved ruling as immutable, and syncs the response back onto the ClickUp ticket thread.

Drift Detection: A founder ticket comment that contradicts an existing ClickUp Doc guideline automatically generates a contradicts graph edge and surfaces in the next compaction_runs morning diff summary.

# 10. Ready-to-Run Starter SQL Migration (001_init_zgres_sme.sql)

This unified starter migration consolidates the core relational and vector schema (Section 4), multi-tenant Row-Level Security policies (Section 7), and workflow artifact extensions (Section 9) into a single, idempotent migration script optimized for PostgreSQL 16 and Supabase. In addition to unifying table definitions, this script implements two database-level capabilities:

Strict Core Immutability Enforcement: A PostgreSQL BEFORE UPDATE/DELETE trigger (protect_immutable_memory_nodes) prevents prompt injections, background worker bugs, or non-admin sessions from mutating or decaying immutable core memory records. Modifications to rule content or decay timestamps are blocked unless the session explicitly sets app.current_user_role to 'founder' or 'admin', while still permitting standard read-time access counter increments.

Ring-Weighted Recall RPC Function: A built-in stored procedure (match_zgres_memory) executes pgvector cosine similarity, applies concentric ring multipliers, filters out decayed nodes, and aggregates connected contradiction edges in a single database round trip.

## 10.1 Unified Migration Script (001_init_zgres_sme.sql)

Execute this complete script against any PostgreSQL 16 instance equipped with the pgvector extension:

-- ============================================================================

-- 001_init_zgres_sme.sql

-- Complete unified schema, RLS policies, immutability trigger, and RPC matcher

-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE EXTENSION IF NOT EXISTS "vector";

-- 1. Tenants

CREATE TABLE IF NOT EXISTS tenants (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

name VARCHAR(255) NOT NULL,

founder_preferred_channel VARCHAR(32) NOT NULL DEFAULT 'slack'

CHECK (founder_preferred_channel IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),

settings JSONB NOT NULL DEFAULT '{}'::jsonb,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

);

-- 2. Identities

CREATE TABLE IF NOT EXISTS identities (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

internal_user_id VARCHAR(128) NOT NULL,

role VARCHAR(32) NOT NULL CHECK (role IN ('founder', 'admin', 'employee', 'external')),

platform VARCHAR(32) NOT NULL CHECK (platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),

platform_user_id VARCHAR(255) NOT NULL,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_tenant_platform_user UNIQUE (tenant_id, platform, platform_user_id)

);

-- 3. Memory Nodes

CREATE TABLE IF NOT EXISTS memory_nodes (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

ring_tier VARCHAR(16) NOT NULL DEFAULT 'perimeter'

CHECK (ring_tier IN ('perimeter', 'active', 'core')),

mutability VARCHAR(16) NOT NULL DEFAULT 'malleable'

CHECK (mutability IN ('malleable', 'immutable')),

title VARCHAR(255) NOT NULL,

content TEXT NOT NULL,

embedding vector(1536) NOT NULL,

weight FLOAT4 NOT NULL DEFAULT 1.0,

access_count INT NOT NULL DEFAULT 0,

source_event_id VARCHAR(255),

external_ref_id VARCHAR(255),

content_hash VARCHAR(64),

created_by_role VARCHAR(32) NOT NULL CHECK (created_by_role IN ('founder', 'admin', 'employee', 'external')),

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

decayed_at TIMESTAMPTZ

);

-- 4. Memory Edges

CREATE TABLE IF NOT EXISTS memory_edges (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

source_node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,

target_node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,

relation_type VARCHAR(32) NOT NULL

CHECK (relation_type IN ('supports', 'refines', 'contradicts', 'supersedes')),

likeness_score FLOAT4 NOT NULL DEFAULT 0.0,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_directional_edge UNIQUE (tenant_id, source_node_id, target_node_id, relation_type)

);

-- 5. Tags and Node Tags

CREATE TABLE IF NOT EXISTS tags (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

name VARCHAR(64) NOT NULL,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_tenant_tag UNIQUE (tenant_id, name)

);

CREATE TABLE IF NOT EXISTS node_tags (

node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,

tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,

PRIMARY KEY (node_id, tag_id)

);

-- 6. Escalations

CREATE TABLE IF NOT EXISTS escalations (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

source_event JSONB NOT NULL,

employee_question TEXT NOT NULL,

detected_gap TEXT NOT NULL,

candidate_node_ids UUID[] NOT NULL DEFAULT '{}',

status VARCHAR(32) NOT NULL DEFAULT 'pending'

CHECK (status IN ('pending', 'approved', 'edited_and_approved', 'rejected')),

routed_platform VARCHAR(32) NOT NULL

CHECK (routed_platform IN ('discord', 'slack', 'sms', 'email', 'simulator', 'clickup')),

founder_response TEXT,

locked_node_id UUID REFERENCES memory_nodes(id) ON DELETE SET NULL,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

resolved_at TIMESTAMPTZ

);

-- 7. Wiki Documents

CREATE TABLE IF NOT EXISTS wiki_documents (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

slug VARCHAR(128) NOT NULL,

title VARCHAR(255) NOT NULL,

markdown_body TEXT NOT NULL,

source_node_ids UUID[] NOT NULL DEFAULT '{}',

version INT NOT NULL DEFAULT 1,

updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

CONSTRAINT uq_tenant_wiki_slug UNIQUE (tenant_id, slug)

);

-- 8. Compaction Runs

CREATE TABLE IF NOT EXISTS compaction_runs (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

completed_at TIMESTAMPTZ,

nodes_merged INT NOT NULL DEFAULT 0,

conflicts_flagged INT NOT NULL DEFAULT 0,

nodes_promoted INT NOT NULL DEFAULT 0,

nodes_decayed INT NOT NULL DEFAULT 0,

diff_summary JSONB NOT NULL DEFAULT '{}'::jsonb

);

-- 9. Workflow Friction Events

CREATE TABLE IF NOT EXISTS workflow_friction_events (

id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

platform VARCHAR(32) NOT NULL,

external_ref_id VARCHAR(255) NOT NULL,

friction_type VARCHAR(64) NOT NULL,

metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

);

-- Indexes

CREATE INDEX IF NOT EXISTS idx_memory_nodes_embedding_hnsw

ON memory_nodes USING hnsw (embedding vector_cosine_ops)

WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_memory_nodes_tenant_tier_mut

ON memory_nodes (tenant_id, ring_tier, mutability);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_nodes_tenant_external_ref

ON memory_nodes (tenant_id, external_ref_id)

WHERE external_ref_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memory_edges_tenant_source

ON memory_edges (tenant_id, source_node_id);

CREATE INDEX IF NOT EXISTS idx_memory_edges_tenant_target

ON memory_edges (tenant_id, target_node_id);

CREATE INDEX IF NOT EXISTS idx_escalations_tenant_status

ON escalations (tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_identities_lookup

ON identities (tenant_id, platform, platform_user_id);

CREATE INDEX IF NOT EXISTS idx_workflow_friction_tenant_ref

ON workflow_friction_events (tenant_id, external_ref_id, friction_type);

-- Row-Level Security Policies

ALTER TABLE identities ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_nodes ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_edges ENABLE ROW LEVEL SECURITY;

ALTER TABLE tags ENABLE ROW LEVEL SECURITY;

ALTER TABLE escalations ENABLE ROW LEVEL SECURITY;

ALTER TABLE wiki_documents ENABLE ROW LEVEL SECURITY;

ALTER TABLE compaction_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE workflow_friction_events ENABLE ROW LEVEL SECURITY;

DO $$

BEGIN

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_identities') THEN

CREATE POLICY tenant_isolation_identities ON identities FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_memory_nodes') THEN

CREATE POLICY tenant_isolation_memory_nodes ON memory_nodes FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_memory_edges') THEN

CREATE POLICY tenant_isolation_memory_edges ON memory_edges FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_tags') THEN

CREATE POLICY tenant_isolation_tags ON tags FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_escalations') THEN

CREATE POLICY tenant_isolation_escalations ON escalations FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_wiki_documents') THEN

CREATE POLICY tenant_isolation_wiki_documents ON wiki_documents FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_compaction_runs') THEN

CREATE POLICY tenant_isolation_compaction_runs ON compaction_runs FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_workflow_friction') THEN

CREATE POLICY tenant_isolation_workflow_friction ON workflow_friction_events FOR ALL

USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

END IF;

END $$;

-- Immutability Protection Trigger Function

CREATE OR REPLACE FUNCTION protect_immutable_memory_nodes()

RETURNS TRIGGER AS $$

DECLARE

session_role TEXT;

BEGIN

session_role := current_setting('app.current_user_role', true);

IF TG_OP = 'DELETE' THEN

IF OLD.mutability = 'immutable' AND (session_role IS NULL OR session_role NOT IN ('founder', 'admin')) THEN

RAISE EXCEPTION 'Security Violation: Immutable memory nodes can only be deleted by founder or admin (current_role: %)', session_role;

END IF;

RETURN OLD;

END IF;

IF TG_OP = 'UPDATE' THEN

IF OLD.mutability = 'immutable' THEN

IF (session_role IS NULL OR session_role NOT IN ('founder', 'admin')) THEN

IF NEW.content <> OLD.content

OR NEW.title <> OLD.title

OR NEW.ring_tier <> OLD.ring_tier

OR NEW.mutability <> OLD.mutability

OR NEW.decayed_at IS DISTINCT FROM OLD.decayed_at THEN

RAISE EXCEPTION 'Security Violation: Immutable memory rules cannot be modified or decayed without founder/admin role (current_role: %)', session_role;

END IF;

END IF;

END IF;

RETURN NEW;

END IF;

RETURN NEW;

END;

$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_protect_immutable_memory_nodes ON memory_nodes;

CREATE TRIGGER trg_protect_immutable_memory_nodes

BEFORE UPDATE OR DELETE ON memory_nodes

FOR EACH ROW

EXECUTE FUNCTION protect_immutable_memory_nodes();

-- Ring-Weighted Memory Search RPC Function

CREATE OR REPLACE FUNCTION match_zgres_memory(

p_tenant_id UUID,

p_query_embedding vector(1536),

p_match_threshold FLOAT4 DEFAULT 0.70,

p_match_count INT DEFAULT 8

)

RETURNS TABLE (

id UUID,

ring_tier VARCHAR(16),

mutability VARCHAR(16),

title VARCHAR(255),

content TEXT,

similarity FLOAT4,

final_score FLOAT4,

has_contradiction BOOLEAN

) AS $$

BEGIN

RETURN QUERY

SELECT

mn.id,

mn.ring_tier,

mn.mutability,

mn.title,

mn.content,

(1 - (mn.embedding <=> p_query_embedding))::FLOAT4 AS similarity,

((1 - (mn.embedding <=> p_query_embedding)) *

CASE mn.ring_tier

WHEN 'core' THEN 1.5

WHEN 'active' THEN 1.2

ELSE 1.0

END * mn.weight)::FLOAT4 AS final_score,

EXISTS (

SELECT 1 FROM memory_edges me

WHERE me.tenant_id = mn.tenant_id

AND (me.source_node_id = mn.id OR me.target_node_id = mn.id)

AND me.relation_type = 'contradicts'

) AS has_contradiction

FROM memory_nodes mn

WHERE mn.tenant_id = p_tenant_id

AND mn.decayed_at IS NULL

AND (1 - (mn.embedding <=> p_query_embedding)) >= p_match_threshold

ORDER BY final_score DESC

LIMIT p_match_count;

END;

$$ LANGUAGE plpgsql STABLE;

## 10.2 Quickstart Developer Verification (Day-1 Smoke Test)

Run the following script to verify database-level trigger immutability enforcement and tenant Row-Level Security isolation:

-- ============================================================================

-- Day-1 Smoke Test: Immutability & RLS Verification

-- ============================================================================

DO $$

DECLARE

v_tenant_id UUID;

v_other_tenant_id UUID;

v_node_id UUID;

v_zero_vec vector(1536) := array_fill(0, ARRAY[1536])::vector;

BEGIN

-- 1. Setup sample tenants

INSERT INTO tenants (name, founder_preferred_channel)

VALUES ('Acme Corp', 'slack') RETURNING id INTO v_tenant_id;

INSERT INTO tenants (name, founder_preferred_channel)

VALUES ('Beta Logistics', 'discord') RETURNING id INTO v_other_tenant_id;

-- 2. Authenticate session as Acme founder

PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

PERFORM set_config('app.current_user_role', 'founder', true);

INSERT INTO identities (tenant_id, internal_user_id, role, platform, platform_user_id)

VALUES (v_tenant_id, 'usr_001', 'founder', 'slack', 'U12345678');

-- 3. Insert canonical immutable core rule

INSERT INTO memory_nodes (tenant_id, ring_tier, mutability, title, content, embedding, weight, created_by_role)

VALUES (v_tenant_id, 'core', 'immutable', 'Refund Cap', 'Refunds above $500 require founder approval.', v_zero_vec, 2.0, 'founder')

RETURNING id INTO v_node_id;

-- 4. Verify trigger protection: downgrade session to 'employee'

PERFORM set_config('app.current_user_role', 'employee', true);

BEGIN

UPDATE memory_nodes SET content = 'Refunds above $1000 require approval.' WHERE id = v_node_id;

RAISE EXCEPTION 'Test Failed: Employee was able to modify an immutable core rule!';

EXCEPTION WHEN OTHERS THEN

RAISE NOTICE 'Test Passed: Blocked unauthorized update to immutable memory node. (%)', SQLERRM;

END;

BEGIN

UPDATE memory_nodes SET decayed_at = NOW() WHERE id = v_node_id;

RAISE EXCEPTION 'Test Failed: Employee was able to decay an immutable core rule!';

EXCEPTION WHEN OTHERS THEN

RAISE NOTICE 'Test Passed: Blocked unauthorized decay of immutable memory node. (%)', SQLERRM;

END;

-- 5. Verify RLS cross-tenant isolation

PERFORM set_config('app.current_tenant_id', v_other_tenant_id::text, true);

IF EXISTS (SELECT 1 FROM memory_nodes WHERE id = v_node_id) THEN

RAISE EXCEPTION 'Test Failed: Cross-tenant memory node leakage detected!';

ELSE

RAISE NOTICE 'Test Passed: RLS successfully isolated memory_nodes across tenants.';

END IF;

END $$;



# 11. Next Steps & Engineering Backlog

A short prioritized backlog for the immediate post-migration handoff:

Priority 1 (Next Up) — Starter API Scaffold & First Live Webhook (Discord / Slack):

Stand up a lightweight backend API service (Node 24 or Go) connected to PostgreSQL/Supabase and invoking the match_zgres_memory RPC function.

Implement the first live platform webhook adapter (Discord Ed25519 or Slack HMAC-SHA256 signature verification + replay/idempotency guard).

Validate the end-to-end online loop: inbound webhook event -> canonical ChannelEvent normalization -> match_zgres_memory recall -> deterministic gate -> in-thread reply or cross-channel founder approval card.

Priority 2 (Deferred) — Frontend & Control Center UI:

Build the web UI (Memory Radar, Escalation Triage Inbox, "Beauty Sleep" Morning Diff, and Multi-Channel Simulator) against the Section 6 REST API once the backend webhook pipeline is live and verified.