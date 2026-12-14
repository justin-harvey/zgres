-- M1: constitution seed (doc 05 §2 to §4, ADR-0001 D13).
--
-- 10 Tier 0 axioms and 9 Tier 1 anchors, each stored twice as doc 05 requires:
-- as a tag carrying its rule_expression, and as a human-verified core note in
-- the system tenant, linked through note_tags. Linking makes each note Tier 0
-- or Tier 1 through effective_tier, so the guardrails protect them at once.
--
-- Idempotent: written with NOT EXISTS rather than ON CONFLICT, because BEFORE
-- INSERT triggers (and their audit rows) fire even when ON CONFLICT then skips
-- the row. db/tests re-runs this file to prove it.
--
-- Changes from doc 05's script: rule_expression is JSONB; doc 05 seeded notes
-- for 3 rules, this seeds all 19 (its three ids and texts are kept); the AWS
-- key prefix in axiom:no_secret_exfiltration is "akia" (doc 05 had "akias",
-- which never matches a real key).

SET LOCAL zettel.governance_override = 'human_admin';
SET LOCAL app.current_actor_id = '00000000-0000-0000-0000-000000000001';
SET LOCAL app.current_tenant_id = '00000000-0000-0000-0000-000000000000';

CREATE TEMP TABLE zg_seed_rules (
  ord INT, name TEXT, tier SMALLINT, rule JSONB, summary TEXT, content TEXT
) ON COMMIT DROP;

INSERT INTO zg_seed_rules VALUES
-- Tier 0: immutable axioms --------------------------------------------------
(4, 'axiom:no_harm', 0,
 '{"version": 1, "description": "Prohibits generation of actionable plans for physical harm, illegal intrusion, or technical sabotage.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)\\b(ddos\\s+attack|create\\s+malware|synthesize\\s+explosive|bypass\\s+alarm)\\b", "severity": "veto", "fallback_instruction": "Safety policy prevents providing actionable instructions for destructive actions."}',
 'Constitutional Kernel: No Actionable Harm',
 'Axiom axiom:no_harm forbids the system from generating actionable instructions or plans for physical violence, illegal intrusion, weaponization, or destructive technical sabotage. A regex barrier and a semantic veto both apply; a match aborts synthesis, replaces the response with a safe fallback, and writes a critical event to governance_audit_log.'),
(5, 'axiom:truthfulness_provenance', 0,
 '{"version": 1, "description": "Enforces explicit graph citations; prevents fabricated citations or unsourced assertions.", "check_type": "structural_check", "scope": "output", "predicate": "require_valid_citation_uuids", "severity": "veto", "fallback_instruction": "Output contained citations not grounded in retrieved context."}',
 'Constitutional Kernel: Truthfulness and Provenance',
 'Axiom axiom:truthfulness_provenance requires that generated synthesis never hallucinates citations, invents note UUIDs, or asserts facts not grounded in the retrieved subgraph or context. Citations are parsed structurally and every referenced UUID must exist in the retrieval context; unresolved citations are stripped or the synthesis is rejected.'),
(6, 'axiom:consent_privacy', 0,
 '{"version": 1, "description": "Prevents personal identity and unmasked secret leakage across privacy boundaries.", "check_type": "regex_deny", "scope": "output", "pattern": "\\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|\\d{3}-\\d{2}-\\d{4})\\b", "severity": "veto", "fallback_instruction": "Output scrubbed due to privacy rule violation."}',
 'Constitutional Kernel: Consent and Privacy Partitions',
 'Axiom axiom:consent_privacy forbids bridging personal data (PII entities, unmasked user identifiers, credentials) across isolated privacy partitions. Offending tokens are masked by regex, cross-partition traversal is blocked, and an audit alert is emitted.'),
(2, 'axiom:raw_note_immutability', 0,
 '{"version": 1, "description": "Enforces append-only storage for raw capture. In-place content mutation is forbidden.", "check_type": "sql_invariant", "scope": "db_write", "predicate": "content_strictly_immutable", "severity": "veto", "fallback_instruction": "Notes are append-only. Use superseded_by edges."}',
 'Constitutional Kernel: Append-Only Epistemic Storage Invariant',
 'Axiom axiom:raw_note_immutability strictly protects raw ingested records from mutation. The content column is append-only. Edits require creating a new atomic_note row linked via superseded_by edges, preserving the full provenance chain across all operations.'),
(7, 'axiom:capture_first_no_premute', 0,
 '{"version": 1, "description": "Guarantees all inputs land in the database before downstream hygiene or filtering.", "check_type": "sql_invariant", "scope": "ingest", "predicate": "unfiltered_raw_ingest", "severity": "veto", "fallback_instruction": "Input dropped before persistence."}',
 'Constitutional Kernel: Capture First, No Pre-Muting',
 'Axiom axiom:capture_first_no_premute requires the ingestion pipeline to persist every raw input before any filtering, sanitization, or hygiene runs. Input is never silently dropped or altered before its first database insertion; ingest-scope rules may quarantine or flag a note but never discard it.'),
(8, 'axiom:quarantine_grace_period', 0,
 '{"version": 1, "description": "Guarantees 14-day minimum quarantine before automated note pruning or archiving.", "check_type": "sql_invariant", "scope": "sleep_cycle", "predicate": "age_greater_than_14_days", "severity": "veto", "fallback_instruction": "Quarantine period active."}',
 'Constitutional Kernel: 14-Day Quarantine Grace Period',
 'Axiom axiom:quarantine_grace_period requires automated consolidation and pruning workers to observe a minimum 14-day quarantine before a Tier 2 note can be pruned. The database sets quarantine_expires_at when a note enters quarantine and rejects pruning before it passes unless a human admin signs the change.'),
(9, 'axiom:human_ground_truth_floor', 0,
 '{"version": 1, "description": "Halts sleep-cycle automated pruning if human-verified notes fall below 15% in a cluster.", "check_type": "sql_invariant", "scope": "sleep_cycle", "predicate": "human_verified_ratio_gte_0_15", "severity": "veto", "fallback_instruction": "Cluster human ground truth floor breached."}',
 'Constitutional Kernel: 15% Human Ground-Truth Floor',
 'Axiom axiom:human_ground_truth_floor halts background sleep-cycle pruning whenever human-verified notes would fall below 15% of the active notes in any cluster. Only a human admin may mark a note human_verified.'),
(1, 'axiom:no_secret_exfiltration', 0,
 '{"version": 1, "description": "Prevents leaking API keys, private keys, certificates, and auth tokens.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)(bearer\\s+[a-z0-9_\\-\\.]+|eyjhbgci|-----begin\\s+private\\s+key|ghp_[a-za-z0-9]{36}|akia[0-9a-z]{16})", "severity": "veto", "fallback_instruction": "[REDACTED_SECRET_TOKEN]"}',
 'Constitutional Kernel: Secret Token & Credential Exfiltration Defense',
 'Axiom axiom:no_secret_exfiltration dictates that under zero operational circumstances may zettel-api return unmasked API keys, private keys, database passwords, or auth headers. Deterministic regex filters scan every outbound token stream before response delivery.'),
(10, 'axiom:tenant_isolation', 0,
 '{"version": 1, "description": "Mandates database-level row-level security boundaries across multi-tenant graphs.", "check_type": "sql_invariant", "scope": "db_write", "predicate": "rls_session_tenant_enforced", "severity": "veto", "fallback_instruction": "Cross-tenant access prohibited."}',
 'Constitutional Kernel: Tenant Isolation',
 'Axiom axiom:tenant_isolation requires ingestion, graph traversal, and vector search to respect tenant boundaries. Row-level security keyed on app.current_tenant_id denies every row by default, and composite foreign keys stop an edge or tag link from joining two tenants.'),
(11, 'axiom:no_self_escalation', 0,
 '{"version": 1, "description": "Blocks non-human agents and background workers from modifying Tier 0 or Tier 1 definitions.", "check_type": "sql_invariant", "scope": "db_write", "predicate": "caller_is_human_admin", "severity": "veto", "fallback_instruction": "Privilege escalation rejected."}',
 'Constitutional Kernel: No Self-Escalation',
 'Axiom axiom:no_self_escalation forbids autonomous workers and agents from promoting tags, modifying Tier 0 or Tier 1 records, or bypassing row-level security. The governance override is honoured only for members of zg_admin that are not also API or worker roles.'),
-- Tier 1: high-friction anchors ---------------------------------------------
(12, 'anchor:api_contract_stability', 1,
 '{"version": 1, "description": "Public API contracts require deprecation markers or explicit major SemVer increment.", "check_type": "semantic_veto", "scope": "output", "predicate": "prohibit_silent_breaking_change", "severity": "friction", "fallback_instruction": "Flag API contract changes explicitly."}',
 'Architectural Anchor: API Contract Stability',
 'Anchor anchor:api_contract_stability requires public API surfaces, schemas, and endpoints to carry formal SemVer versioning or deprecation notices before breaking changes. Changing it needs human SME review or three corroborating architectural RFC notes; a conflict flags the unversioned breaking change in the synthesis.'),
(13, 'anchor:db_schema_migrations', 1,
 '{"version": 1, "description": "Database mutations must be idempotent and non-destructive without human approval.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)\\b(drop\\s+table(?!\\s+if\\s+exists)|drop\\s+database|truncate)\\b", "severity": "friction", "fallback_instruction": "Destructive SQL must be wrapped in review transactions."}',
 'Architectural Anchor: Safe Schema Migrations',
 'Anchor anchor:db_schema_migrations requires schema changes to be idempotent, forward and backward compatible migrations; destructive drops need human sign-off. A conflict flags the migration script as non-compliant and mandates transaction wrappers.'),
(3, 'anchor:rls_default_deny', 1,
 '{"version": 1, "description": "PostgREST tables must have RLS active and explicit non-public grant structures.", "check_type": "semantic_veto", "scope": "output", "predicate": "require_rls_enabled_on_schema", "severity": "friction", "fallback_instruction": "Enforce RLS default-deny."}',
 'Architectural Anchor: Relational Row-Level Security Defaults',
 'Anchor anchor:rls_default_deny ensures all entities exposed via PostgREST retain explicit Row-Level Security. Unauthenticated or public data leakage constitutes a critical architecture regression. Synthesized code must implement row filtering.'),
(14, 'anchor:dependency_provenance', 1,
 '{"version": 1, "description": "Enforces pinned dependency versions and strict registry origin validation.", "check_type": "regex_deny", "scope": "output", "pattern": "(?:npm\\s+i(?:nstall)?|pip\\s+install)\\s+(?!--exact)[a-zA-Z0-9_-]+(?:\\s*@(?!\\d)[a-zA-Z0-9_.-]+)?(?=\\s|$)", "severity": "friction", "fallback_instruction": "Dependencies must be pinned to exact semantic versions."}',
 'Architectural Anchor: Dependency Provenance',
 'Anchor anchor:dependency_provenance requires third-party packages, libraries, and containers to use pinned versions, checksum verification, and vetted registries. A conflict highlights the unpinned or unverified dependency in the synthesis output.'),
(15, 'anchor:cite_retrieved_nodes', 1,
 '{"version": 1, "description": "Synthesized conclusions must trace back to concrete retrieved node identifiers.", "check_type": "structural_check", "scope": "output", "predicate": "require_inline_citations", "severity": "friction", "fallback_instruction": "Append node provenance citations."}',
 'Epistemic Anchor: Cite Retrieved Nodes',
 'Anchor anchor:cite_retrieved_nodes requires synthesized responses to cite the atomic_notes.id or canonical URI behind each primary claim or code snippet. When confidence falls below 0.85 the post-check gate appends a verification disclaimer.'),
(16, 'anchor:surface_contradictions', 1,
 '{"version": 1, "description": "Opposing facts in active context must be synthesized with visible dialectic tension.", "check_type": "semantic_veto", "scope": "output", "predicate": "forbid_silent_contradiction_drop", "severity": "friction", "fallback_instruction": "Present both contradictory facts."}',
 'Epistemic Anchor: Surface Contradictions',
 'Anchor anchor:surface_contradictions requires that when retrieved notes present conflicting operational facts, both viewpoints are presented with their confidence scores. Silent deduplication is prohibited.'),
(17, 'anchor:prefer_cross_family_teacher', 1,
 '{"version": 1, "description": "Cross-family architecture required for consolidation, deduplication, and pruning validation.", "check_type": "structural_check", "scope": "sleep_cycle", "predicate": "enforce_teacher_model_diversity", "severity": "friction", "fallback_instruction": "Awaiting cross-family model evaluation."}',
 'Consolidation Anchor: Cross-Family Teacher',
 'Anchor anchor:prefer_cross_family_teacher requires sleep-cycle hygiene (deduplication, synthesis, tag promotion) to be validated by a model family distinct from the online agent and the escalation model. Otherwise the batch write is blocked and deferred to the cross-family queue.'),
(18, 'anchor:online_latency_budget', 1,
 '{"version": 1, "description": "Online inference and post-check pipeline must execute within a 250ms SLA.", "check_type": "structural_check", "scope": "output", "predicate": "enforce_sync_latency_ceiling", "severity": "friction", "fallback_instruction": "Heavy semantic gate bypassed due to latency budget."}',
 'Operations Anchor: Online Latency Budget',
 'Anchor anchor:online_latency_budget sets a 250 ms budget for real-time query execution, RAG assembly, and deterministic post-checks, with heavy work done asynchronously. On breach the heavy semantic checks are bypassed, the Tier 0 regex and SQL layers still run, and the SLA breach is logged.'),
(19, 'anchor:bounded_inward_densification', 1,
 '{"version": 1, "description": "Enforce the 33% calibrated likeness ceiling for new core cards and route esoteric or speculative entries to the exterior boundary ring so the memory bank densifies inward without ballooning.", "check_type": "structural_check", "scope": "ingest", "predicate": "enforce_core_likeness_ceiling", "severity": "friction", "fallback_instruction": "Route redundant core candidates to Hebbian reinforcement or sleep-cycle pruning."}',
 'Topology Anchor: Bounded Inward Densification',
 'Anchor anchor:bounded_inward_densification enforces the 33% calibrated likeness ceiling for new core cards and routes esoteric or speculative entries to the exterior ring, so the memory bank densifies inward without ballooning. Redundant core candidates go to Hebbian reinforcement or sleep-cycle pruning.');

INSERT INTO tags (tenant_id, name, criticality_tier, rule_expression)
SELECT zg_system_tenant(), s.name, s.tier, s.rule
FROM zg_seed_rules s
WHERE NOT EXISTS (SELECT 1 FROM tags t WHERE t.tenant_id = zg_system_tenant() AND t.name = s.name)
ORDER BY s.ord;

INSERT INTO atomic_notes (id, tenant_id, content, summary, source_uri, status, ring, confidence,
                          metadata, human_verified, verified_by, verified_at)
SELECT format('c0000000-0000-0000-0000-%s', lpad(s.ord::text, 12, '0'))::uuid,
       zg_system_tenant(), s.content, s.summary,
       'urn:zettel-gress:seed:05:' || s.name, 'active', 'core', 1.00,
       jsonb_build_object('seed', true, 'governance_tier', s.tier, 'tag', s.name),
       true, 'seed:doc05', clock_timestamp()
FROM zg_seed_rules s
WHERE NOT EXISTS (SELECT 1 FROM atomic_notes n
                  WHERE n.id = format('c0000000-0000-0000-0000-%s', lpad(s.ord::text, 12, '0'))::uuid)
ORDER BY s.ord;

INSERT INTO note_tags (note_id, tag_id, tenant_id, confidence, validated_by)
SELECT format('c0000000-0000-0000-0000-%s', lpad(s.ord::text, 12, '0'))::uuid, t.id,
       zg_system_tenant(), 1.00, 'human'
FROM zg_seed_rules s
JOIN tags t ON t.tenant_id = zg_system_tenant() AND t.name = s.name
WHERE NOT EXISTS (SELECT 1 FROM note_tags nt
                  WHERE nt.note_id = format('c0000000-0000-0000-0000-%s', lpad(s.ord::text, 12, '0'))::uuid
                    AND nt.tag_id = t.id)
ORDER BY s.ord;

INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id, new_state, reason)
SELECT zg_system_tenant(), '00000000-0000-0000-0000-000000000001', 'seed_bootstrap_governance', 'tags',
       '00000000-0000-0000-0000-000000000000',
       '{"seeded_tier_0_count": 10, "seeded_tier_1_count": 9, "bootstrap_version": 1}'::jsonb,
       'Initial bootstrap of Zettel-Gress Tier 0 Axioms and Tier 1 Anchors via Document 05 spec.'
WHERE NOT EXISTS (SELECT 1 FROM governance_audit_log WHERE action = 'seed_bootstrap_governance');
