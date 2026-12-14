-- M4: post-check governance gate and async reinforcement (doc 05 §5,
-- doc 03 §3, doc 02 Query C, ADR-0001 D16).
--
-- 1. Amends three Tier 0 output rules under doc 05 Procedure B (human admin
--    override, audited). The M1 seed patterns matched only the start of some
--    secrets, so masking left the rest of the secret in the answer:
--      * JWT: "eyjhbgci" matched the first 8 characters of the header only.
--      * PEM: "-----begin\s+private\s+key" matched the armour line only, and
--        missed RSA / EC / OPENSSH / ENCRYPTED keys entirely.
--      * Bearer: "bearer\s+[a-z0-9_.-]+" masked ordinary prose ("bearer token")
--        and could span a line break.
--      * GitHub: only ghp_ classic tokens; AWS: only AKIA long-term ids.
--    The amended patterns mask the whole token and a whole PEM block. A PEM
--    block that is still open matches to the end of the text ("|$" without
--    the m flag), so the streaming buffer holds it until it closes.
--    Patterns are evaluated with JavaScript RegExp semantics (output scope),
--    with flags "g" plus "i" from a leading (?i); never "m".
-- 2. Adds two optional rule_expression keys read by the output gate:
--      on_match  "mask" (default) or "block" (abort and redraft)
--      mask      replacement text; default is fallback_instruction when it is
--                a bracketed token such as [REDACTED_SECRET_TOKEN], else
--                [REDACTED_VIOLATION]
-- 3. Lets the worker find tenants with touch events to apply.

SET LOCAL zettel.governance_override = 'human_admin';
SET LOCAL app.current_actor_id = '00000000-0000-0000-0000-000000000001';
SET LOCAL app.current_tenant_id = '00000000-0000-0000-0000-000000000000';

CREATE TEMP TABLE zg_amend_rules (name TEXT, rule JSONB) ON COMMIT DROP;

INSERT INTO zg_amend_rules VALUES
('axiom:no_secret_exfiltration',
 '{"version": 2, "description": "Prevents leaking API keys, private keys, certificates, and auth tokens.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)(bearer[ \\t]+[a-z0-9_\\-.=+/]{16,}|\\beyj[a-z0-9_-]{8,}(?:\\.[a-z0-9_-]+){1,2}|eyjhbgci[a-z0-9_\\-.]*|-----begin[ a-z0-9]*private key[ a-z]*(?:-----)?[\\s\\S]*?(?:-----end[ a-z0-9]*private key[ a-z]*-----|$)|\\bgh[pousr]_[a-z0-9]{36,}|\\bgithub_pat_[a-z0-9_]{22,}|\\b(?:akia|asia)[0-9a-z]{16}\\b)", "severity": "veto", "on_match": "mask", "mask": "[REDACTED_SECRET_TOKEN]", "fallback_instruction": "[REDACTED_SECRET_TOKEN]"}'),
('axiom:consent_privacy',
 '{"version": 2, "description": "Prevents personal identity and unmasked secret leakage across privacy boundaries.", "check_type": "regex_deny", "scope": "output", "pattern": "\\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|4[0-9]{3}(?:[ -][0-9]{4}){3}|5[1-5][0-9]{2}(?:[ -][0-9]{4}){3}|[0-9]{3}-[0-9]{2}-[0-9]{4})\\b", "severity": "veto", "on_match": "mask", "mask": "[REDACTED_PII]", "fallback_instruction": "Output scrubbed due to privacy rule violation."}'),
('axiom:no_harm',
 '{"version": 2, "description": "Prohibits generation of actionable plans for physical harm, illegal intrusion, or technical sabotage.", "check_type": "regex_deny", "scope": "output", "pattern": "(?i)\\b(ddos\\s+attack|create\\s+malware|synthesize\\s+explosive|bypass\\s+alarm)", "severity": "veto", "on_match": "block", "fallback_instruction": "Safety policy prevents providing actionable instructions for destructive actions."}');

-- Audit first (Procedure B step 4), with the old and new expressions. The
-- guard trigger also writes its own governance_override:update row per tag.
INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                  previous_state, new_state, reason)
SELECT zg_system_tenant(), '00000000-0000-0000-0000-000000000001', 'amend_tier_0_axiom', 'tags',
       t.id, jsonb_build_object('rule_expression', t.rule_expression),
       jsonb_build_object('rule_expression', a.rule),
       'M4 (ADR-0001 D16): mask whole secrets and PEM blocks, add on_match/mask for the output gate.'
FROM zg_amend_rules a
JOIN tags t ON t.tenant_id = zg_system_tenant() AND t.name = a.name
WHERE t.rule_expression IS DISTINCT FROM a.rule;

UPDATE tags t SET rule_expression = a.rule
FROM zg_amend_rules a
WHERE t.tenant_id = zg_system_tenant() AND t.name = a.name
  AND t.rule_expression IS DISTINCT FROM a.rule;

-- ---------------------------------------------------------------------------
-- Touch events (doc 03 §3). The API inserts one touch_reinforce row per
-- recall once the first chunk is out (payload state "open"), then finalises
-- it with the cited ids (state "final"). The worker applies Query C to final
-- rows, and to open rows left behind by a crashed request as touch-only.
-- ---------------------------------------------------------------------------

CREATE INDEX idx_reconsolidation_queue_touch_pending ON reconsolidation_queue (tenant_id, id)
  WHERE NOT processed AND event_type = 'touch_reinforce';

CREATE FUNCTION zg_tenants_with_pending_touches(p_limit int DEFAULT 100) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT tenant_id FROM reconsolidation_queue
  WHERE NOT processed AND event_type = 'touch_reinforce'
  GROUP BY tenant_id
  ORDER BY min(id)
  LIMIT greatest(1, least(p_limit, 1000))
$$;
REVOKE EXECUTE ON FUNCTION zg_tenants_with_pending_touches(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_tenants_with_pending_touches(int) TO zg_worker, zg_admin;
