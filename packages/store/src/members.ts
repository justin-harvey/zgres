/**
 * Tenant membership and SME workspace store operations (CC-1, ADR-0005 D1 & D6).
 *
 * Cross-tenant user discovery (`listUserTenants`) and atomic SME creation
 * (`createTenantWithOwner`) run through locked-down SECURITY DEFINER helpers
 * (`zg_user_tenants`, `zg_create_tenant_with_owner`). All member CRUD runs
 * under tenant RLS on `tenant_members`.
 */
import type { Db } from "./tx.ts";

export const TENANT_MEMBER_ROLES = ["owner", "admin", "member"] as const;
export type TenantMemberRole = (typeof TENANT_MEMBER_ROLES)[number];

export interface UserTenantMembership {
  tenant_id: string;
  tenant_name: string;
  role: TenantMemberRole;
  email: string;
  display_name: string | null;
  founder_preferred_channel: string;
  created_at: string;
}

export interface TenantMemberRecord {
  id: string;
  tenant_id: string;
  user_id: string;
  email: string;
  display_name: string | null;
  role: TenantMemberRole;
  created_at: string;
  updated_at: string;
}

export interface CreatedTenantWorkspace {
  tenant_id: string;
  tenant_name: string;
  role: TenantMemberRole;
  founder_preferred_channel: string;
  created_at: string;
}

export async function listUserTenants(db: Db, userId: string): Promise<UserTenantMembership[]> {
  const { rows } = await db.query<UserTenantMembership>(
    `SELECT tenant_id, tenant_name, role, email, display_name, founder_preferred_channel,
            created_at::text AS created_at
     FROM zg_user_tenants($1)`,
    [userId],
  );
  return rows;
}

export async function createTenantWithOwner(
  db: Db,
  input: {
    name: string;
    userId: string;
    email: string;
    displayName?: string | null;
    founderPreferredChannel?: string;
  },
): Promise<CreatedTenantWorkspace> {
  const { rows } = await db.query<CreatedTenantWorkspace>(
    `SELECT tenant_id, tenant_name, role, founder_preferred_channel,
            created_at::text AS created_at
     FROM zg_create_tenant_with_owner($1, $2, $3, $4, $5)`,
    [
      input.name,
      input.userId,
      input.email,
      input.displayName ?? null,
      input.founderPreferredChannel ?? "simulator",
    ],
  );
  const created = rows[0];
  if (!created) throw new Error("failed to create tenant workspace");
  return created;
}

export async function listTenantMembers(db: Db): Promise<TenantMemberRecord[]> {
  const { rows } = await db.query<TenantMemberRecord>(
    `SELECT id, tenant_id, user_id, email, display_name, role,
            created_at::text AS created_at, updated_at::text AS updated_at
     FROM tenant_members
     ORDER BY created_at ASC, id ASC`,
  );
  return rows;
}

export async function addTenantMember(
  db: Db,
  input: {
    tenantId: string;
    userId: string;
    email: string;
    displayName?: string | null;
    role: TenantMemberRole;
  },
): Promise<TenantMemberRecord> {
  const { rows } = await db.query<TenantMemberRecord>(
    `INSERT INTO tenant_members (tenant_id, user_id, email, display_name, role)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, tenant_id, user_id, email, display_name, role,
               created_at::text AS created_at, updated_at::text AS updated_at`,
    [input.tenantId, input.userId, input.email, input.displayName ?? null, input.role],
  );
  const member = rows[0];
  if (!member) throw new Error("failed to add tenant member");
  return member;
}

export async function updateTenantMemberRole(
  db: Db,
  memberId: string,
  role: TenantMemberRole,
): Promise<TenantMemberRecord | null> {
  const { rows } = await db.query<TenantMemberRecord>(
    `UPDATE tenant_members
     SET role = $2
     WHERE id = $1
     RETURNING id, tenant_id, user_id, email, display_name, role,
               created_at::text AS created_at, updated_at::text AS updated_at`,
    [memberId, role],
  );
  return rows[0] ?? null;
}

export async function removeTenantMember(db: Db, memberId: string): Promise<boolean> {
  const res = await db.query(`DELETE FROM tenant_members WHERE id = $1`, [memberId]);
  return (res.rowCount ?? 0) > 0;
}
