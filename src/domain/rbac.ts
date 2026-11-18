/**
 * RBAC model (docs/business/RBAC_MATRIX.md).
 *
 * Authorization never compares role-name strings in handlers: every
 * endpoint declares a Permission, and the effective permission set
 * (permission -> scope) is derived from the member's role via this
 * table, which mirrors RBAC_MATRIX.md §2. Tenant isolation is
 * enforced separately (and first) by the DAL; scopes only narrow
 * access *within* the tenant.
 *
 * Scope semantics for work items:
 *   org       – every record in the organization
 *   team      – assigned to the user, or to a team the user belongs to
 *   assigned  – assigned to the user (update/transition)
 *   own       – reporter is the user (update/transition);
 *               for reads, reporter is the user OR assigned to the user
 *   related   – the user is requester/approver of the approval, or
 *               can read the target work item
 *   designated– only the specific record the user was designated for
 *               (approval:decide when named as approver)
 */

export const ROLE_NAMES = ["owner", "admin", "manager", "agent", "member", "viewer"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/** Higher rank = more privileged. Used for invitation/role-change
 * rules (an actor cannot grant a role above their own). */
export const ROLE_RANK: Record<RoleName, number> = {
  viewer: 0,
  member: 1,
  agent: 2,
  manager: 3,
  admin: 4,
  owner: 5,
};

export const PERMISSIONS = [
  "workitem:read",
  "workitem:create",
  "workitem:update",
  "workitem:assign",
  "workitem:transition",
  "workitem:delete",
  "comment:create",
  "approval:request",
  "approval:decide",
  "approval:read",
  "member:read",
  "member:invite",
  "member:role",
  "member:revoke",
  "team:manage",
  "org:settings",
  "org:delete",
  "org:export",
  "audit:read",
  "usage:read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export type Scope = "org" | "team" | "assigned" | "own" | "related" | "designated";

type Grant = Partial<Record<Permission, Scope>>;

const org = (perms: Permission[]): Grant =>
  Object.fromEntries(perms.map((p) => [p, "org" as Scope]));

/** Mirrors RBAC_MATRIX.md §2 for the MVP surface. */
export const ROLE_PERMISSIONS: Record<RoleName, Grant> = {
  owner: org([...PERMISSIONS]),
  admin: org(PERMISSIONS.filter((p) => p !== "org:delete")),
  manager: {
    ...org([
      "workitem:read",
      "workitem:create",
      "workitem:update",
      "workitem:assign",
      "workitem:transition",
      "comment:create",
      "approval:request",
      "approval:decide",
      "approval:read",
      "member:read",
      "team:manage",
    ]),
  },
  agent: {
    "workitem:read": "team",
    "workitem:create": "org",
    "workitem:update": "assigned",
    "workitem:transition": "assigned",
    "comment:create": "org", // target must still be readable (enforced in DAL/service)
    "approval:request": "org",
    "approval:decide": "designated", // only approvals naming this user as approver
    "approval:read": "related",
    "member:read": "org",
  },
  member: {
    "workitem:read": "own",
    "workitem:create": "org",
    "workitem:update": "own",
    "workitem:transition": "own",
    "comment:create": "org", // target must still be readable
    "approval:request": "org",
    "approval:read": "own", // own requests only
    "member:read": "org",
  },
  viewer: {
    "workitem:read": "org", // read-only
    "member:read": "org",
  },
};

export function isRoleName(v: string): v is RoleName {
  return (ROLE_NAMES as readonly string[]).includes(v);
}
