01 - Zettel-Gress: Architecture Overview & Core Philosophy
Technical System Specification & Architecture Whitepaper for Engineering Handoff
# 1. Executive Summary & The Storage-vs-Compute Thesis
## The Parametric Memory Bottleneck
Modern LLM architectures exhibit a fundamental resource mismatch: static declarative facts are compressed into parametric weights during pre-training and retained across billions of high-precision FP16/BF16 matrix coordinates. Under this paradigm:
- Expensive GPU High Bandwidth Memory (HBM) and compute are squandered acting as a lossy, non-deterministic database for inert facts that remain idle on over 99.9% of user interactions.
- Updating, correcting, or expelling an invalid fact requires costly full fine-tuning, Low-Rank Adaptation (LoRA), or imprecise post-hoc weight surgery (such as ROME or MEMIT), all of which risk catastrophic forgetting and cross-concept degradation.
- Context-window extensions (e.g., 128k to 1M+ tokens) do not solve the fundamental trade-off; linear or quadratic attention scaling over deep context arrays incurs massive time-to-first-token (TTFT) and decode latency, while introducing retrieval degradation within intermediate token positions.
## The Zettel-Gress Paradigm
Zettel-Gress decouples dynamic reasoning from static persistence. It constructs a neuro-symbolic cognitive split:
- Fluid Compute (In-RAM Engine): A lightweight 1B to 4B parameter foundation model runs persistently inside local RAM/VRAM, constrained strictly to in-flight semantic decomposition, associative path navigation, and atomic context assembly.
- Declarative Storage (Relational Substrate): An external PostgreSQL instance equipped with the pgvector extension maintains the explicit knowledge base structured as an evolving Zettelkasten network.
This topology builds directly on the theoretical foundations of agentic externalized memory systems, notably A-MEM: Agentic Memory for LLM Agents, wherein autonomous agents construct, contextualize, and link atomic memory nodes over dynamic interaction traces.
Zettel-Gress extends the A-MEM design space into mission-critical production environments through three structural enhancements:
- ACID Relational Enforcements: Replacing ephemeral vector buckets with relational consistency, schema constraints, deterministic foreign keys, and atomic database transactions.
- Deterministic Tiered Governance: Moving safety, alignment, and schema compliance out of black-box system prompts into strict post-generation verification functions driven by static Tag Criticality tiers.
- Decoupled Asynchronous Hygiene: Offloading cross-node clustering, contradiction elimination, and graph defragmentation from the synchronous request path to an offline sleep-cycle engine.
# 2. Core Philosophy: Capture-First, Post-Process Pruning
A core flaw in classic agentic memory implementations is aggressive upstream filtering. When an agent discards or aggregates inputs at ingest time via heuristic filtering or parametric safety guards, it introduces permanent informational blind spots.
## The Ingest Rule: Zero Pre-Formation Muting
Under Zettel-Gress, the runtime must not mute, censor, or aggressively aggregate observations before node creation.
- Preserving Weak Cross-Domain Signals: The significance of an observation is rarely evident at initial capture. Pre-filtering isolates anomalous inputs that later provide crucial connective tissue across disparate domains.
- Preventing Heuristic Hallucination: Small models (1B to 4B parameters) lack the latent capacity to reliably determine global context relevance in single-pass operations. Forcing an online runtime model to judge a note's permanent utility results in catastrophic ingestion bias.
## Post-Process Hygiene & Validation
Memory clean-up is decoupled entirely from raw ingestion:
- Raw Ingest Pipeline: Observations are written to the database as immutable atomic units instantly upon arrival, carrying their initial context headers, dense embeddings, and inverted index representations.
- Deterministic Verification: Fast, non-LLM checks inspect tag rules, schema constraints, and Tier 0/1 data barriers before any new node is promoted to active search visibility.
- Asynchronous Pruning Subsystem: Edge refinement, near-duplicate merging, pollution mitigation, and contradictory invalidations are deferred to background consolidation workers running across dedicated schedules.
## Bounded Concentric-Ring Topology & Inward Densification
Anti-Ballooning Architecture: Instead of allowing the knowledge graph to expand outward indefinitely into an unstructured, noisy attic, Zettel-Gress sets its conceptual perimeter early to constrain total entropy and preserve retrieval coherence.
- Core Ring (Low-Hanging Memory): Houses high-signal, fast-access operational cards. It is guarded by the 33% Likeness Gate: if an incoming observation overlaps an existing Core card by more than 33% conceptual likeness, it is prevented from creating a duplicate Core node. Instead, it reinforces the existing card's Hebbian weight or is queued for pruning during the sleep-cycle consolidation.
- Connective Ring (Mid-Tier Bridges): Contains synthesized threads and intermediate transitional nodes that form traversable semantic pathways linking Core operational facts to outer-rim concepts.
- Exterior Ring (Boundary Rim): Esoteric theories, speculative hypotheses, unverified anomalies, and boundary edge cases are deliberately mapped to the outer perimeter from the beginning. They are never muted or dropped, thereby establishing the broad outer bounds of the cognitive map.
Inward Densification: As the system encounters new experiences, the knowledge graph does not balloon outward. Instead, it populates the connective tissue between the Exterior boundary rim and the Core ring, progressively densifying routing precision and increasing operational efficiency within a strictly bounded carrying capacity.
# 3. The Two-Speed Memory Architecture
The engine functions across two distinct runtime speeds to preserve sub-second user-facing latencies while preventing the semantic drift and model collapse that occurs when small parameter models mutate their own knowledge topology.
Dimension
Fast Online Path (In-RAM Runtime)
Offline "Sleep Cycle" Path (Batch Consolidation)
Model Profile
Two-Tier Online Model Cascade: Tier-1 lightweight 1B to 4B parameter engine (e.g., SmolLM3-3B via llama.cpp / vLLM) as fast default for routing, simple recall, and qualifying questions; auto-escalates to Tier-2 7B to 14B model (or local Qwen3-30B-A3B) on complex synthesis triggers + sub-billion dense embedding model (e.g., Qwen3-Embedding-0.6B).
High-capacity reasoning/teacher model (e.g., Qwen3-30B-A3B or cross-family equivalent).
Primary Latency Budget
< 250ms target for path retrieval and synthesis initiation.
Unbounded asynchronous processing running on batch intervals or worker queues.
Operational Scope
Ingest raw notes; execute hybrid cosine/full-text entry-point queries; perform multi-hop graph walks; run deterministic tag verification; queue write events.
Global graph surgery; semantic deduplication; tag-drift normalization; contradiction resolution; cluster splitting.
Mutation Authority
Append-only insertion of draft nodes; non-blocking increments of Hebbian edge counters.
Read-write-delete privileges; edge re-weighting; node archival; tag topology updates.
Architectural Rationale
Minimizes user latency and memory footprint; guarantees sub-250ms responsiveness for simple tasks while dynamically escalating to higher parameter capacity when contradictions, full depth, or complex synthesis demands require deeper reasoning.
Prevents graph collapse and semantic drift caused by tiny online models repeatedly editing their own memory nodes.
# 4. End-to-End Request & Memory Lifecycle
[ User Interaction ] 
        │
        ▼
┌────────────────────────────────────────────────────────┐
│ 1. Capture / Ingest                                   │
│    • Generate Dense Vector (Qwen3-Embedding)           │
│    • Generate Sparse tsvector                          │
│    • Insert Immutable Atomic Note Record               │
└────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────┐
│ 2. Hybrid Entry-Point Lookup                          │
│    • pgvector HNSW Cosine Search (Top-K)               │
│    • tsvector Full-Text Rank Search (Top-K)            │
│    • Reciprocal Rank Fusion (RRF) Seed Isolation       │
└────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────┐
│ 3. Multi-Hop Zettelkasten Traversal                   │
│    • Recursive CTE Edge Walk (extends, contradicts)   │
│    • Dynamic Weight Calculation (Hebbian * Tier)       │
│    • Working Context Subgraph Materialization          │
└────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────┐
│ 4. Composite Synthesis                                │
│    • Prompt Assembly (Thread Path + Active Seed)       │
│    • In-RAM Local Inference (SmolLM3-3B)               │
│    • Response Stream Generation                        │
└────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────┐
│ 5. Post-Check Governance Gate                         │
│    • Deterministic Tag Criticality Rules Engine        │
│    • Tier 0 / Tier 1 Write & Leakage Verification     │
│    • Immediate Safety Interceptor (Pass/Reject)       │
└────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────┐
│ 6. Async Reconsolidation & Sleep Cycle                │
│    • Enqueue Touch & Co-activation Metrics             │
│    • Deferred Teacher-Model Optimization Batch         │
│    • Graph Topology & Contradiction Pruning            │
└────────────────────────────────────────────────────────┘
## Stage 1: Capture / Ingest
Incoming sensory data or conversational turns are converted into an atomic unit:
- A dense semantic representation is derived using a sub-billion embedding engine (e.g., Qwen3-Embedding-0.6B).
- A lexical sparse vector (tsvector) is generated covering exact keywords, identifiers, and entities.
- The unedited observation is written via an append-only transaction into the database with a preliminary status of unconsolidated.
## Stage 2: Hybrid Entry-Point Lookup
The system isolates top-k candidate seed nodes through a dual-query execution model:
- Vector Component: An approximate nearest neighbor search powered by pgvector indexing (HNSW or IVFFlat) computes cosine similarity against historical embeddings.
- Lexical Component: PostgreSQL full-text search evaluates term frequency and exact token alignment using ts_rank.
- Fusion: Scores are normalized and merged via Reciprocal Rank Fusion (RRF) inside a single SQL query, avoiding out-of-vocabulary blind spots while catching deep conceptual overlap.
## Stage 3: Multi-Hop Zettelkasten Traversal
Starting from isolated seed nodes, the engine executes recursive graph walks:
- Traversal follows explicit typed edges: extends, contradicts, exemplifies, depends_on, and superseded_by.
- Edge costs are weighted by Hebbian dynamic routing (co-activation count combined with access recency) scaled by target node Tag Criticality (Tier 0 > Tier 1 > Tier 2).
- Traversal terminates upon reaching depth boundaries (typically d <= 3) or maximum token limits, yielding a cohesive contextual subgraph rather than disjoint chunks.
### Interactive Decision-Tree Routing & Working-Memory Ceiling
Human Working-Memory Ceiling: Multi-hop graph traversal defaults to 2 to 3 active forks per hop (max_forks = 3) for interactive human queries. This prevents downstream context bloat and ensures the runtime model is never overwhelmed by loose context chunks. For broader background synthesis runs, callers or headless agents can configure max_forks up to 5–6.
Cards as Decision Nodes: When an exploratory query encounters a hub card where multiple diverging traversal paths present comparable relevance scores, Zettel-Gress pauses autonomous expansion by default. It issues a concise qualifying question to the user to disambiguate the desired direction, subsequently walking the user-confirmed branch to yield a sharply focused, high-precision answer. Alternatively, automated callers or headless agents can pass interactive = false to bypass pausing and automatically select the top-weighted branch.
## Stage 4: Composite Synthesis
The assembled knowledge graph branch is projected into the small in-RAM LLM's context window:
- The prompt structure outlines the explicit reasoning trail, contrasting historical assumptions against newer leaf extensions.
- Two-Tier Online Model Cascade: The fast default foundation model (e.g., SmolLM3-3B) executes rapid generation under 250ms for routing, simple recall, and disambiguation. If the retrieved subgraph contains active contradictions (contradictions > 0), reaches full 3-hop depth, or exhibits high synthesis complexity, execution automatically escalates to a stronger 7B–14B model (or local Qwen3-30B-A3B) to resolve tensions and synthesize the final output without requiring static factual parametric pre-training.
## Stage 5: Post-Check Governance Gate
Synthesized responses and planned memory additions hit a programmatic gateway:
- The output payload is scanned against strict deterministic criteria dictated by Tag Criticality definitions.
- If a Tier 0 tag violation (e.g., leakage of protected keys, cross-tenant identity mixing) or Tier 1 friction boundary is flagged, the output is blocked or stripped of invalid memory write privileges prior to transmission.
## Stage 6: Async Reconsolidation & Sleep Cycle
Operational side effects are isolated from the critical interaction thread:
- Node access times, path co-activation tallies, and edge hit rates are piped into an append-only log or message broker.
- A high-capacity teacher model (e.g., Qwen3-30B-A3B) subsequently sweeps these logs during off-peak windows, refactoring node relationships, merging near-duplicate vectors, splitting high-entropy clusters, and formally resolving registered logical contradictions.
# 5. Reference Stack & Document Series Index
## Production Stack Reference
Layer / Role
Technology Selection
Configuration & Operational Notes
Relational & Vector Storage
PostgreSQL 16+ with pgvector 0.8.x
Native schema constraints, hybrid lexical indexing (tsvector), and HNSW vector indexes operating over disk storage.
In-Memory Reasoning Engine
SmolLM3-3B (or equivalent 1B-4B LLM)
Hosted in-RAM via llama.cpp or vLLM server using INT4/INT8 quantization for persistent sub-second execution.
Embedding Subsystem
Qwen3-Embedding-0.6B
Dedicated CPU/GPU worker providing low-latency 512/1024-dimension vector projection for both online ingest and query generation.
Sleep-Cycle Teacher Model
Qwen3-30B-A3B (or larger cross-family LLM)
Scheduled worker execution for global graph sanitization, contradiction settlement, and deep semantic taxonomy cleanup.
API & Gateway Layer
Self-hosted Kong Gateway / Supabase
Manages external service entry points, connection pooling, deterministic token validation, and API authentication.
## Plain-English Concept-to-Code Glossary
Architectural Metaphor
Engineering / Code Name
Concrete Technical Description
Zettel-Gress
relational_graph_memory
Relational Graph-Memory Engine implemented over PostgreSQL with the pgvector extension.
Hebbian Weight
hebbian_weight
Retrieval-utility edge score column boosted on citation/traversal and decayed on non-use.
Inward Densification
ring_promotion_job
Scheduled background task that promotes high-utility notes inward from exterior/connective rings to the core ring.
Exterior / Connective / Core Rings
memory_ring (enum)
Categorical ring designation: 'exterior' (raw/speculative perimeter), 'connective' (linked bridges), and 'core' (high-signal operational cards).
33% Likeness Gate
core_likeness_threshold
Configurable novelty gate stored in system_config table (default: 0.33) preventing duplicate core node generation.
Sleep Cycle
async_compaction_worker
Incremental background worker restricted to generating structured JSON verdicts for deduplication, edge rewiring, and contradiction settling.
## Technical Documentation Index
- 01 - Zettel-Gress: Architecture Overview & Core Philosophy
- Status: Current Document.
- Contents: Storage-vs-compute paradigm, neuro-symbolic design principles, two-speed execution lifecycle, and base technical topology.
- 02 - Zettel-Gress: Relational Schema & pgvector Mechanics
- Status: Implementation Specification.
- Contents: Production DDL, node and edge table schemas, hybrid RRF search functions, recursive CTE graph traversal, and index tuning.
- 03 - Zettel-Gress: Governance, Tiers & The Sleep Cycle
- Status: Operational Manual.
- Contents: Tag Criticality hierarchies (Tier 0 to Tier 2), post-generation deterministic checks, batch reconciliation workflows, and teacher model prompt templates.
- 04 - Zettel-Gress: End-to-End Implementation & Integration Guide
- Status: Engineering Playbook.
- Contents: Step-by-step local setup, Docker Compose deployment, inference orchestration, async event queue configuration, and validation test suites.
- 05 - Zettel-Gress: Seed Tier 0 & Tier 1 Ruleset Definitions & Governance Playbook
- Status: Constitutional Bootstrap & Runbook.
- Contents: 10 seed Tier 0 axioms, 8+ seed Tier 1 anchors, PostgreSQL seed script, rule expression evaluator, and human governance playbook.
