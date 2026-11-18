import type { SqlDatabase } from "../db/types";
import { err } from "../domain/errors";
import type { Permission, RoleName, Scope } from "../domain/rbac";

/**
 * Tenant Context (TENANCY.md §2).
 *
 * It is built ONLY from the authenticated user and their Membership
 * row. An organization id supplied by the request (path, query, body,
 * header) is treated as a *selection request*: it is adopted only
 * after the server confirms an active membership. Handlers and the
 * DAL receive this context; nothing downstream re-reads tenant ids
 * from the request.
 */
export interface TenantContext {
  userId: string;
  organizationId: string;
  membershipId: string;
  roleName: RoleName;
  permissions: ReadonlyMap<Permission, Scope>;
  teamIds: readonly string[];
  requestId: string;
}

export function scopeFor(ctx: TenantContext, permission: Permission): Scope | undefined {
  return ctx.permissions.get(permission);
}

/** Throws 403 when the permission is absent. Returns the scope. */
export function requirePermission(ctx: TenantContext, permission: Permission): Scope {
  const scope = ctx.permissions.get(permission);
  if (!scope) throw err.forbidden();
  return scope;
}

interface MembershipRow {
  id: string;
  role_name: string;
}

/**
 * Build the Tenant Context for (userId, requestedOrganizationId).
 * Any failure — organization missing/closed, no membership,
 * membership not active — is reported as 404 so that the existence
 * of other organizations is not leaked (TENANCY.md §3-3).
 */
export async function buildTenantContext(
  db: SqlDatabase,
  userId: string,
  requestedOrganizationId: string,
  requestId: string,
): Promise<TenantContext> {
  const org = await db
    .prepare(
      "SELECT id, status FROM organizations WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(requestedOrganizationId)
    .first<{ id: string; status: string }>();
  if (!org || org.status !== "active") throw err.notFound("organization");

  const membership = await db
    .prepare(
      `SELECT m.id AS id, r.name AS role_name
         FROM memberships m
         JOIN roles r ON r.id = m.role_id AND r.tenant_id = m.tenant_id
        WHERE m.user_id = ? AND m.tenant_id = ? AND m.status = 'active' AND m.deleted_at IS NULL`,
    )
    .bind(userId, requestedOrganizationId)
    .first<MembershipRow>();
  if (!membership) throw err.notFound("organization");

  const { results: grants } = await db
    .prepare(
      `SELECT rp.permission_key AS k, rp.scope AS s
         FROM role_permissions rp
         JOIN memberships m ON m.role_id = rp.role_id AND m.tenant_id = rp.tenant_id
        WHERE m.id = ?`,
    )
    .bind(membership.id)
    .all<{ k: string; s: string }>();
  const permissions = new Map<Permission, Scope>();
  for (const g of grants) permissions.set(g.k as Permission, g.s as Scope);

  const { results: teams } = await db
    .prepare("SELECT team_id FROM team_members WHERE membership_id = ? AND tenant_id = ?")
    .bind(membership.id, requestedOrganizationId)
    .all<{ team_id: string }>();

  return {
    userId,
    organizationId: requestedOrganizationId,
    membershipId: membership.id,
    roleName: membership.role_name as RoleName,
    permissions,
    teamIds: teams.map((t) => t.team_id),
    requestId,
  };
}
