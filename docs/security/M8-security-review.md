# M8 Security Review: RLS, Roles, Override Path, and Audit Integrity

- Date: 2026-12-17
- Scope: PostgreSQL schema through `0030_m8_merkle_checkpoints.sql`, API/worker/CLI role boundaries, and governance audit tamper-evidence.
- Automated verification: `db/tests/m8_merkle_and_security.test.ts`, `db/tests/rls.test.ts`, `db/tests/execute_lockdown.test.ts`, `db/tests/guardrails.test.ts`, `db/tests/hosted.test.ts`.

## 1. Row-Level Security (RLS)
- **Invariant:** Every tenant-owned table in `public` (every regular or partitioned table carrying a `tenant_id` column) has `relrowsecurity = true` with default-deny policies keyed on `current_setting('app.current_tenant_id')`.
- **Verification:** `m8_merkle_and_security.test.ts` introspects `pg_class` + `pg_attribute` across the entire `public` schema so any future migration that introduces a `tenant_id` table without `ENABLE ROW LEVEL SECURITY` fails CI immediately.
- **Boundary:** As noted in ADR-0001 D13, tenant identity is asserted by `zettel-api` / `zettel-worker` via `SET LOCAL app.current_tenant_id` after verifying an API key or Supabase Auth JWT (`tenant_members` lookup). App database roles (`zg_api`, `zg_worker`) must never be exposed directly to untrusted callers.

## 2. Role Separation & No Self-Escalation
- **Roles:** `zg_api` (online request path), `zg_worker` (background sleep/touch/ingest jobs), `zg_admin` (human admin CLI and Tier 0/1 procedures), plus `zg_teacher` (per-tenant sleep agent logins).
- **Override path (`zg_is_admin()`):** Requires `zettel.governance_override = 'human_admin'` AND a role that is either a superuser or a member of `zg_admin` that is **not** also a member of `zg_api` or `zg_worker`. Even a mistaken `GRANT zg_admin TO zg_worker` cannot elevate the worker.
- **`SECURITY DEFINER` lockdown:** Automated tests verify that zero non-trigger `SECURITY DEFINER` functions in `public` are executable by `PUBLIC`, and every one pins `search_path = public, pg_temp` to prevent search-path hijacking.
- **Hosted Supabase hardening:** `zg_harden_api_roles()` (migration `0014`) revokes all privileges and default privileges from `anon`, `authenticated`, and `service_role`, and `scripts/migrate.ts` re-runs it after every migration.

## 3. Audit Chain & RFC 9162 Merkle Checkpoints
- **Hash chain:** `governance_audit_log` enforces a serialized global SHA-256 hash chain (`prev_hash || canonical_json`) with `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers raising `ERR-AUDIT-APPEND-ONLY`, and `UPDATE`/`DELETE`/`TRUNCATE` revoked from `zg_api` and `zg_worker`.
- **Merkle checkpoints (`0030_m8_merkle_checkpoints.sql`):** Addresses ADR-0001 D12's truncate-and-rechain threat model. `zg_create_audit_checkpoint()` computes an RFC 9162 Merkle root (`0x00` leaf domain, `0x01` interior node domain) under the audit chain advisory lock and writes an append-only row to `governance_audit_checkpoints`.
- **Verification:** `zg audit verify` and `verifyAuditWithCheckpoints()` recompute every checkpoint root from `zg_audit_leaf_hashes()` and verify RFC 9162 consistency proofs between consecutive checkpoints. Operators can also export checkpoint roots out-of-band (e.g. to WORM storage or a transparency log) to detect full database rollback.

## 4. Residual Risks & Operational Recommendations
1. **Audit advisory lock contention:** `zg_audit_chain_insert()` serializes audit inserts globally. Under heavy concurrent sleep-cycle applies, batching or chunked applies should be monitored via `zgres_audit_chain_length` and DB lock wait metrics.
2. **External anchoring:** Storing `governance_audit_checkpoints` inside the same database protects against silent in-place tampering by app roles, but defending against a compromised PostgreSQL superuser requires shipping checkpoint `root_hash` + `tree_size` to an external append-only sink.
3. **MCP transport auth:** `zettel-mcp` currently uses API keys and loopback `Host` allowlisting; deploy behind TLS / OAuth 2.1 before exposing to the public internet.
