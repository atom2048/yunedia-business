import type { SqlDatabase } from "../db/types";
import { ROLE_NAMES, ROLE_PERMISSIONS, type RoleName } from "../domain/rbac";
import { addHoursIso, newId, nowIso, randomToken, sha256Hex } from "../util";

/**
 * Global (non-tenant) store: users, credentials, WebAuthn challenges,
 * sessions, organization provisioning and invitation-token lookup.
 *
 * This is the ONLY module besides the tenant DAL that issues SQL,
 * and it never touches tenant-owned business tables except during
 * organization provisioning and invitation acceptance, where the
 * tenant is taken from a server-side record (the new organization,
 * or the invitation row) — never from request input.
 */

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  status: string;
  created_at: string;
}

export async function createUser(
  db: SqlDatabase,
  email: string,
  displayName: string,
): Promise<UserRow> {
  const id = newId();
  const t = nowIso();
  await db
    .prepare(
      "INSERT INTO users (id, email, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
    )
    .bind(id, email, displayName, t, t)
    .run();
  return { id, email, display_name: displayName, status: "active", created_at: t };
}

export async function getUserByEmail(db: SqlDatabase, email: string): Promise<UserRow | null> {
  return db
    .prepare("SELECT id, email, display_name, status, created_at FROM users WHERE email = ?")
    .bind(email)
    .first<UserRow>();
}

export async function getUserById(db: SqlDatabase, id: string): Promise<UserRow | null> {
  return db
    .prepare("SELECT id, email, display_name, status, created_at FROM users WHERE id = ?")
    .bind(id)
    .first<UserRow>();
}

// ---------------------------------------------------------------------------
// Credentials (Passkeys)

export interface CredentialRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
}

export async function addCredential(
  db: SqlDatabase,
  userId: string,
  credentialId: string,
  publicKey: string,
  counter: number,
  transports: string[] | undefined,
): Promise<void> {
  const t = nowIso();
  await db
    .prepare(
      `INSERT INTO credentials (id, user_id, credential_id, public_key, counter, transports, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(newId(), userId, credentialId, publicKey, counter, transports ? JSON.stringify(transports) : null, t, t)
    .run();
}

export async function listCredentials(db: SqlDatabase, userId: string): Promise<CredentialRow[]> {
  const { results } = await db
    .prepare(
      "SELECT id, user_id, credential_id, public_key, counter, transports FROM credentials WHERE user_id = ?",
    )
    .bind(userId)
    .all<CredentialRow>();
  return results;
}

export async function getCredential(
  db: SqlDatabase,
  userId: string,
  credentialId: string,
): Promise<CredentialRow | null> {
  return db
    .prepare(
      "SELECT id, user_id, credential_id, public_key, counter, transports FROM credentials WHERE user_id = ? AND credential_id = ?",
    )
    .bind(userId, credentialId)
    .first<CredentialRow>();
}

export async function updateCredentialCounter(
  db: SqlDatabase,
  id: string,
  counter: number,
): Promise<void> {
  await db
    .prepare("UPDATE credentials SET counter = ?, updated_at = ?, version = version + 1 WHERE id = ?")
    .bind(counter, nowIso(), id)
    .run();
}

// ---------------------------------------------------------------------------
// WebAuthn challenges (single-use, short-lived)

export async function saveChallenge(
  db: SqlDatabase,
  userId: string | null,
  challenge: string,
  purpose: "registration" | "authentication",
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(newId(), userId, challenge, purpose, addHoursIso(0.1), nowIso()) // 6 minutes
    .run();
}

/** Returns true exactly once for a valid, unexpired challenge. */
export async function consumeChallenge(
  db: SqlDatabase,
  challenge: string,
  purpose: "registration" | "authentication",
): Promise<boolean> {
  const row = await db
    .prepare("SELECT id, expires_at FROM webauthn_challenges WHERE challenge = ? AND purpose = ?")
    .bind(challenge, purpose)
    .first<{ id: string; expires_at: string }>();
  if (!row) return false;
  await db.prepare("DELETE FROM webauthn_challenges WHERE id = ?").bind(row.id).run();
  return row.expires_at > nowIso();
}

// ---------------------------------------------------------------------------
// Sessions (server-side, revocable; only the token hash is stored)

export const SESSION_TTL_HOURS = 24 * 7;

export async function createSession(
  db: SqlDatabase,
  userId: string,
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken(32);
  const hash = await sha256Hex(token);
  const t = nowIso();
  const expiresAt = addHoursIso(SESSION_TTL_HOURS);
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, created_at, expires_at, revoked_at, last_seen_at) VALUES (?, ?, ?, ?, NULL, ?)",
    )
    .bind(hash, userId, t, expiresAt, t)
    .run();
  return { token, expiresAt };
}

/** Resolve a session token to its user, or null. Revoked, expired and
 * disabled-user sessions are rejected — this is re-checked on EVERY
 * request, and tenant access additionally re-checks membership on
 * every request (see buildTenantContext), so revocation takes
 * effect immediately. */
export async function getSessionUserId(db: SqlDatabase, token: string): Promise<string | null> {
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.user_id AS user_id
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.status = 'active'`,
    )
    .bind(hash, nowIso())
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

export async function revokeSession(db: SqlDatabase, token: string): Promise<void> {
  const hash = await sha256Hex(token);
  await db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(nowIso(), hash)
    .run();
}

export async function revokeAllSessions(db: SqlDatabase, userId: string): Promise<void> {
  await db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
    .bind(nowIso(), userId)
    .run();
}

// ---------------------------------------------------------------------------
// Organization provisioning

export interface ProvisionedOrg {
  organizationId: string;
  ownerMembershipId: string;
  roleIds: Record<RoleName, string>;
}

/** Create an organization, its six system roles with the permission
 * grants from RBAC_MATRIX.md, and the creator's Owner membership. */
export async function createOrganizationWithOwner(
  db: SqlDatabase,
  creatorUserId: string,
  name: string,
): Promise<ProvisionedOrg> {
  const orgId = newId();
  const t = nowIso();
  await db
    .prepare(
      `INSERT INTO organizations (id, tenant_id, name, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?)`,
    )
    .bind(orgId, orgId, name, creatorUserId, t, t)
    .run();

  const roleIds = {} as Record<RoleName, string>;
  for (const roleName of ROLE_NAMES) {
    const roleId = newId();
    roleIds[roleName] = roleId;
    await db
      .prepare(
        `INSERT INTO roles (id, tenant_id, name, is_system, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .bind(roleId, orgId, roleName, t, t)
      .run();
    for (const [perm, scope] of Object.entries(ROLE_PERMISSIONS[roleName])) {
      if (!scope) continue;
      await db
        .prepare(
          "INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (?, ?, ?, ?)",
        )
        .bind(orgId, roleId, perm, scope)
        .run();
    }
  }

  const membershipId = newId();
  await db
    .prepare(
      `INSERT INTO memberships (id, tenant_id, user_id, role_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(membershipId, orgId, creatorUserId, roleIds.owner, t, t)
    .run();

  return { organizationId: orgId, ownerMembershipId: membershipId, roleIds };
}

export interface UserMembershipSummary {
  organization_id: string;
  organization_name: string;
  membership_id: string;
  role_name: string;
  status: string;
}

export async function listUserMemberships(
  db: SqlDatabase,
  userId: string,
): Promise<UserMembershipSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS organization_id, o.name AS organization_name,
              m.id AS membership_id, r.name AS role_name, m.status AS status
         FROM memberships m
         JOIN organizations o ON o.id = m.tenant_id
         JOIN roles r ON r.id = m.role_id AND r.tenant_id = m.tenant_id
        WHERE m.user_id = ? AND m.deleted_at IS NULL AND m.status = 'active'
        ORDER BY o.created_at ASC`,
    )
    .bind(userId)
    .all<UserMembershipSummary>();
  return results;
}

export async function getOrganizationById(
  db: SqlDatabase,
  id: string,
): Promise<{ id: string; name: string; status: string } | null> {
  return db
    .prepare("SELECT id, name, status FROM organizations WHERE id = ? AND deleted_at IS NULL")
    .bind(id)
    .first<{ id: string; name: string; status: string }>();
}

/** Account-wide metered rows written for one UTC day, summed over
 * all tenants (Track B4 account budget guard). Used by pre-tenant
 * endpoints such as organization creation, where no TenantDal exists
 * yet. Mirrors TenantDal.getAccountRowsWritten. */
export async function getAccountUsageRowsWritten(db: SqlDatabase, day: string): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(rows_written), 0) AS n FROM usage_counters WHERE day = ?")
    .bind(day)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Invitations (token lookup is global; the tenant comes from the row)

export interface InvitationRow {
  id: string;
  tenant_id: string;
  token_hash: string;
  role_id: string;
  status: string;
  expires_at: string;
  created_by: string;
  accepted_by: string | null;
  accepted_at: string | null;
}

export async function getInvitationByTokenHash(
  db: SqlDatabase,
  tokenHash: string,
): Promise<InvitationRow | null> {
  return db
    .prepare(
      `SELECT id, tenant_id, token_hash, role_id, status, expires_at, created_by, accepted_by, accepted_at
         FROM invitations WHERE token_hash = ?`,
    )
    .bind(tokenHash)
    .first<InvitationRow>();
}

/** Accept an invitation: creates the membership in the invitation's
 * tenant. The tenant is taken from the invitation row (a server-side
 * record), never from the request. Returns the new membership id. */
export async function acceptInvitation(
  db: SqlDatabase,
  invitation: InvitationRow,
  userId: string,
): Promise<string> {
  const t = nowIso();
  const membershipId = newId();
  await db
    .prepare(
      `INSERT INTO memberships (id, tenant_id, user_id, role_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(membershipId, invitation.tenant_id, userId, invitation.role_id, t, t)
    .run();
  await db
    .prepare(
      `UPDATE invitations SET status = 'accepted', accepted_by = ?, accepted_at = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND status = 'pending'`,
    )
    .bind(userId, t, t, invitation.id)
    .run();
  return membershipId;
}
