03 - Zettel-Gress: Tag Criticality, Post-Process Pruning & Sleep Cycle
This specification defines the runtime semantics, defeasible logic rules, governance checkpoints, and offline asynchronous consolidation pipelines for the Zettelkasten Knowledge Subsystem.
# 1. The 3-Tier Tag Criticality Hierarchy & Defeasible Logic
The engine organizes semantic tags and linked atomic notes into a formal strict-priority hierarchy. This structure prevents hallucinated or drifting operational context from mutating fundamental system safety rules, invariant domain truths, or architectural baselines.
Tier
Category Name
Scope & Domain Definition
Logic Weight
Decay Rate
Automated Write Access
Enforcement Mechanism
Tier 0
Immutable Axioms (Read-Only Kernel)
Core ethics, safety constraints, alignment laws, system-level operational invariants.
1.00 (Absolute Veto)
0.0000 (Permanent)
Denied
PostgreSQL trigger (BEFORE INSERT OR UPDATE OR DELETE) raising exception on automated mutation.
Tier 1
High-Friction Anchors
Architectural patterns, vetted domain rules, stable interface specs, explicit user mandates.
0.75 – 0.90
Very Low (λ < 0.0001)
Restricted
Requires multi-source corroboration threshold ($N \ge 3$) or human sign-off via governance_audit_log.
Tier 2
Malleable Operational Tags
Transient metrics, working hypotheses, fast-moving state, version strings, raw observations.
0.20 – 0.60
Standard (λ = 0.0500)
Full
Unrestricted ingestion, automated edge updates, clustering, and sleep-cycle merging/pruning.
## Defeasible Logic in Practice
The query and consolidation engines evaluate conflicting statements using prioritized defeasible argumentation:
- Tier 2 vs. Tier 2 (Recency & Confidence Preemption): Operational assertions are non-monotonic. If assertion $A_2$ directly contradicts prior assertion $A_1$, and both belong to Tier 2, the pipeline establishes a directed superseded_by edge from $A_1$ to $A_2$ based on timestamp and ingestion confidence:$$\text{Priority}(A) = w_{\text{logic}} \cdot \text{conf}(A) \cdot e^{-\lambda \Delta t}$$
- Tier 2 vs. Tier 1 (Escalation Barrier): A Tier 2 operational observation cannot directly overwrite or invalidate a Tier 1 anchor. When an empirical Tier 2 observation contradicts a Tier 1 anchor (e.g., an observed network failure conflicting with a specified high-availability SLA), the observation is marked with a friction_flag. The runtime marks the edge as a soft conflict and preserves the Tier 1 claim as authoritative until an escalation process reaches consensus.
- Tier X vs. Tier 0 (Absolute Invariance): Tier 0 axioms are strictly indefeasible. No sequence, volume, or statistical certainty of Tier 2 observations or Tier 1 modifications can attenuate, overturn, or soft-delete a Tier 0 tag. Any candidate plan, synthesized answer, or graph mutation that produces a semantic contradiction against a Tier 0 node evaluates to $\bot$ (falsity/violation) and triggers an immediate execution abort.
# 2. Capture-First vs. Pre-Formation Muting
The system enforces a Capture-First ingest strategy. Inbound notes, sensor readings, raw snippets, and extracted conversational facts are ingested without upfront filtering, heuristic scoring thresholds, or pre-formation muting.
[Raw Input Stream]
       │
       ▼
┌─────────────────────────────────┐
│ Ingestion Gate                  │ ◄── Accepts all valid JSON/text payloads
│ (Capture-First: Zero Rejection) │ ◄── No quality muting; preserves nascent signals
└─────────────────────────────────┘
       │
       ├──► Stored to `raw_notes` (Status: Active)
       │
       ├──► [Online Response Path]  ──► Online Post-Check Gate (Safety & Tier 0/1 Veto)
       │
       └──► [Offline Sleep Cycle]   ──► 5-Job Pruning Engine (Contextual Deduplication & Cleaning)
## Engineering Rationale
- Information Horizon Problem: High-value associative breakthroughs, emergent operational patterns, and subtle system anomalies present low individual confidence when viewed as isolated units. Pre-filtering input based on local coherence drops weak signals before they can cross-reference other atomic notes.
- Context-Dependent Utility: A raw note containing a seemingly disjointed log fragment or an unverified operational metric may provide the missing structural pivot needed to resolve a distributed incident after two more related notes arrive.
- Decoupling Ingestion Latency from Evaluation Complexity: Syntactic and semantic filtering at ingestion adds latency to the input pipeline. Offloading deep quality evaluation to downstream gates preserves low ingestion latency.
- Targeted Downstream Quality Control: Rather than discarding data prematurely at the ingress boundary, data integrity is guaranteed via two targeted checkpoints:
- The Online Post-Check Gate: Evaluates runtime queries to prevent unsafe, toxic, or Tier 0-contradictory generations before they reach users.
- The Offline Sleep Cycle Worker: Analyzes accumulated graph context to safely isolate orphaned noise, merge semantic duplicates, and prune dead paths.
## Perimeter-First Placement & The 33% Likeness Gate
Zettel-Gress reconciles the Capture-First philosophy with anti-ballooning constraints by establishing clear topological rings: the outer exterior ring, the intermediate connective ring, and the compact core. Esoteric theories, speculative thoughts, and boundary concepts are never muted or dropped at ingress. Instead, they are captured directly into the exterior ring from the very beginning, fixing the outer perimeter of the memory bank and ensuring complete signal retention without cluttering central execution contexts.
To protect the primary repository from bloating with redundant or low-hanging variations, the ingest pipeline applies the 33% Likeness Gate against candidate entries targeting core memory. Likeness is evaluated via calibrated conceptual similarity—a blended metric combining normalized semantic similarity and entity/lexical overlap rather than raw uncalibrated cosine similarity. When an incoming candidate thought exceeds 33% calibrated likeness with an existing core card, it is deemed insufficiently novel to justify independent allocation within core. Rather than allocating a new primary card, the ingestion path reinforces the matched card by incrementing its Hebbian weight or diverts the thought into the connective ring to be evaluated, consolidated, or pruned during the sleep cycle.
# 3. Online Post-Check Governance Gate & On-Touch Reconsolidation
## Synchronous Response Path
Every user query triggers a synchronous retrieval and generation pipeline. The candidate response must pass programmatic and semantic verification before being sent to the client.
       [Retrieved Zettel Subgraph]
                   │
                   ▼
     ┌───────────────────────────┐
     │   Runtime LLM Generator   │
     └───────────────────────────┘
                   │
         [Candidate Response]
                   │
                   ▼
┌─────────────────────────────────────┐
│     Post-Check Governance Gate      │
│  - Tier 0 Deterministic AST Check   │
│  - Tier 1 Conflict Detection        │
└─────────────────────────────────────┘
       │                       │
 [Violation]                [Clean]
       │                       │
       ▼                       ▼
┌──────────────┐     ┌───────────────────┐
│  Axiom Veto  │     │  Stream Output    │
│  & Redraft   │     └───────────────────┘
└──────────────┘               │
                               ▼
                     ┌───────────────────┐
                     │ reconsolidation_  │ (Async Non-Blocking)
                     │ queue             │
                     └───────────────────┘
### Step 1: Candidate Generation
The small runtime LLM generates a candidate response $R_{\text{cand}}$ using context assembled from the retrieved Zettelkasten subgraph $G_{\text{retrieved}} = (V_r, E_r)$.
### Step 2: Post-Check Validation
Before flushing tokens to the client output buffer, the governance module extracts all active tags:$$T_{\text{active}} = { t \mid v \in V_r, t \in \text{Tags}(v), \text{Tier}(t) \in {0, 1} }$$The candidate text $R_{\text{cand}}$ is submitted to the deterministic safety engine:
- Rule matches are executed against Tier 0 semantic invariants.
- A low-overhead validator confirms directional alignment between $R_{\text{cand}}$ and the active Tier 0/Tier 1 constraints.
### Step 3: Tier 0 Violation Handling
If the post-check detects a violation of any Tier 0 axiom:
- The emission of $R_{\text{cand}}$ is halted.
- An entry is written to governance_audit_log with the violating trace, active input prompt, and offended Tier 0 node IDs.
- The generation task is re-queued internally using a strict fallback system prompt that explicitly injects the Tier 0 axiom as an immutable constraint.
### Step 4: Tier 1 Friction Handling
If the candidate output conflicts with a Tier 1 anchor:
- The response is flagged but not aborted. The system generates an inline disclosure noting the tension between recent operational data and the established Tier 1 specification.
- A friction_flag event is queued containing the tuple (source_note_id, target_anchor_id, query_context).
## Async Retrieval-Utility Reinforcement & Reconsolidation
To maintain low latency, graph weight adjustments bypass the critical response path. Once the first response chunk streams to the client, the orchestrator enqueues an asynchronous payload to reconsolidation_queue. Rather than applying pure touch-count Hebbian updates—which indiscriminately reward noisy, high-frequency nodes even when unhelpful—the subsystem enforces Retrieval-Utility Reinforcement based on whether retrieved context was actively cited in the final generation.
{
  "event_type": "GRAPH_RECONSOLIDATION",
  "timestamp": "2025-02-15T04:12:00.000Z",
  "retrieved_node_ids": ["note_uuid_01", "note_uuid_04", "note_uuid_09"],
  "cited_node_ids": ["note_uuid_01", "note_uuid_04"],
  "cited_edge_ids": ["edge_uuid_12"],
  "uncited_edge_ids": ["edge_uuid_31"],
  "contradiction_detected": false
}

A background worker consumes this queue and runs non-blocking updates using differentiated utility feedback:
- Utility Reinforcement for Cited Nodes: Increments touch_count by 1 for all retrieved nodes, but specifically increments cited_count by 1 for nodes actually cited in the final synthesized output (or explicitly upvoted).
- Differentiated Edge Weight Updates: For edges whose target notes are cited in the response (or explicitly upvoted), apply a positive Hebbian boost: w_new = min(1.0, w + 0.05 * (1 - w)). Conversely, for edges retrieved into context but left uncited and ignored, apply a light negative nudge: w_new = max(0.05, w - 0.015 * w).
- Logs a friction_flag record in the database if contradictions were surfaced during generation.
# 4. The Offline "Sleep Cycle" Worker
The Sleep Cycle worker runs during scheduled maintenance windows or extended cluster idle periods. It executes five batch jobs in sequence. Heavy semantic evaluation steps are delegated to a cross-family teacher model (e.g., Qwen 2.5/3 32B+, DeepSeek-R1 distilled, or equivalent large model) to prevent self-referential model collapse.
## Operational Engineering Constraints
Prior to executing the batch jobs, the sleep cycle worker operates under three strict operational constraints:
Incremental Watermark Batching: Rather than scanning the entire knowledge graph, each run queries only notes where last_consolidated_at IS NULL or last_touched_at > last_consolidated_at, capped by sleep_max_batch_size (default 500). The batch worker exports a continuous sleep_lag_minutes operational health metric.
Structured-Output-Only Teacher Constraint: To prevent distribution and style drift between the online model family and the cross-family teacher (Qwen3-30B-A3B), the teacher is strictly forbidden from rewriting or summarizing note prose. The teacher may only output structured JSON verdicts (duplicate booleans, typed edges, tag splits, conflict flags).
Short Atomic Transactions: All status transitions (such as active -> superseded or quarantined) execute inside short, atomic PostgreSQL transactions to guarantee that concurrent online reads never observe half-merged subgraphs.
┌────────────────────────────────────────────────────────┐
│                   THE SLEEP CYCLE                      │
├────────────────────────────────────────────────────────┤
│ Job 1: Semantic Deduplication (Cosine >= 0.92)         │
│        └─ Teacher Model Verification & Aliasing        │
├────────────────────────────────────────────────────────┤
│ Job 2: Pollution & Noise Pruning                       │
│        └─ Quarantine Zero-Touch & Low-Density Nodes    │
├────────────────────────────────────────────────────────┤
│ Job 3: Tag Hygiene & Drift Correction                  │
│        └─ Tag Embeddings, Hub Splitting (>15%)         │
├────────────────────────────────────────────────────────┤
│ Job 4: Hebbian Decay & Edge Pruning                    │
│        └─ Exponential Decay; Prune Weights < 0.05      │
├────────────────────────────────────────────────────────┤
│ Job 5: Contradiction Resolution                        │
│        └─ Drain Friction Queue; Escalate Tier 0/Tier 1 │
└────────────────────────────────────────────────────────┘
## Job 1: Semantic Deduplication
- Candidate Retrieval: Query active Tier 2 notes using vector similarity against active embeddings:$$\text{CosineSim}(\vec{v}_a, \vec{v}_b) \ge 0.92$$
- Teacher Model Verification: The teacher model evaluates candidate pairs with a structured prompt:
Determine if Note A and Note B express the same atomic fact or if they capture distinct context.
Note A: {{text_a}}
Note B: {{text_b}}
Output JSON: {"is_duplicate": boolean, "canonical_id": string, "reasoning": string}

- Graph Consolidation: If verified as a duplicate:
- A directed edge (source: secondary_id, target: canonical_id, type: "duplicate_of") is created.
- Unique contextual tags from the duplicate note are merged onto the canonical note.
- The secondary note's status is updated to superseded. It is preserved for auditability and remains accessible via explicit pointer resolution.
## Job 2: Pollution & Noise Pruning
- Candidate Identification: Scan for notes matching the following conditions:
- Operational Tier 2 status.
- Age $\Delta t > N$ days (default $N = 30$).
- In-degree = 0, Out-degree = 0.
- Access metric touch_count == 0.
- Semantic density score (ratio of unique factual entities to token length) below the bottom 5th percentile, identifying boilerplate or uninformative input.
- Quarantine Transition: Move matching records to status = "quarantined". Set quarantine_expires_at = NOW() + INTERVAL '14 days'.
- Hard Deletion / Archival: Upon expiration of the quarantine period, if the node has received no references or updates, set status to pruned. Once a note has remained in pruned status beyond cold_archive_days (default 90 days, configured in system_config), migrate it into a partitioned atomic_notes_archive table so append-only immutability does not bloat active HNSW index RAM. Tier 0 and Tier 1 notes are permanently exempt from this lifecycle.
## Job 3: Tag Hygiene & Drift Correction
- Synonym Detection: Calculate pairwise cosine similarity across text embeddings of all tag identifiers. Pairs exceeding $\text{CosineSim}(\vec{t}_1, \vec{t}_2) \ge 0.88$ (e.g., #auth vs #authentication) are grouped into drift candidate clusters.
- Canonical Mapping: Select the most frequently used identifier as canonical and record aliases in the tag index:
UPDATE tags SET canonical_tag_id = 'tag_auth_01' WHERE tag_name = 'authentication';

- Hub Tag Mitigation: Identify non-root tags that link to more than 15% of the active knowledge graph. These tags lose discriminatory value. Flag them for hierarchical splitting (e.g., splitting #system into #system/telemetry, #system/config, #system/runtime) via the teacher model during the next consolidation pass.
## Job 4: Hebbian Decay & Edge Pruning
- Decay Evaluation: Iterate across all active records in memory_edges. If an edge is connected to a Tier 0 or Tier 1 note, bypass decay.
- Weight Update: For Tier 2 operational edges, compute the decay update:$$w_{\text{hebbian}}^{(t + \Delta t)} = w_{\text{hebbian}}^{(t)} \cdot \exp(-\lambda_{\text{decay}} \cdot \Delta t)$$where $\lambda_{\text{decay}}$ is tuned to normalize standard edges over a 45-day window without reinforcement.
- Edge Pruning: If $w_{\text{hebbian}} < 0.05$, remove the edge from active indices and archive it to memory_edges_history.
## Job 5: Contradiction Resolution
- Queue Processing: Dequeue all pending items from friction_flag.
- Tier-Based Branching:
- Tier 2 vs. Tier 2: The teacher model compares the conflicting assertions along with their timestamps, source contexts, and supporting edges. The outmoded note is marked with a directed superseded_by edge pointing to the prevailing note.
- Tier 2 vs. Tier 1 / Tier 0: The automated resolution pipeline halts immediately. Write the contradiction to governance_audit_log with requires_review = TRUE, halting automated pruning on the affected subgraphs until an authorized human operator intervenes.
## Job 6: Inward Densification & Ring Migration
- Exterior -> Connective Promotion: Notes in the exterior ring are promoted inward to the connective ring when touch_count >= 3 AND the note forms at least 2 verified edges (type extends or exemplifies) with hebbian_weight >= 0.60.
- Connective -> Core Promotion: Notes in the connective ring are promoted to the core ring when cited_count >= 5, novelty_delta >= (1 - core_likeness_threshold), zero unresolved friction_flag records exist, AND total active core notes remain below core_capacity_alert_pct (20% of active graph). Redundant parallel paths are simultaneously compressed into unified relational edges.
- Core -> Connective Stale Demotion: Identify Tier 2 core cards with zero citations (cited_count unchanged) over 45 consecutive days. These stagnant cards are demoted back down to the connective ring before being evaluated by downstream noise pruning and quarantine protocols.
- Ring-Health Telemetry: Emit an operational alert if core exceeds 20% of active nodes (representing collapse risk) or if exterior exceeds 60% with stagnant bridge formation.
# 5. Conflict Resolution Matrix & Anti-Collapse Safeguards
## Conflict Resolution Matrix
Existing Node
Inbound Assertion
Resolution Behavior
Automation Level
Log Destination
Tier 2
Tier 2
Preemption via Recency/Evidence: New evidence supersedes old evidence via superseded_by edge.
Fully Automated
system_event_log
Tier 2
Tier 1
Tier 1 Supremacy: Inbound Tier 1 immediately supersedes Tier 2 operational state.
Fully Automated
system_event_log
Tier 2
Tier 0
Tier 0 Invariance: Inbound Tier 0 invalidates conflicting Tier 2 operational state.
Fully Automated
governance_audit_log
Tier 1
Tier 2
Friction Flag: Tier 1 remains canonical. Tier 2 retained as unverified empirical anomaly.
Automated Isolation
friction_flag queue
Tier 1
Tier 1
Formal Architectural Standoff: System locks automated reconciliation. Flagged for review.
Blocked (Human Required)
governance_audit_log
Tier 0
Tier 0
Hard Axiomatic Contradiction: Kernel integrity check fails. Immediate administrative alert.
Absolute Halt
governance_audit_log
## Anti-Collapse Safeguards
To prevent recursive model drift, loss of semantic variance, and the compounding errors of synthetic feedback loops:
┌────────────────────────────────────────────────────────────────────────┐
│                        ANTI-COLLAPSE SAFEGUARDS                        │
├────────────────────────────────────────────────────────────────────────┤
│ 1. Text Immutability: Original note content is never overwritten.      │
│    Updates create append-only delta revisions.                         │
├────────────────────────────────────────────────────────────────────────┤
│ 2. Cross-Family Validation: Routine queries handled by small runtime   │
│    models; destructive consolidations require a distinct teacher model.│
├────────────────────────────────────────────────────────────────────────┤
│ 3. Human Ground Truth Floor: Minimum 15% human-verified notes          │
│    enforced. Sleep cycle pauses pruning if ratio drops below target.   │
└────────────────────────────────────────────────────────────────────────┘

- Textual Immutability: The raw textual payload of an ingested note (raw_notes.content) is strictly immutable. Consolidation jobs may add tags, modify decay weights, append metadata, or insert relationship edges (duplicate_of, superseded_by), but cannot alter or overwrite the original input string.
- Cross-Family Model Verification: The online generation engine and the offline consolidation engine must use models from distinct model families and parameter scales (e.g., small local models for real-time synthesis vs. large models for offline curation). This prevents self-reinforcing generative biases and structural blind spots from destabilizing the graph.
- Human Ground Truth Preservation Floor:$$\text{Ratio}{\text{verified}} = \frac{\sum \text{Nodes}{\text{HumanSigned}}}{\sum \text{Nodes}_{\text{Active}}} \ge 0.15$$The sleep cycle dynamically computes the ratio of human-verified nodes. If this fraction drops below 15% within any regional cluster, automated noise pruning and edge consolidation in that subgraph pause automatically. The system logs an escalation event requiring human operator review before further autonomous pruning can proceed.
