-- Yunedia Business — Phase 1 milestone 1 initial schema.
--
-- Design sources: docs/business/DATA_MODEL.md (MVP minimal entity set,
-- common columns), docs/business/TENANCY.md §5 (composite (id,
-- tenant_id) uniqueness + composite foreign keys so a row can never
-- reference a record belonging to another tenant at the DB level;
-- the DAL enforces the same rule again in code).
--
-- Conventions:
--   * Every tenant-owned table carries tenant_id, created_at,
--     updated_at, version (optimistic locking) and deleted_at
--     (logical delete). Exceptions per DATA_MODEL.md §2: global
--     subject tables (users, credentials, sessions,
--     webauthn_challenges, permissions) have no tenant_id, and
--     audit_events is append-only (no updated_at / version /
--     deleted_at).
--   * For organizations, tenant_id is the organization's own id
--     (the organization is its own tenant root).
--   * IDs are random UUIDs; no sequential ids are exposed.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  credential_id TEXT NOT NULL UNIQUE, -- base64url credential id from the authenticator
  public_key TEXT NOT NULL, -- base64url COSE public key
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT, -- JSON array of AuthenticatorTransport, or NULL
  device_label TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_credentials_user ON credentials (user_id);

-- Short-lived WebAuthn challenges (registration / authentication).
CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users (id),
  challenge TEXT NOT NULL UNIQUE, -- base64url
  purpose TEXT NOT NULL CHECK (purpose IN ('registration', 'authentication')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Server-side sessions. Only the SHA-256 hash of the bearer token is
-- stored (as id), so a database leak does not leak usable tokens.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, -- sha256 hex of the session token
  user_id TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions (user_id);

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL, -- = id (the organization is its own tenant root)
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
  created_by TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (id, tenant_id)
);

CREATE TABLE roles (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  name TEXT NOT NULL, -- owner | admin | manager | agent | member | viewer (system roles)
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (tenant_id, name),
  UNIQUE (id, tenant_id)
);

-- Global permission catalog (reference data, no tenant_id).
CREATE TABLE permissions (
  key TEXT PRIMARY KEY, -- e.g. 'workitem:create'
  description TEXT NOT NULL
);

CREATE TABLE role_permissions (
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  role_id TEXT NOT NULL,
  permission_key TEXT NOT NULL REFERENCES permissions (key),
  scope TEXT NOT NULL CHECK (scope IN ('org', 'team', 'assigned', 'own', 'related', 'designated')),
  PRIMARY KEY (role_id, permission_key),
  FOREIGN KEY (role_id, tenant_id) REFERENCES roles (id, tenant_id)
);

CREATE TABLE memberships (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  user_id TEXT NOT NULL REFERENCES users (id),
  role_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (tenant_id, user_id),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (role_id, tenant_id) REFERENCES roles (id, tenant_id)
);
CREATE INDEX idx_memberships_user ON memberships (user_id, status);

CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (tenant_id, name),
  UNIQUE (id, tenant_id)
);

CREATE TABLE team_members (
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  team_id TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, membership_id),
  FOREIGN KEY (team_id, tenant_id) REFERENCES teams (id, tenant_id),
  FOREIGN KEY (membership_id, tenant_id) REFERENCES memberships (id, tenant_id)
);

CREATE TABLE invitations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  token_hash TEXT NOT NULL UNIQUE, -- sha256 hex; the plaintext token is shown exactly once at issuance
  role_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users (id),
  accepted_by TEXT REFERENCES users (id),
  accepted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (id, tenant_id),
  FOREIGN KEY (role_id, tenant_id) REFERENCES roles (id, tenant_id)
);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  kind TEXT NOT NULL DEFAULT 'ticket' CHECK (kind IN ('ticket', 'task', 'case')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  reporter_user_id TEXT NOT NULL REFERENCES users (id),
  assignee_user_id TEXT REFERENCES users (id),
  assignee_team_id TEXT,
  due_at TEXT,
  created_by TEXT NOT NULL REFERENCES users (id),
  updated_by TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (id, tenant_id),
  FOREIGN KEY (assignee_team_id, tenant_id) REFERENCES teams (id, tenant_id)
);
CREATE INDEX idx_work_items_tenant_status ON work_items (tenant_id, status);
CREATE INDEX idx_work_items_tenant_assignee ON work_items (tenant_id, assignee_user_id);
CREATE INDEX idx_work_items_tenant_reporter ON work_items (tenant_id, reporter_user_id);

-- Ticket-specific attributes (WorkItem 1:1 extension, DATA_MODEL.md §5.2).
CREATE TABLE ticket_detail (
  work_item_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  impact TEXT,
  urgency TEXT,
  category TEXT,
  source TEXT NOT NULL DEFAULT 'internal',
  sla_target_minutes INTEGER,
  PRIMARY KEY (work_item_id),
  FOREIGN KEY (work_item_id, tenant_id) REFERENCES work_items (id, tenant_id)
);

-- Polymorphic target (target_type + target_id): no FK can be declared,
-- so the DAL is the only guard (TENANCY.md §5) and the adversarial
-- tests cover this path explicitly.
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  target_type TEXT NOT NULL DEFAULT 'workitem',
  target_id TEXT NOT NULL,
  author_user_id TEXT NOT NULL REFERENCES users (id),
  body TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users (id),
  updated_by TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (id, tenant_id)
);
CREATE INDEX idx_comments_target ON comments (tenant_id, target_type, target_id);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  target_type TEXT NOT NULL DEFAULT 'workitem',
  target_id TEXT NOT NULL,
  requester_user_id TEXT NOT NULL REFERENCES users (id),
  approver_user_id TEXT REFERENCES users (id), -- NULL = any user with approval:decide
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by TEXT REFERENCES users (id),
  decided_at TEXT,
  decision_note TEXT,
  created_by TEXT NOT NULL REFERENCES users (id),
  updated_by TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (id, tenant_id)
);
CREATE INDEX idx_approvals_target ON approvals (tenant_id, target_id, status);

-- Append-only audit trail. No updated_at / version / deleted_at by
-- design; the application exposes no UPDATE or DELETE path for it.
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  actor_user_id TEXT, -- NULL for system actions
  action TEXT NOT NULL, -- e.g. 'workitem.create', 'approval.decide', 'membership.revoke'
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  occurred_at TEXT NOT NULL,
  detail TEXT, -- JSON summary of important fields; never secrets or full bodies
  request_id TEXT,
  idempotency_key TEXT
);
CREATE INDEX idx_audit_tenant_time ON audit_events (tenant_id, occurred_at);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  recipient_user_id TEXT NOT NULL REFERENCES users (id),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  resource_type TEXT,
  resource_id TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (id, tenant_id)
);
CREATE INDEX idx_notifications_recipient ON notifications (tenant_id, recipient_user_id, read_at);

-- Stored idempotent responses for mutating POST endpoints
-- (API_SPEC.md §4). scope_key is the organization id for org-scoped
-- endpoints, or 'user:<userId>' for pre-tenant endpoints.
CREATE TABLE idempotency_keys (
  scope_key TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, endpoint, idem_key)
);

-- Permission catalog (reference data).
INSERT INTO permissions (key, description) VALUES
  ('workitem:read', 'Read work items within the granted scope'),
  ('workitem:create', 'Create work items'),
  ('workitem:update', 'Update work items within the granted scope'),
  ('workitem:assign', 'Assign work items to members or teams'),
  ('workitem:transition', 'Change work item status within the granted scope'),
  ('workitem:delete', 'Logically delete work items'),
  ('comment:create', 'Add comments to readable work items'),
  ('approval:request', 'Request approval for a work item'),
  ('approval:decide', 'Approve or reject approval requests'),
  ('approval:read', 'Read approval requests within the granted scope'),
  ('member:read', 'List organization members'),
  ('member:invite', 'Issue and revoke invitations'),
  ('member:role', 'Change member roles'),
  ('member:revoke', 'Revoke memberships'),
  ('team:manage', 'Create teams and manage team members'),
  ('org:settings', 'Change organization settings'),
  ('org:delete', 'Close the organization (Owner only)'),
  ('org:export', 'Export organization data'),
  ('audit:read', 'Read the organization audit trail'),
  ('usage:read', 'Read organization usage counters');
