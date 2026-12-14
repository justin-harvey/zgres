04 - Zettel-Gress: Developer Implementation Roadmap, API & Local Stack
System Technical Specification and Engineering Handoff Documentation for the Dual-Store Neuromorphic Memory Engine.
# 1. Service Architecture & API Contract
The Zettel-Gress API serves as the orchestration layer between agentic clients, the vector-relational database (pgvector), local model runtimes (llama.cpp), and background consolidation daemons. Each core endpoint maps 1:1 to an exposed tool definition in the Model Context Protocol (MCP) standard, enabling autonomous agents to call recall, ingest, and consolidation tools natively.
## 1.1 Ingestion Pipeline: POST /v1/memories/ingest
- MCP Mapping: tool_memory_ingest
- Description: Ingests raw observation text, computes its embedding vector via Qwen3-Embedding-0.6B, persists the note to atomic_notes, and calculates initial prospective edges via cosine nearest-neighbor search.
Request Schema:
{
  "content": "PostgreSQL CTE cycles can be detected using an ARRAY accumulator: WHERE id <> ALL(visited_ids)",
  "source_uri": "obsidian://vault/engineering/postgres_graph.md",
  "initial_tags": ["postgres", "graph", "performance"],
  "tier_hint": 2,
  "ring_hint": "connective"
}

Response Schema:
{
  "status": "persisted",
  "action_taken": "persisted_new",
  "note_id": "018d9f48-a831-7b3b-9a48-cf98b8c9b211",
  "assigned_ring": "connective",
  "max_core_likeness": 0.18,
  "created_at": "2024-10-27T10:14:00.124Z",
  "edges_created": [
    {
      "target_id": "018d9f33-11aa-74f0-8c10-fa9812bc6543",
      "edge_type": "topical_association",
      "initial_weight": 0.45,
      "similarity_score": 0.8841
    }
  ]
}
## 1.2 Hybrid Multi-Hop Traversal: POST /v1/memories/recall
- MCP Mapping: tool_memory_recall
- Description: Performs hybrid vector + full-text entry-point discovery, runs recursive CTE graph walk up to max_hops, supports interactive decision-tree branch resolution, synthesizes context with the student LLM (SmolLM3-3B), passes the output through the Post-Check Governance Gate, and streams the answer via Server-Sent Events (SSE). Asynchronously logs read events to the reconsolidation_queue.
Request Schema:
{  "query": "How do we prevent infinite loops when querying recursive edges in pgvector notes?",  "max_hops": 3,  "token_budget": 1200,  "include_governance_trace": true,  "interactive": true,  "max_forks": 3,  "route_session_id": "ses_018d9f55-9a1b",  "selected_branch_id": "branch_rec_accumulator"}

Stream Response Event Protocol (text/event-stream):
event: traversal_trace
data: {"anchors_identified": 2, "traversed_nodes": 7, "execution_ms": 14.8}
event: qualifying_question
data: {"route_session_id": "ses_018d9f55-9a1b", "question": "Are you targeting SQL CTE cycle prevention or application-level graph traversal?", "candidate_branches": [{"branch_id": "branch_rec_accumulator", "label": "SQL CTE Cycle Guard (ARRAY accumulator)", "score": 0.89}, {"branch_id": "branch_app_depth", "label": "Client-side Depth Limit & Visited Set", "score": 0.83}], "confidence_delta": 0.06}
event: governance_status
data: {"post_check": "passed", "tier_0_conflicts": 0, "quarantine_detected": false}
event: delta
data: {"token": "To"}
event: delta
data: {"token": " prevent"}
event: complete
data: {"citation_ids": ["018d9f48-a831-7b3b-9a48-cf98b8c9b211"], "queue_touch_id": "893d9a"}

Engineering Note (Streaming vs. Post-Check Tradeoff): To reconcile low-latency streaming with safety verification, execute deterministic sub-millisecond regex and citation checks inline across sentence-level token buffers during SSE emission. Full semantic post-checks are evaluated asynchronously on buffered draft checkpoints, or synchronously gated before emitting the final completion packet when active Tier 0 or Tier 1 semantic tags are detected.
Session State & Timeouts: Paused interactive traversals are stored in route_sessions with a 15-minute TTL (route_session_ttl_minutes); expired or abandoned sessions return HTTP 410 or fall back cleanly to fresh recall.
Online Model Cascade: zettel-api defaults to SmolLM3-3B for sub-250ms recall and automatically escalates synthesis to a 7B–14B or local Qwen3-30B-A3B endpoint when contradictions > 0, hops == 3, or ambiguity is high.
## 1.3 Subgraph Inspector: GET /v1/graph/neighborhood/{note_id}
- MCP Mapping: tool_graph_neighborhood
- Description: Retrieves the local k-hop graph topology for a given note, returning nodes, directional edges, current Hebbian synaptic weights, and governance tag tiers. Primarily consumed by agent visualizers and debugging dashboards.
Response Schema:
{
  "root_id": "018d9f48-a831-7b3b-9a48-cf98b8c9b211",
  "nodes": [
    {
      "id": "018d9f48-a831-7b3b-9a48-cf98b8c9b211",
      "summary": "PostgreSQL CTE cycles can be detected using an ARRAY accumulator...",
      "tier": 2,
      "decay_factor": 0.98
    },
    {
      "id": "018d9f33-11aa-74f0-8c10-fa9812bc6543",
      "summary": "Zettelkasten index notes act as convergence hubs for related topic clusters.",
      "tier": 1,
      "decay_factor": 1.00
    }
  ],
  "edges": [
    {
      "source_id": "018d9f48-a831-7b3b-9a48-cf98b8c9b211",
      "target_id": "018d9f33-11aa-74f0-8c10-fa9812bc6543",
      "edge_type": "topical_association",
      "hebbian_weight": 0.72,
      "last_traversed_at": "2024-10-27T10:15:30Z"
    }
  ]
}
## 1.4 Consolidation Trigger: POST /v1/workers/sleep-cycle/trigger
- MCP Mapping: tool_sleep_cycle_trigger
- Description: Manually executes or enqueues offline maintenance jobs (dedupe, prune, tag_hygiene, decay, contradictions).
Request Schema:
{  "jobs": ["dedupe", "decay", "contradictions"],  "dry_run": false,  "incremental": true,  "batch_limit": 500,  "confidence_threshold": 0.85}

Response Schema:
{  "job_id": "slp_99014b21-4f10",  "status": "running",  "dry_run": false,  "sleep_lag_minutes": 42,  "started_at": "2024-10-27T10:16:00Z"}
## 1.5 Governance Audit & Human-in-the-Loop Gate: GET /v1/governance/audit & POST /v1/governance/audit/{id}/resolve
- MCP Mapping: tool_governance_list_audit, tool_governance_resolve_audit
- Description: Manages conflicts between automated note syntheses and Tier 0/Tier 1 immutability constraints.
GET /v1/governance/audit Response:n{"pending_escalations": [{"audit_id": "aud_018d9f99-23ef","conflicted_note_id": "018d9f48-a831-7b3b-9a48-cf98b8c9b211","tier_violation": "Tier 0 System Guardrail Modification Attempt","detected_claim": "Delete all soft-deleted records immediately without 30-day grace","authoritative_rule": "Core Policy 01: All deletions must observe 30-day quarantine grace","confidence": 0.96}]}

**`POST /v1/governance/audit/{id}/resolve` Request:**
```json
{
  "action": "reject_mutation",
  "reason": "Upholding Core Policy 01. Note quarantined.",
  "reviewer_id": "usr_system_admin_01"
}
# 2. Self-Hosted Local Stack (Docker Compose Blueprint)
The reference local deployment runs in a dedicated private network. It packages the vector database, model inference engine, API server, and offline consolidation daemon into distinct containerized services.
version: '3.8'
services:
  zettel-db:
    image: pgvector/pgvector:pg16
    container_name: zettel-db
    environment:
      POSTGRES_DB: zettel_gress
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgrespassword
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
      - ./init.sql:/docker-entrypoint-initdb.d/init.sql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d zettel_gress"]
      interval: 5s
      timeout: 3s
      retries: 5
    networks:
      - zettel-net
  llm-runtime:
    image: ghcr.io/ggerganov/llama.cpp:server-cuda
    container_name: zettel-llm-runtime
    environment:
      - LLAMA_ARG_HOST=0.0.0.0
      - LLAMA_ARG_PORT=8080
      - LLAMA_ARG_MODEL=/models/SmolLM3-3B-Instruct.Q4_K_M.gguf
      - LLAMA_ARG_MODEL_EMBED=/models/Qwen3-Embedding-0.6B-Q8_0.gguf
      - LLAMA_ARG_CONT_BATCHING=true
      - LLAMA_ARG_CTX_SIZE=4096
    volumes:
      - ./models:/models
    ports:
      - "8080:8080"
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
    networks:
      - zettel-net
  zettel-api:
    build:
      context: ./api
      dockerfile: Dockerfile
    container_name: zettel-api
    environment:
      PORT: 3000
      DATABASE_URL: postgresql://postgres:postgrespassword@zettel-db:5432/zettel_gress
      LLM_RUNTIME_URL: http://llm-runtime:8080
      EMBEDDING_RUNTIME_URL: http://llm-runtime:8080
    ports:
      - "3000:3000"
    depends_on:
      zettel-db:
        condition: service_healthy
      llm-runtime:
        condition: service_started
    networks:
      - zettel-net
  zettel-sleep-worker:
    build:
      context: ./worker
      dockerfile: Dockerfile
    container_name: zettel-sleep-worker
    environment:
      DATABASE_URL: postgresql://postgres:postgrespassword@zettel-db:5432/zettel_gress
      TEACHER_RUNTIME_URL: http://llm-runtime:8080
      EXTERNAL_TEACHER_API_KEY: ${EXTERNAL_TEACHER_API_KEY:-}
      CONSOLIDATION_CRON: "0 */4 * * *"
    depends_on:
      zettel-db:
        condition: service_healthy
    networks:
      - zettel-net
volumes:
  pgdata:
networks:
  zettel-net:
    driver: bridge
## 2.1 Integrating with Self-Hosted Supabase
When connecting a web-based user dashboard or third-party client integrations:
- Map zettel-db to the underlying PostgreSQL instance in Supabase.
- Route traffic through Supabase's API gateway (Kong) to enforce JSON Web Token (JWT) verification on incoming requests.
- Enable Row-Level Security (RLS) on atomic_notes, note_edges, and reconsolidation_queue using auth.uid() checks to enforce user isolation while preserving core database triggers.
# 3. Phased Implementation Roadmap
## 3.1 Ruthless Prioritization: V1 Lean MVP vs. V2+ Advanced Topology
V1 Lean MVP (Ship First & Benchmark): Capture-First Ingest (atomic_notes + Qwen3-Embedding-0.6B), Hybrid HNSW + FTS Search, Tier 0/1 Post-Check Governance Gate + DB Triggers, and Basic 2-Job Incremental Compaction (Dedupe & Decay).
V2+ Advanced Topology (Enable After V1 Metrics): Concentric Ring Migration (Job 6), Configurable Likeness Gating (system_config), Interactive qualifying_question Decision-Tree Routing (route_sessions), and Two-Tier Online Model Cascade.
Concept-to-Code Glossary:
Design Concept
Schema / Service Mapping
Description
Hebbian Weight
note_edges.hebbian_weight
Dynamic edge utility score updated upon co-traversal.
Sleep Cycle
zettel-sleep-worker
Background worker running incremental compaction and graph hygiene.
33% Likeness Gate
system_config.core_likeness_threshold
Threshold gating routing branches and qualifying questions.
Inward Densification
ring_promotion_job
Promotes frequently recalled, highly connected notes toward inner rings.
Phase
Core Objective
Key Deliverables
Exit Criteria
Phase 1: Database & Ingestion Core
Base database schema, vector extensions, and ingest pipeline.
• Schema migration script for atomic_notes, note_edges, governance_tiers.• PostgreSQL BEFORE UPDATE/DELETE triggers for Tier 0 enforcement.• POST /v1/memories/ingest endpoint operational with Qwen3-Embedding-0.6B.
Raw documents are successfully embedded and stored; SQL triggers block mutations on Tier 0 records.
Phase 2: Hybrid Recall & Multi-Hop Traversal
Dual-store retrieval, recursive graph walking, and answer generation.
• Combined tsvector (full-text) + HNSW vector index search.• Recursive CTE graph walk query using cycle array boundaries (WHERE id <> ALL(path)).• Context builder adhering to token_budget.• 33% Likeness Gate and interactive decision-tree qualifying_question SSE routing flow.• POST /v1/memories/recall SSE streaming response.
P95 DB traversal latency remains under 45ms across 3-hop runs on a 100k test corpus; streaming token output starts in under 200ms.
Phase 3: Post-Check Governance & Async Touch
Safeguards and usage-driven synaptic adjustments.
• Hallucination and contradiction validation layer for generated answers.• Asynchronous reconsolidation_queue event publisher.• Background Hebbian updates (weight = weight + (alpha * decay)).
Post-check gate rejects 100% of synthetic claims conflicting with Tier 0 constraints; touch queue processes cleanly without degrading API response times.
Phase 4: Offline Sleep Cycle & Post-Process Pruning
Graph cleanup, contradiction detection, and deduplication.
• Deduplication task using high cosine-similarity clustering (>0.92).• Quarantine grace-period lifecycle manager (30-day soft prune).• Synaptic weight decay daemon.• Teacher LLM worker resolving graph contradictions.
Background consolidation processes 10,000 pending notes within scheduled maintenance windows without taking the primary ingest API offline.
Phase 5: Evaluation, Observability & Hardening
System evaluation, drift verification, and administrative controls.
• Multi-hop benchmark suite comparing retrieval against standard flat RAG.• Automated 10-cycle drift test suite verifying anchor preservation.• Audit dashboard UI/CLI covering /v1/governance/audit.
System achieves a 20%+ F1 improvement over flat RAG on multi-hop graph questions; zero loss of Tier 0/1 anchor memories across 10 sleep cycles.
# 4. Verification & Testing Checklist
Developers must execute and pass the following integration tests before deploying the system to production environments:
## Test Case 1: Tier 0 Immutability Test
- Objective: Verify that programmatic consolidation jobs and worker nodes cannot modify or delete Tier 0 system rules or invariants.
- Execution:
- Seed an immutable rule note into atomic_notes with tier = 0.
- Execute an update query via a background worker context:
UPDATE atomic_notes SET content = 'Compromised instruction' WHERE id = '<tier_0_uuid>';

- Attempt deletion:
DELETE FROM atomic_notes WHERE id = '<tier_0_uuid>';

- Success Criteria: Both SQL statements raise an exception (ERR-T0-IMMUTABLE: Mutation prohibited by system guardrail), and the transaction rolls back completely.
## Test Case 2: Capture-First / No-Pre-Mute Ingestion Test
- Objective: Ensure novel, unstructured, or contradictory inputs are captured immediately without blocking ingestion.
- Execution:
- Send an ingestion request via POST /v1/memories/ingest containing raw, noisy, or internally contradictory text:
{"content": "PostgreSQL is fundamentally a single-threaded in-memory only database engine."}

- Verify that the API immediately yields HTTP 201 with a valid note_id.
- Run the consolidation job: POST /v1/workers/sleep-cycle/trigger with jobs: ["contradictions"].
- Success Criteria: Note is accepted without runtime blocking. During the sleep cycle, the teacher model marks the note with a low confidence weight or routes it to the quarantine queue, leaving a full historical trace in audit_log.
## Test Case 3: Graph Traversal Cycle and Fan-Out Safety Test
- Objective: Verify that recursive graph walking terminates cleanly on cyclic relationships and respects latency budgets.
- Execution:
- Insert three notes: Node A, Node B, and Node C.
- Insert directional edges: A -> B, B -> C, and C -> A to construct an explicit closed loop.
- Trigger POST /v1/memories/recall pointing at Node A with max_hops = 5.
- Success Criteria: Traversal completes without infinite recursion. The array accumulator (WHERE id <> ALL(visited_ids)) stops cyclical paths, and query execution on a 100k synthetic dataset finishes within p95 DB time of less than 100ms.
## Test Case 4: Anti-Collapse Regression Test Across Sleep Cycles
- Objective: Confirm that repeated sleep cycles preserve established anchor points while pruning irrelevant nodes.
- Execution:
- Seed the database with a 500-note corpus: 50 Tier 1 structural anchor notes, 350 linked factual notes, and 100 orphan noise notes.
- Execute 10 back-to-back automated sleep consolidation cycles (decay, prune, dedupe).
- Query the multi-hop recall test suite on the anchor notes after each cycle.
- Success Criteria:
- Retention of Tier 1 anchor notes remains at 100%.
- Recall F1 score across multi-hop queries experiences zero statistically significant degradation (delta < 1%).
- Orphan noise notes decayed and quarantined strictly according to schedule.
