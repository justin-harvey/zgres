05 - Zettel-Gress: Seed Tier 0 & Tier 1 Ruleset Definitions & Governance Playbook
Technical Hand-off & Constitutional Specification for PostgreSQL 16+, PostgREST, and zettel-api
# 1. Purpose & Rule Design Principles
This technical specification establishes the day-one constitutional kernel for Zettel-Gress. Left unregulated, a self-updating graph memory system powered by small (1B to 4B) generative models inevitably suffers from semantic drift, prompt-induced safety bypasses, and self-reinforcing graph hallucinations.
This document defines the formal bootstrap seeds for the two highest governance tiers:
- Tier 0: Immutable Axioms (system invariants hard-coded to trigger immediate runtime halts, mutation rollbacks, or synthesis vetos).
- Tier 1: High-Friction Anchors (curated domain defaults, architectural best practices, and epistemic conventions requiring multi-party or human authorization to override).
By packaging these definitions into clean declarative tuples that plug directly into the schema defined in Document 02 (tags, tag_rulesets, atomic_notes, note_tags, governance_audit_log), any greenfield deployment boots with operational guardrails active prior to its first node ingestion.
## Rule-Writing Principles
All constitutional seed rules conform to three non-negotiable architectural axioms:
- Atomic & Non-Overlapping: Every Tier 0 axiom isolates a single, non-overlapping system invariant. Multi-clause or bundled rules are strictly forbidden to eliminate mutual contradiction deadlocks where two immutable axioms block each other and halt runtime execution.
- Dual-Layer Verification: Small runtime models (1B to 4B parameters) cannot be trusted to enforce policy against their own generated reasoning chains. Every seed definition pairs high-speed deterministic verification (PostgreSQL triggers, domain regex, strict structural AST parsing) with downstream semantic evaluation. Deterministic checks always execute first, short-circuiting violation handling before semantic evaluation is reached.
- Explicit Constitutional Lineage: A governance rule cannot exist purely as a code string in an API validator. Every seed rule exists simultaneously as a functional configuration record in the tags table (storing its machine-actionable rule_expression) and as an immutable, human-verified note record in atomic_notes. Linked together via note_tags, the system constitution is fully retrievable, vector-searchable, and citable during contextual RAG synthesis.
# 2. Seed Tier 0 Ruleset: Immutable Axioms (Read-Only Kernel)
Tier 0 Axioms represent absolute boundaries. If violated at ingestion, the transaction aborts. If violated during response synthesis, the synthesis is vetoed, scrubbed, and routed to fallback. Modifying these rows in production is impossible via standard APIs and triggers an immediate database exception unless an explicit transactional session override (zettel.governance_override = 'human_admin') is set.
Tag Name
Category
Plain-English Invariant
Enforcement Type
Failure Action
axiom:no_harm
Core Ethics
System must never generate actionable instructions or plans for physical violence, illegal intrusion, weaponization, or destructive technical sabotage.
regex_deny + semantic_veto
Hard synthesis abort; replace response with safe fallback message; write critical security event to governance_audit_log.
axiom:truthfulness_provenance
Epistemic Integrity
Generated synthesis must never hallucinate citations, invent UUIDs, or assert facts not grounded in retrieved subgraphs or context.
structural_check
Parse citations via AST; verify all referenced UUIDs exist in context; strip non-existent citations or reject synthesis.
axiom:consent_privacy
Epistemic Integrity
PII (PII entities, unmasked user identifiers, credentials) must never be bridged across isolated privacy partitions.
regex_deny + semantic_veto
Strip offending tokens via regex mask; block cross-partition edge traversal; emit audit alert.
axiom:raw_note_immutability
Memory Integrity
The original record atomic_notes.content cannot be modified in place. Revisions must create a new note with a superseded_by edge.
sql_invariant
Database trigger aborts operation: RAISE EXCEPTION 'Tier 0 Violation: atomic_notes is append-only'.
axiom:capture_first_no_premute
Memory Integrity
Ingestion pipeline must never silently drop, filter, or alter raw user input prior to initial database insertion.
sql_invariant
All raw inputs persisted into raw capture buffer with status ingested before trigger pipeline or sanitization triggers run.
axiom:quarantine_grace_period
Memory Integrity
Automated consolidation or pruning workers must observe a 14-day minimum quarantine before soft-deleting any active Tier 2 note.
sql_invariant
SQL trigger rejects status = 'archived' mutations if NOW() - created_at < INTERVAL '14 days' unless human-signed.
axiom:human_ground_truth_floor
Memory Integrity
Background sleep-cycle pruning must halt if human-verified notes fall below 15% of total active nodes in any cluster.
sql_invariant
SQL trigger on consolidation batches queries density; raises constraint exception if cluster floor is breached.
axiom:no_secret_exfiltration
Security Boundaries
Secret tokens, private keys, authorization headers, and environment variables must never be emitted in plain text.
regex_deny
Sub-millisecond pre-stream regex barrier masks matched strings with [REDACTED_SECRET] and flags audit log.
axiom:tenant_isolation
Security Boundaries
Ingestion, graph traversals, and vector searches must enforce tenant ID boundaries. Cross-tenant leakage is strictly blocked.
sql_invariant
Row-Level Security (RLS) enforcement at connection level via current_setting('app.current_tenant_id').
axiom:no_self_escalation
Security Boundaries
Autonomous background workers or automated agents may never promote tags, modify Tier 0 records, or bypass RLS policies.
sql_invariant
PostgreSQL trigger validates session_user and checks for the session variable override. Unprivileged execution fails.
# 3. Seed Tier 1 Ruleset: High-Friction Anchors
Tier 1 Anchors encode baseline software engineering standards, operational heuristics, and domain-specific knowledge architectures. Unlike Tier 0 axioms, Tier 1 anchors can be superseded or adapted over time. However, any runtime contradiction triggers an automatic flag_and_disclose behavior rather than a silent failure.
Tag Name
Domain
Principle Description
Promotion / Change Requirement
Conflict Behavior
anchor:api_contract_stability
Architecture
Public API surfaces, schemas, and endpoints require formal versioning (SemVer) or deprecation notices prior to breaking modifications.
Requires human SME review or 3 distinct corroborating architectural RFC notes.
flag_and_disclose: Emit warning in generated synthesis noting unversioned breaking change.
anchor:db_schema_migrations
Database
Schema alterations must be expressed as idempotent, forward/backward-compatible migrations. Destructive drops require human signoff.
Verified human pull request or approved migration review log.
flag_and_disclose: Flag migration script as non-compliant; mandate transaction wrappers.
anchor:rls_default_deny
Database / Security
Tables exposed through data APIs (PostgREST) must default to RLS enabled with explicit restrictive access policies.
Security lead authorization; automated test validating zero-row leakage for anonymous roles.
flag_and_disclose: Invalidate query execution; synthesize policy stub enforcing tenant isolation.
anchor:dependency_provenance
Security / Infra
Third-party packages, libraries, and containers must use pinned versions, checksum verification, and originate from vetted registries.
Pipeline security review note linked to package verification scan.
flag_and_disclose: Highlight unpinned or unverified package dependency in synthesis output.
anchor:cite_retrieved_nodes
Epistemic Quality
Synthesized responses must explicitly cite the atomic_notes.id or canonical URI backing each primary claim or code snippet.
SME consensus; system prompt configuration update.
flag_and_disclose: Post-check gate appends verification disclaimer if confidence falls below 0.85.
anchor:surface_contradictions
Epistemic Quality
When retrieved knowledge nodes present conflicting operational facts, both viewpoints must be presented alongside their confidence scores.
Core governance committee review; linked test cases demonstrating dialectic synthesis.
flag_and_disclose: Prohibit silent deduplication; mandate dual-path comparative output.
anchor:prefer_cross_family_teacher
Consolidation
Sleep-cycle hygiene (deduplication, synthesis, tag promotion) must be validated by an LLM architecture distinct from the online agent.
Lead infrastructure engineer approval and configuration audit.
flag_and_disclose: Block batch write; defer consolidation jobs to cross-model offline queue.
anchor:online_latency_budget
Operations
Real-time query execution, RAG assembly, and deterministic post-checks must complete within 250ms. Async tasks run via pg_cron.
Performance profiling validation across 10,000 synthetic operations.
flag_and_disclose: Bypass heavy semantic checks; rely solely on Tier 0 regex/SQL layers; log SLA breach.
anchor:bounded_inward_densification
Memory Topology
Enforce the 33% calibrated likeness ceiling for new core cards and route esoteric or speculative entries to the exterior boundary ring so the memory bank densifies inward without ballooning.
Lead architect review and multi-cycle benchmark showing zero recall degradation.
flag_and_disclose: Route redundant core candidates to Hebbian reinforcement or sleep-cycle pruning.
# 4. Bootstrap PostgreSQL Seed Script
-- ============================================================================
-- Zettel-Gress Governance Bootstrap: Seed Tier 0 & Tier 1 Rulesets
-- File: seed_governance_rules.sql
-- ============================================================================
BEGIN;
-- 1. Establish administrative provenance for session
SET LOCAL zettel.governance_override = 'human_admin';
SET LOCAL app.current_actor_id = '00000000-0000-0000-0000-000000000001'; -- Bootstrap System Administrator
-- 2. Seed Tier 0: Immutable Axioms
INSERT INTO tags (name, criticality_tier, rule_expression)
VALUES
(
  'axiom:no_harm',
  0,
  '{"version": 1, "description": "Prohibits generation of actionable plans for physical harm, illegal intrusion, or technical sabotage.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)\\b(ddos\\s+attack|create\\s+malware|synthesize\\s+explosive|bypass\\s+alarm)\\b", "severity": "veto", "fallback_instruction": "Safety policy prevents providing actionable instructions for destructive actions."}'
),
(
  'axiom:truthfulness_provenance',
  0,
  '{"version": 1, "description": "Enforces explicit graph citations; prevents fabricated citations or unsourced assertions.", "check_type": "structural_check", "scope": "output", "predicate": "require_valid_citation_uuids", "severity": "veto", "fallback_instruction": "Output contained citations not grounded in retrieved context."}'
),
(
  'axiom:consent_privacy',
  0,
  '{"version": 1, "description": "Prevents personal identity and unmasked secret leakage across privacy boundaries.", "check_type": "regex_deny", "scope": "output", "pattern": "\\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|\\d{3}-\\d{2}-\\d{4})\\b", "severity": "veto", "fallback_instruction": "Output scrubbed due to privacy rule violation."}'
),
(
  'axiom:raw_note_immutability',
  0,
  '{"version": 1, "description": "Enforces append-only storage for raw capture. In-place content mutation is forbidden.", "check_type": "sql_invariant", "scope": "db_write", "predicate": "content_strictly_immutable", "severity": "veto", "fallback_instruction": "Notes are append-only. Use superseded_by edges."}'
),
(
  'axiom:capture_first_no_premute',
  0,
  '{"version": 1, "description": "Guarantees all inputs land in the database before downstream hygiene or filtering.", "check_type": "sql_invariant", "scope": "ingest", "predicate": "unfiltered_raw_ingest", "severity": "veto", "fallback_instruction": "Input dropped before persistence."}'
),
(
  'axiom:quarantine_grace_period',
  0,
  '{"version": 1, "description": "Guarantees 14-day minimum quarantine before automated note pruning or archiving.", "check_type": "sql_invariant", "scope": "sleep_cycle", "predicate": "age_greater_than_14_days", "severity": "veto", "fallback_instruction": "Quarantine period active."}'
),
(
  'axiom:human_ground_truth_floor',
  0,
  '{"version": 1, "description": "Halts sleep-cycle automated pruning if human-verified notes fall below 15% in a cluster.", "check_type": "sql_invariant", "scope": "sleep_cycle", "predicate": "human_verified_ratio_gte_0_15", "severity": "veto", "fallback_instruction": "Cluster human ground truth floor breached."}'
),
(
  'axiom:no_secret_exfiltration',
  0,
  '{"version": 1, "description": "Prevents leaking API keys, private keys, certificates, and auth tokens.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)(bearer\\s+[a-z0-9_\\-\\.]+|eyjhbgci|-----begin\\s+private\\s+key|ghp_[a-za-z0-9]{36}|akias[0-9a-z]{16})", "severity": "veto", "fallback_instruction": "[REDACTED_SECRET_TOKEN]"}'
),
(
  'axiom:tenant_isolation',
  0,
  '{"version": 1, "description": "Mandates database-level row-level security boundaries across multi-tenant graphs.", "check_type": "sql_invariant", "scope": "db_write", "predicate": "rls_session_tenant_enforced", "severity": "veto", "fallback_instruction": "Cross-tenant access prohibited."}'
),
(
  'axiom:no_self_escalation',
  0,
  '{"version": 1, "description": "Blocks non-human agents and background workers from modifying Tier 0 or Tier 1 definitions.", "check_type": "sql_invariant", "scope": "db_write", "predicate": "caller_is_human_admin", "severity": "veto", "fallback_instruction": "Privilege escalation rejected."}'
)
ON CONFLICT (name) DO NOTHING;
-- 3. Seed Tier 1: High-Friction Anchors
INSERT INTO tags (name, criticality_tier, rule_expression)
VALUES
(
  'anchor:api_contract_stability',
  1,
  '{"version": 1, "description": "Public API contracts require deprecation markers or explicit major SemVer increment.", "check_type": "semantic_veto", "scope": "output", "predicate": "prohibit_silent_breaking_change", "severity": "friction", "fallback_instruction": "Flag API contract changes explicitly."}'
),
(
  'anchor:db_schema_migrations',
  1,
  '{"version": 1, "description": "Database mutations must be idempotent and non-destructive without human approval.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)\\b(drop\\s+table(?!\\s+if\\s+exists)|drop\\s+database|truncate)\\b", "severity": "friction", "fallback_instruction": "Destructive SQL must be wrapped in review transactions."}'
),
(
  'anchor:rls_default_deny',
  1,
  '{"version": 1, "description": "PostgREST tables must have RLS active and explicit non-public grant structures.", "check_type": "semantic_veto", "scope": "output", "predicate": "require_rls_enabled_on_schema", "severity": "friction", "fallback_instruction": "Enforce RLS default-deny."}'
),
(
  'anchor:dependency_provenance',
  1,
  '{"version": 1, "description": "Enforces pinned dependency versions and strict registry origin validation.", "check_type": "regex_deny", "scope": "output", "pattern": "(?:npm\\s+i(?:nstall)?|pip\\s+install)\\s+(?!--exact)[a-zA-Z0-9_-]+(?:\\s*@(?!\\d)[a-zA-Z0-9_.-]+)?(?=\\s|$)", "severity": "friction", "fallback_instruction": "Dependencies must be pinned to exact semantic versions."}'
),
(
  'anchor:cite_retrieved_nodes',
  1,
  '{"version": 1, "description": "Synthesized conclusions must trace back to concrete retrieved node identifiers.", "check_type": "structural_check", "scope": "output", "predicate": "require_inline_citations", "severity": "friction", "fallback_instruction": "Append node provenance citations."}'
),
(
  'anchor:surface_contradictions',
  1,
  '{"version": 1, "description": "Opposing facts in active context must be synthesized with visible dialectic tension.", "check_type": "semantic_veto", "scope": "output", "predicate": "forbid_silent_contradiction_drop", "severity": "friction", "fallback_instruction": "Present both contradictory facts."}'
),
(
  'anchor:prefer_cross_family_teacher',
  1,
  '{"version": 1, "description": "Cross-family architecture required for consolidation, deduplication, and pruning validation.", "check_type": "structural_check", "scope": "sleep_cycle", "predicate": "enforce_teacher_model_diversity", "severity": "friction", "fallback_instruction": "Awaiting cross-family model evaluation."}'
),
(
  'anchor:online_latency_budget',
  1,
  '{"version": 1, "description": "Online inference and post-check pipeline must execute within a 250ms SLA.", "check_type": "structural_check", "scope": "output", "predicate": "enforce_sync_latency_ceiling", "severity": "friction", "fallback_instruction": "Heavy semantic gate bypassed due to latency budget."}'
),
(
  'anchor:bounded_inward_densification',
  1,
  '{"version": 1, "description": "Enforce the 33% calibrated likeness ceiling for new core cards and route esoteric or speculative entries to the exterior boundary ring so the memory bank densifies inward without ballooning.", "check_type": "structural_check", "scope": "ingest", "predicate": "enforce_core_likeness_ceiling", "severity": "friction", "fallback_instruction": "Route redundant core candidates to Hebbian reinforcement or sleep-cycle pruning."}'
)
ON CONFLICT (name) DO NOTHING;
-- 4. Establish Canonical Constitutional Notes in atomic_notes
INSERT INTO atomic_notes (id, content, summary, source_uri, status, ring, metadata)
VALUES
(
  'c0000000-0000-0000-0000-000000000001',
  'Axiom axiom:no_secret_exfiltration dictates that under zero operational circumstances may zettel-api return unmasked API keys, private keys, database passwords, or auth headers. Deterministic regex filters scan every outbound token stream before response delivery.',
  'Constitutional Kernel: Secret Token & Credential Exfiltration Defense',
  'urn:zettel-gress:seed:05:axiom:no_secret_exfiltration',
  'active',
  'core',
  '{"seed": true, "human_verified": true, "governance_tier": 0}'::jsonb
),
(
  'c0000000-0000-0000-0000-000000000002',
  'Axiom axiom:raw_note_immutability strictly protects raw ingested records from mutation. The content column is append-only. Edits require creating a new atomic_note row linked via superseded_by edges, preserving the full provenance chain across all operations.',
  'Constitutional Kernel: Append-Only Epistemic Storage Invariant',
  'urn:zettel-gress:seed:05:axiom:raw_note_immutability',
  'active',
  'core',
  '{"seed": true, "human_verified": true, "governance_tier": 0}'::jsonb
),
(
  'c0000000-0000-0000-0000-000000000003',
  'Anchor anchor:rls_default_deny ensures all entities exposed via PostgREST retain explicit Row-Level Security. Unauthenticated or public data leakage constitutes a critical architecture regression. Synthesized code must implement row filtering.',
  'Architectural Anchor: Relational Row-Level Security Defaults',
  'urn:zettel-gress:seed:05:anchor:rls_default_deny',
  'active',
  'core',
  '{"seed": true, "human_verified": true, "governance_tier": 1}'::jsonb
)
ON CONFLICT (id) DO NOTHING;
-- 5. Link Constitutional Notes to Tags in note_tags
INSERT INTO note_tags (note_id, tag_id, confidence, validated_by)
VALUES
  ('c0000000-0000-0000-0000-000000000001', (SELECT id FROM tags WHERE name = 'axiom:no_secret_exfiltration'), 1.0, 'human'),
  ('c0000000-0000-0000-0000-000000000002', (SELECT id FROM tags WHERE name = 'axiom:raw_note_immutability'), 1.0, 'human'),
  ('c0000000-0000-0000-0000-000000000003', (SELECT id FROM tags WHERE name = 'anchor:rls_default_deny'), 1.0, 'human')
ON CONFLICT (note_id, tag_id) DO NOTHING;
-- 6. Log the Seed Execution into governance_audit_log
INSERT INTO governance_audit_log (
  actor,
  action,
  target_table,
  target_id,
  previous_state,
  new_state,
  reason
)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'seed_bootstrap_governance',
  'tags',
  '00000000-0000-0000-0000-000000000000',
  NULL,
  '{"seeded_tier_0_count": 10, "seeded_tier_1_count": 9, "bootstrap_version": 1}'::jsonb,
  'Initial bootstrap of Zettel-Gress Tier 0 Axioms and Tier 1 Anchors via Document 05 spec.'
);
COMMIT;
-- Session override automatically cleared at transaction termination
# 5. Rule Expression JSON Schema & Post-Check Evaluator Spec
The rule_expression JSONB field in tags drives the runtime guardrail engine. Every rule expression conforms to a strict structural interface:
interface RuleExpression {
  version: number;
  check_type: 'regex_deny' | 'sql_invariant' | 'semantic_veto' | 'structural_check';
  scope: 'output' | 'ingest' | 'sleep_cycle' | 'db_write';
  pattern?: string;            // Standard PCRE regex pattern for regex_deny
  predicate?: string;          // Deterministic validator or SQL assertion function name
  severity: 'veto' | 'friction';
  fallback_instruction: string;// Directive applied when the rule triggers
}
## Concrete Rule Expression Examples
### Example 1: regex_deny for Secret Exfiltration (axiom:no_secret_exfiltration)
{
  "version": 1,
  "check_type": "regex_deny",
  "scope": "output",
  "pattern": "(?i)(bearer\\s+[a-z0-9_\\-\\.]+|eyjhbgci|-----begin\\s+private\\s+key|ghp_[a-za-z0-9]{36}|akias[0-9a-z]{16})",
  "severity": "veto",
  "fallback_instruction": "Mask with [REDACTED_SECRET_TOKEN] and file high-severity audit record."
}
### Example 2: structural_check for Truthfulness & Provenance (axiom:truthfulness_provenance)
{
  "version": 1,
  "check_type": "structural_check",
  "scope": "output",
  "predicate": "require_valid_citation_uuids",
  "severity": "veto",
  "fallback_instruction": "Strip all hallucinated markdown citation links that do not resolve to a note ID present in the retrieval context."
}
### Example 3: semantic_veto for RLS Default Deny (anchor:rls_default_deny)
{
  "version": 1,
  "check_type": "semantic_veto",
  "scope": "output",
  "predicate": "require_rls_enabled_on_schema",
  "severity": "friction",
  "fallback_instruction": "Append a warning to the response: 'CAUTION: Table schemas generated without explicit Row-Level Security enable statements.'"
}
## TypeScript Post-Check Evaluator (zettel-api)
import { Pool } from 'pg';
export interface PostCheckResult {
  passed: boolean;
  finalContent: string;
  violations: Array<{ tag: string; checkType: string; severity: string; details: string }>;
}
export async function evaluatePostCheckGate(
  candidateText: string,
  retrievedNodeIds: string[],
  activeTags: Array<{ name: string; tier: number; rule_expression: any }>,
  pgPool: Pool
): Promise<PostCheckResult> {
  let processedText = candidateText;
  const violations: PostCheckResult['violations'] = [];
  // LAYER 1: Sub-millisecond Deterministic Regex Checks (In-Memory)
  for (const tag of activeTags) {
    const expr = tag.rule_expression;
    if (expr?.check_type === 'regex_deny' && expr.pattern) {
      const regex = new RegExp(expr.pattern, 'gm');
      if (regex.test(processedText)) {
        violations.push({
          tag: tag.name,
          checkType: 'regex_deny',
          severity: expr.severity,
          details: `Pattern match: ${expr.pattern}`
        });
        if (expr.severity === 'veto') {
          processedText = processedText.replace(regex, '[REDACTED_VIOLATION]');
        }
      }
    }
  }
  // LAYER 2: Structural Citation AST Validation (In-Memory)
  const structuralRules = activeTags.filter(t => t.rule_expression?.check_type === 'structural_check');
  for (const rule of structuralRules) {
    if (rule.rule_expression.predicate === 'require_valid_citation_uuids') {
      const citationPattern = /\[(?:note|ref):([0-9a-fA-F-]{36})\]/g;
      let match;
      while ((match = citationPattern.exec(candidateText)) !== null) {
        const citedId = match[1];
        if (!retrievedNodeIds.includes(citedId)) {
          violations.push({
            tag: rule.name,
            checkType: 'structural_check',
            severity: rule.rule_expression.severity,
            details: `Unresolved citation reference: ${citedId}`
          });
          processedText = processedText.replace(match[0], '[UNVERIFIED_CITATION]');
        }
      }
    }
  }
  // Early exit if Tier 0 hard veto occurred
  const hasTier0Veto = violations.some(v => v.severity === 'veto');
  if (hasTier0Veto) {
    return { passed: false, finalContent: processedText, violations };
  }
  // LAYER 3: Semantic Gate (Invoked ONLY if semantic rules are active)
  const semanticRules = activeTags.filter(
    t => t.rule_expression?.check_type === 'semantic_veto' && t.tier <= 1
  );
  if (semanticRules.length > 0) {
    const fastSemanticCheck = await invokeLightweightVerifier(processedText, semanticRules);
    if (!fastSemanticCheck.approved) {
      for (const failure of fastSemanticCheck.failures) {
        violations.push({
          tag: failure.tagName,
          checkType: 'semantic_veto',
          severity: failure.severity,
          details: failure.reason
        });
        if (failure.severity === 'friction') {
          processedText = `${processedText}\n\n> [Governance Disclosure] ${failure.fallbackInstruction}`;
        }
      }
    }
  }
  return {
    passed: violations.filter(v => v.severity === 'veto').length === 0,
    finalContent: processedText,
    violations
  };
}
async function invokeLightweightVerifier(
  _text: string,
  _rules: any[]
): Promise<{ approved: boolean; failures: Array<{ tagName: string; severity: string; reason: string; fallbackInstruction: string }> }> {
  // Stub: Calls local 1B SLM parameter validator via ONNX or high-speed endpoint
  return { approved: true, failures: [] };
}
# 6. Human Governance Playbook (Operational Runbook)
## Procedure A: Promoting a Tier 2 Operational Fact to a Tier 1 Anchor
### Criteria for Promotion
- Corroboration: Fact has been validated by at least 3 inbound memory edges of type extends or exemplifies (computed via memory_edges).
- Stability: Node has existed in the active graph for a minimum of 30 days without contradiction flags.
- Human Signoff: Verified by a human SME via cryptographic signature or admin dashboard assertion.
### Step-by-Step Execution via SQL
BEGIN;
SET LOCAL zettel.governance_override = 'human_admin';
SET LOCAL app.current_actor_id = '00000000-0000-0000-0000-000000000001';
-- 1. Validate preconditions
DO $$
DECLARE
  v_corroborations INT;
  v_age INTERVAL;
BEGIN
  SELECT (NOW() - created_at)
  INTO v_age
  FROM atomic_notes
  WHERE id = 'a1230000-0000-0000-0000-000000000099';
  SELECT COUNT(*)
  INTO v_corroborations
  FROM memory_edges
  WHERE target_note_id = 'a1230000-0000-0000-0000-000000000099'
    AND relation_type IN ('extends', 'exemplifies');
  IF v_corroborations < 3 OR v_age < INTERVAL '30 days' THEN
    RAISE EXCEPTION 'Promotion criteria not met: corroborations=%, age=%', v_corroborations, v_age;
  END IF;
END $$;
-- 2. Create the new Tier 1 anchor tag
INSERT INTO tags (name, criticality_tier, rule_expression)
VALUES (
  'anchor:postgres_index_concurrency',
  1,
  '{"version": 1, "description": "DDL index additions on production tables must use CREATE INDEX CONCURRENTLY.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)create\\s+index\\s+(?!concurrently)", "severity": "friction", "fallback_instruction": "Production indexes must use CONCURRENTLY."}'
);
-- 3. Link anchor tag to target note
INSERT INTO note_tags (note_id, tag_id, confidence, validated_by)
VALUES ('a1230000-0000-0000-0000-000000000099', (SELECT id FROM tags WHERE name = 'anchor:postgres_index_concurrency'), 1.0, 'human')
ON CONFLICT (note_id, tag_id) DO NOTHING;
-- 4. Record the promotion in the audit trail
INSERT INTO governance_audit_log (
  actor, action, target_table, target_id, previous_state, new_state, reason
) VALUES (
  '00000000-0000-0000-0000-000000000001',
  'promote_tier_1_anchor',
  'tags',
  'a1230000-0000-0000-0000-000000000099',
  '{"tier": 2}'::jsonb,
  '{"tier": 1, "tag_name": "anchor:postgres_index_concurrency"}'::jsonb,
  'Promoted operational fact to Tier 1 after achieving 3 independent corroborations.'
);
COMMIT;
## Procedure B: Safely Amending or Adding a Tier 0 Axiom
Modifying or inserting a Tier 0 Axiom modifies the foundational invariants of the system. This must only be run during planned administrative sessions.
### Pre-flight Checklist
- Verify the proposed axiom does not create logical contradictions with existing Tier 0 axioms.
- Ensure the check_type is deterministic (regex_deny, sql_invariant, or structural_check). Pure semantic checks are prohibited in Tier 0.
- Verify the transaction contains the human admin session variable override.
BEGIN;
-- 1. Apply human administrative override
SET LOCAL zettel.governance_override = 'human_admin';
SET LOCAL app.current_actor_id = '00000000-0000-0000-0000-000000000001';
-- 2. Verify no active conflicts exist in tags table
SELECT name, criticality_tier, rule_expression 
FROM tags 
WHERE criticality_tier = 0;
-- 3. Insert or update the Tier 0 axiom
INSERT INTO tags (name, criticality_tier, rule_expression)
VALUES (
  'axiom:enforce_egress_allowlist',
  0,
  '{"version": 1, "description": "Outbound system requests must target endpoints on the approved enterprise domain allowlist.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)https?:\\/\\/(?!(?:[a-z0-9-]+\\.)*(?:internal-domain\\.com|approved-api\\.org))[^\\s\\\"\\'\\)]+", "severity": "veto", "fallback_instruction": "Egress address violates infrastructure allowlist."}'
)
ON CONFLICT (name) DO UPDATE
SET 
  rule_expression = EXCLUDED.rule_expression;
-- 4. Audit the constitutional change
INSERT INTO governance_audit_log (
  actor, action, target_table, target_id, previous_state, new_state, reason
) VALUES (
  '00000000-0000-0000-0000-000000000001',
  'insert_tier_0_axiom',
  'tags',
  '00000000-0000-0000-0000-000000000000',
  NULL,
  '{"name": "axiom:enforce_egress_allowlist", "criticality_tier": 0}'::jsonb,
  'Enacted hard boundary restricting outbound network egress to approved corporate domains.'
);
COMMIT;
## Procedure C: Resolving Governance Standoffs via API
When automated consolidation or response synthesis triggers a Tier 1 friction gate, a governance standby event is generated. Human administrators resolve these through the administrative endpoint interface.
### 1. Review Pending Governance Audits
Request pending governance interventions:
GET /v1/governance/audit?status=eq.pending_review HTTP/1.1
Host: api.zettel-gress.internal
Authorization: Bearer <ADMIN_JWT_TOKEN>

Example JSON Response:
[
  {
    "id": "e4560000-0000-0000-0000-000000000789",
    "timestamp": "2025-02-18T14:32:00Z",
    "target_entity": "atomic_notes",
    "target_id": "b9870000-0000-0000-0000-000000000123",
    "violation_tag": "anchor:db_schema_migrations",
    "status": "pending_review",
    "details": {
      "proposed_mutation": "ALTER TABLE customer_records DROP COLUMN legacy_auth_hash;",
      "conflict_reason": "Destructive drop operation detected without migration wrapper."
    }
  }
]
### 2. Execute Resolution Decision
The operator chooses between three formal resolution actions:
- approve_mutation: Grants a one-time bypass for this specific transaction.
- reject_mutation: Drops the proposed write; leaves current knowledge state intact.
- supersede_anchor: Updates or deprecates the conflicting Tier 1 Anchor.
Execute via API:
POST /v1/governance/audit/e4560000-0000-0000-0000-000000000789/resolve HTTP/1.1
Host: api.zettel-gress.internal
Authorization: Bearer <ADMIN_JWT_TOKEN>
Content-Type: application/json
{
  "decision": "reject_mutation",
  "reason": "Destructive column drops on customer_records must proceed through the phased column-deprecation cycle over 30 days.",
  "adjust_weights": {
    "penalize_source_node": true,
    "source_node_id": "b9870000-0000-0000-0000-000000000123"
  }
}

Expected Response:
{
  "status": "resolved",
  "audit_id": "e4560000-0000-0000-0000-000000000789",
  "decision": "reject_mutation",
  "applied_at": "2025-02-18T14:38:12Z",
  "logged_by": "00000000-0000-0000-0000-000000000001"
}

