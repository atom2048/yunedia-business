import type { SqlDatabase, SqlStatement } from "../db/types";
import { err } from "../domain/errors";
import type { Scope } from "../domain/rbac";
import {
  METERING_EXCLUDED_TABLES,
  STORAGE_OVERHEAD_FACTOR,
  STORAGE_ROW_OVERHEAD_BYTES,
  d1RowsWrittenEstimate,
  evaluateFairUse,
  utcDay,
  type FairUseStatus,
} from "../domain/usage";
import { newId, nowIso } from "../util";
import type { TenantContext } from "./context";

/**
 * Tenant DAL (TENANCY.md §3).
 *
 * Every method takes the Tenant Context as a constructor-bound value
 * and automatically applies `tenant_id = ctx.organizationId` to every
 * read and write. Callers can never supply a tenant_id. Lookups by id
 * combine id + tenant_id, so another tenant's id behaves exactly
 * like a non-existent id. Writes that reference related records
 * (assignee, team, approver, comment/approval targets) validate the
 * referenced record's tenant through the same scoping, and composite
 * foreign keys in the schema back this up at the database level.
 */

export interface WorkItemRow {
  id: string;
  tenant_id: string;
  kind: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  reporter_user_id: string;
  assignee_user_id: string | null;
  assignee_team_id: string | null;
  due_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface CommentRow {
  id: string;
  target_id: string;
  author_user_id: string;
  body: string;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface ApprovalRow {
  id: string;
  target_id: string;
  requester_user_id: string;
  approver_user_id: string | null;
  status: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface MemberRow {
  membership_id: string;
  user_id: string;
  email: string;
  display_name: string;
  role_id: string;
  role_name: string;
  status: string;
  created_at: string;
}

export interface TeamRow {
  id: string;
  name: string;
  created_at: string;
}

export interface AuditRow {
  id: string;
  actor_user_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  occurred_at: string;
  detail: string | null;
}

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string;
  resource_type: string | null;
  resource_id: string | null;
  read_at: string | null;
  created_at: string;
}

const WORK_ITEM_COLS =
  "id, tenant_id, kind, title, description, status, priority, reporter_user_id, assignee_user_id, assignee_team_id, due_at, created_at, updated_at, version";

// ---------------------------------------------------------------------------
// Usage metering (Track B4, HOSTED_FREE_POLICY.md)
//
// Every write statement executed through the tenant DAL is recorded
// in usage_counters (one row per tenant per UTC day): the logical
// rows affected, the D1-equivalent estimate (index-adjusted, see
// src/domain/usage.ts) and the statement count. The counter upsert
// itself runs on the RAW database handle, so it is never metered.
// Scope limits, honestly stated: writes issued by the global store
// (src/dal/store.ts — sessions, credentials, organization
// provisioning) are not attributed to a tenant here; provisioning is
// a fixed one-time cost measured in tests/cost-measurement.test.ts
// and carried in COST_MODEL.md §9 instead.

function parseWriteTarget(sql: string): string | null {
  const m =
    /^\s*INSERT\s+INTO\s+["'`]?(\w+)/i.exec(sql) ??
    /^\s*UPDATE\s+["'`]?(\w+)/i.exec(sql) ??
    /^\s*DELETE\s+FROM\s+["'`]?(\w+)/i.exec(sql);
  const table: string | undefined = m?.[1];
  return table ?? null;
}

function meterWrites(raw: SqlDatabase, tenantId: string): SqlDatabase {
  return {
    prepare(sql: string): SqlStatement {
      const table = parseWriteTarget(sql);
      let stmt = raw.prepare(sql);
      const api: SqlStatement = {
        bind(...p: unknown[]) {
          stmt = stmt.bind(...p);
          return api;
        },
        async run() {
          const r = await stmt.run();
          if (table && r.changes > 0 && !METERING_EXCLUDED_TABLES.has(table)) {
            const t = nowIso();
            await raw
              .prepare(
                `INSERT INTO usage_counters (tenant_id, day, rows_written, logical_rows_written, operations, updated_at)
                 VALUES (?, ?, ?, ?, 1, ?)
                 ON CONFLICT (tenant_id, day) DO UPDATE SET
                   rows_written = rows_written + excluded.rows_written,
                   logical_rows_written = logical_rows_written + excluded.logical_rows_written,
                   operations = operations + 1,
                   updated_at = excluded.updated_at`,
              )
              .bind(tenantId, utcDay(), d1RowsWrittenEstimate(table, r.changes), r.changes, t)
              .run();
          }
          return r;
        },
        all: () => stmt.all(),
        first: () => stmt.first(),
      };
      return api;
    },
    exec: (sql: string) => raw.exec(sql),
  };
}

export class TenantDal {
  /** Unmetered handle, reserved for usage-counter maintenance. */
  private readonly raw: SqlDatabase;
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase, private readonly ctx: TenantContext) {
    this.raw = db;
    this.db = meterWrites(db, ctx.organizationId);
  }

  private get tenant(): string {
    return this.ctx.organizationId;
  }

  // -------------------------------------------------------------------------
  // Audit & notifications

  async audit(
    action: string,
    resourceType: string,
    resourceId: string | null,
    detail?: Record<string, unknown>,
    actorUserId: string | null = this.ctx.userId,
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audit_events (id, tenant_id, actor_user_id, action, resource_type, resource_id, occurred_at, detail, request_id, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        this.tenant,
        actorUserId,
        action,
        resourceType,
        resourceId,
        nowIso(),
        detail ? JSON.stringify(detail) : null,
        this.ctx.requestId,
        null,
      )
      .run();
  }

  /** Notify a user of this tenant. Recipients who are not active
   * members are silently skipped: notifications never cross tenants. */
  async notify(
    recipientUserId: string,
    type: string,
    title: string,
    body: string,
    resourceType?: string,
    resourceId?: string,
  ): Promise<void> {
    const member = await this.getActiveMembershipOf(recipientUserId);
    if (!member) return;
    const t = nowIso();
    await this.db
      .prepare(
        `INSERT INTO notifications (id, tenant_id, recipient_user_id, type, title, body, resource_type, resource_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(newId(), this.tenant, recipientUserId, type, title, body, resourceType ?? null, resourceId ?? null, t, t)
      .run();
  }

  async listNotifications(limit = 50): Promise<NotificationRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, type, title, body, resource_type, resource_id, read_at, created_at
           FROM notifications
          WHERE tenant_id = ? AND recipient_user_id = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(this.tenant, this.ctx.userId, limit)
      .all<NotificationRow>();
    return results;
  }

  async markNotificationRead(id: string): Promise<boolean> {
    const r = await this.db
      .prepare(
        "UPDATE notifications SET read_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ? AND recipient_user_id = ? AND read_at IS NULL",
      )
      .bind(nowIso(), nowIso(), id, this.tenant, this.ctx.userId)
      .run();
    return r.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Organization, members, teams

  async getOrganization(): Promise<{ id: string; name: string; status: string; created_at: string }> {
    const row = await this.db
      .prepare("SELECT id, name, status, created_at FROM organizations WHERE id = ?")
      .bind(this.tenant)
      .first<{ id: string; name: string; status: string; created_at: string }>();
    if (!row) throw err.notFound("organization");
    return row;
  }

  async renameOrganization(name: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE organizations SET name = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL",
      )
      .bind(name, nowIso(), this.tenant)
      .run();
  }

  async closeOrganization(): Promise<void> {
    await this.db
      .prepare(
        "UPDATE organizations SET status = 'closed', updated_at = ?, version = version + 1 WHERE id = ?",
      )
      .bind(nowIso(), this.tenant)
      .run();
    // Pending invitations die with the organization (RBAC_MATRIX.md §4).
    await this.db
      .prepare(
        "UPDATE invitations SET status = 'revoked', updated_at = ? WHERE tenant_id = ? AND status = 'pending'",
      )
      .bind(nowIso(), this.tenant)
      .run();
  }

  async listMembers(): Promise<MemberRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT m.id AS membership_id, m.user_id AS user_id, u.email AS email,
                u.display_name AS display_name, m.role_id AS role_id, r.name AS role_name,
                m.status AS status, m.created_at AS created_at
           FROM memberships m
           JOIN users u ON u.id = m.user_id
           JOIN roles r ON r.id = m.role_id AND r.tenant_id = m.tenant_id
          WHERE m.tenant_id = ? AND m.deleted_at IS NULL
          ORDER BY m.created_at ASC`,
      )
      .bind(this.tenant)
      .all<MemberRow>();
    return results;
  }

  async getMembership(membershipId: string): Promise<MemberRow | null> {
    return this.db
      .prepare(
        `SELECT m.id AS membership_id, m.user_id AS user_id, u.email AS email,
                u.display_name AS display_name, m.role_id AS role_id, r.name AS role_name,
                m.status AS status, m.created_at AS created_at
           FROM memberships m
           JOIN users u ON u.id = m.user_id
           JOIN roles r ON r.id = m.role_id AND r.tenant_id = m.tenant_id
          WHERE m.tenant_id = ? AND m.id = ? AND m.deleted_at IS NULL`,
      )
      .bind(this.tenant, membershipId)
      .first<MemberRow>();
  }

  /** Active membership of an arbitrary user in THIS tenant, or null.
   * Used to validate assignees/approvers: a user id from another
   * organization simply has no membership here and is rejected. */
  async getActiveMembershipOf(userId: string): Promise<MemberRow | null> {
    return this.db
      .prepare(
        `SELECT m.id AS membership_id, m.user_id AS user_id, u.email AS email,
                u.display_name AS display_name, m.role_id AS role_id, r.name AS role_name,
                m.status AS status, m.created_at AS created_at
           FROM memberships m
           JOIN users u ON u.id = m.user_id
           JOIN roles r ON r.id = m.role_id AND r.tenant_id = m.tenant_id
          WHERE m.tenant_id = ? AND m.user_id = ? AND m.status = 'active' AND m.deleted_at IS NULL`,
      )
      .bind(this.tenant, userId)
      .first<MemberRow>();
  }

  async getRoleByName(name: string): Promise<{ id: string; name: string } | null> {
    return this.db
      .prepare("SELECT id, name FROM roles WHERE tenant_id = ? AND name = ? AND deleted_at IS NULL")
      .bind(this.tenant, name)
      .first<{ id: string; name: string }>();
  }

  async setMembershipRole(membershipId: string, roleId: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE memberships SET role_id = ?, updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ?",
      )
      .bind(roleId, nowIso(), membershipId, this.tenant)
      .run();
  }

  async revokeMembership(membershipId: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE memberships SET status = 'revoked', updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ?",
      )
      .bind(nowIso(), membershipId, this.tenant)
      .run();
  }

  /** Side effects of a revocation (RBAC_MATRIX.md §4): open work is
   * unassigned, and invitations the user issued are revoked. */
  async applyRevocationSideEffects(userId: string): Promise<void> {
    const t = nowIso();
    await this.db
      .prepare(
        `UPDATE work_items SET assignee_user_id = NULL, updated_by = ?, updated_at = ?, version = version + 1
          WHERE tenant_id = ? AND assignee_user_id = ? AND status NOT IN ('closed', 'cancelled') AND deleted_at IS NULL`,
      )
      .bind(this.ctx.userId, t, this.tenant, userId)
      .run();
    await this.db
      .prepare(
        "UPDATE invitations SET status = 'revoked', updated_at = ? WHERE tenant_id = ? AND created_by = ? AND status = 'pending'",
      )
      .bind(t, this.tenant, userId)
      .run();
  }

  async createTeam(name: string): Promise<TeamRow> {
    const id = newId();
    const t = nowIso();
    await this.db
      .prepare(
        `INSERT INTO teams (id, tenant_id, name, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, this.tenant, name, this.ctx.userId, t, t)
      .run();
    return { id, name, created_at: t };
  }

  async listTeams(): Promise<TeamRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT id, name, created_at FROM teams WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY created_at ASC",
      )
      .bind(this.tenant)
      .all<TeamRow>();
    return results;
  }

  async getTeam(teamId: string): Promise<TeamRow | null> {
    return this.db
      .prepare(
        "SELECT id, name, created_at FROM teams WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL",
      )
      .bind(teamId, this.tenant)
      .first<TeamRow>();
  }

  async addTeamMember(teamId: string, membershipId: string): Promise<void> {
    // Both ids are tenant-checked by the caller via getTeam /
    // getMembership, and the composite FKs enforce it again.
    await this.db
      .prepare(
        "INSERT OR IGNORE INTO team_members (tenant_id, team_id, membership_id, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(this.tenant, teamId, membershipId, nowIso())
      .run();
  }

  // -------------------------------------------------------------------------
  // Invitations (tenant-scoped management; acceptance lives in store.ts)

  async createInvitation(roleId: string, tokenHash: string, expiresAt: string): Promise<string> {
    const id = newId();
    const t = nowIso();
    await this.db
      .prepare(
        `INSERT INTO invitations (id, tenant_id, token_hash, role_id, status, expires_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .bind(id, this.tenant, tokenHash, roleId, expiresAt, this.ctx.userId, t, t)
      .run();
    return id;
  }

  async revokeInvitation(invitationId: string): Promise<boolean> {
    const r = await this.db
      .prepare(
        "UPDATE invitations SET status = 'revoked', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'pending'",
      )
      .bind(nowIso(), invitationId, this.tenant)
      .run();
    return r.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Work items

  /** SQL fragment + params implementing the read scope. */
  private readScopeClause(scope: Scope): { sql: string; params: unknown[] } {
    switch (scope) {
      case "org":
        return { sql: "1 = 1", params: [] };
      case "team": {
        if (this.ctx.teamIds.length === 0) {
          return { sql: "assignee_user_id = ?", params: [this.ctx.userId] };
        }
        const marks = this.ctx.teamIds.map(() => "?").join(", ");
        return {
          sql: `(assignee_user_id = ? OR assignee_team_id IN (${marks}))`,
          params: [this.ctx.userId, ...this.ctx.teamIds],
        };
      }
      case "own":
      case "related":
        return {
          sql: "(reporter_user_id = ? OR assignee_user_id = ?)",
          params: [this.ctx.userId, this.ctx.userId],
        };
      default:
        return { sql: "assignee_user_id = ?", params: [this.ctx.userId] };
    }
  }

  async createWorkItem(input: {
    kind: string;
    title: string;
    description: string;
    priority: string;
    assigneeUserId?: string | null;
    assigneeTeamId?: string | null;
    dueAt?: string | null;
    ticket?: { impact?: string; urgency?: string; category?: string; source?: string } | null;
  }): Promise<WorkItemRow> {
    const id = newId();
    const t = nowIso();
    await this.db
      .prepare(
        `INSERT INTO work_items (id, tenant_id, kind, title, description, status, priority,
           reporter_user_id, assignee_user_id, assignee_team_id, due_at, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        this.tenant,
        input.kind,
        input.title,
        input.description,
        input.priority,
        this.ctx.userId,
        input.assigneeUserId ?? null,
        input.assigneeTeamId ?? null,
        input.dueAt ?? null,
        this.ctx.userId,
        this.ctx.userId,
        t,
        t,
      )
      .run();
    if (input.kind === "ticket") {
      await this.db
        .prepare(
          `INSERT INTO ticket_detail (work_item_id, tenant_id, impact, urgency, category, source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          this.tenant,
          input.ticket?.impact ?? null,
          input.ticket?.urgency ?? null,
          input.ticket?.category ?? null,
          input.ticket?.source ?? "internal",
        )
        .run();
    }
    const row = await this.getWorkItemRaw(id);
    if (!row) throw new Error("work item vanished after insert");
    return row;
  }

  /** Tenant-scoped fetch without visibility filtering. */
  async getWorkItemRaw(id: string): Promise<WorkItemRow | null> {
    return this.db
      .prepare(
        `SELECT ${WORK_ITEM_COLS} FROM work_items WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`,
      )
      .bind(id, this.tenant)
      .first<WorkItemRow>();
  }

  /** Fetch only if visible under the caller's read scope; otherwise
   * null, indistinguishable from a non-existent or foreign id. */
  async getWorkItemVisible(id: string, readScope: Scope): Promise<WorkItemRow | null> {
    const clause = this.readScopeClause(readScope);
    return this.db
      .prepare(
        `SELECT ${WORK_ITEM_COLS} FROM work_items
          WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL AND ${clause.sql}`,
      )
      .bind(id, this.tenant, ...clause.params)
      .first<WorkItemRow>();
  }

  async listWorkItems(
    readScope: Scope,
    filter: { status?: string; query?: string; assigneeUserId?: string; limit?: number; offset?: number },
  ): Promise<WorkItemRow[]> {
    const clause = this.readScopeClause(readScope);
    const where = ["tenant_id = ?", "deleted_at IS NULL", clause.sql];
    const params: unknown[] = [this.tenant, ...clause.params];
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.assigneeUserId) {
      where.push("assignee_user_id = ?");
      params.push(filter.assigneeUserId);
    }
    if (filter.query) {
      // Search is tenant-prefiltered by the same WHERE; LIKE input is
      // always a bound parameter, never string-concatenated SQL.
      where.push("title LIKE ? ESCAPE '\\'");
      params.push(`%${filter.query.replace(/[%_\\]/g, "\\$&")}%`);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);
    params.push(limit, offset);
    const { results } = await this.db
      .prepare(
        `SELECT ${WORK_ITEM_COLS} FROM work_items WHERE ${where.join(" AND ")}
          ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...params)
      .all<WorkItemRow>();
    return results;
  }

  /** Update with optimistic locking. Throws 409 on version mismatch. */
  async updateWorkItem(
    id: string,
    patch: Partial<{
      title: string;
      description: string;
      priority: string;
      dueAt: string | null;
      assigneeUserId: string | null;
      assigneeTeamId: string | null;
      status: string;
    }>,
    expectedVersion?: number,
  ): Promise<WorkItemRow> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const map: [string, unknown][] = [
      ["title", patch.title],
      ["description", patch.description],
      ["priority", patch.priority],
      ["due_at", patch.dueAt],
      ["assignee_user_id", patch.assigneeUserId],
      ["assignee_team_id", patch.assigneeTeamId],
      ["status", patch.status],
    ];
    for (const [col, v] of map) {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    }
    if (sets.length === 0) {
      const row = await this.getWorkItemRaw(id);
      if (!row) throw err.notFound("workitem");
      return row;
    }
    sets.push("updated_by = ?", "updated_at = ?", "version = version + 1");
    params.push(this.ctx.userId, nowIso());
    let sql = `UPDATE work_items SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`;
    params.push(id, this.tenant);
    if (expectedVersion !== undefined) {
      sql += " AND version = ?";
      params.push(expectedVersion);
    }
    const r = await this.db.prepare(sql).bind(...params).run();
    if (r.changes === 0) {
      const exists = await this.getWorkItemRaw(id);
      if (!exists) throw err.notFound("workitem");
      throw err.conflict("version_conflict", "The record was modified by someone else. Reload and retry.");
    }
    const row = await this.getWorkItemRaw(id);
    if (!row) throw err.notFound("workitem");
    return row;
  }

  async softDeleteWorkItem(id: string): Promise<void> {
    const r = await this.db
      .prepare(
        "UPDATE work_items SET deleted_at = ?, updated_by = ?, updated_at = ?, version = version + 1 WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL",
      )
      .bind(nowIso(), this.ctx.userId, nowIso(), id, this.tenant)
      .run();
    if (r.changes === 0) throw err.notFound("workitem");
  }

  // -------------------------------------------------------------------------
  // Comments

  async createComment(targetId: string, body: string): Promise<CommentRow> {
    const id = newId();
    const t = nowIso();
    await this.db
      .prepare(
        `INSERT INTO comments (id, tenant_id, target_type, target_id, author_user_id, body, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, 'workitem', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, this.tenant, targetId, this.ctx.userId, body, this.ctx.userId, this.ctx.userId, t, t)
      .run();
    return { id, target_id: targetId, author_user_id: this.ctx.userId, body, created_at: t, updated_at: t, version: 1 };
  }

  async listComments(targetId: string, limit = 100): Promise<CommentRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, target_id, author_user_id, body, created_at, updated_at, version
           FROM comments
          WHERE tenant_id = ? AND target_type = 'workitem' AND target_id = ? AND deleted_at IS NULL
          ORDER BY created_at ASC LIMIT ?`,
      )
      .bind(this.tenant, targetId, limit)
      .all<CommentRow>();
    return results;
  }

  // -------------------------------------------------------------------------
  // Approvals

  async getPendingApprovalFor(targetId: string): Promise<ApprovalRow | null> {
    return this.db
      .prepare(
        `SELECT id, target_id, requester_user_id, approver_user_id, status, decided_by, decided_at, decision_note, created_at, updated_at, version
           FROM approvals WHERE tenant_id = ? AND target_id = ? AND status = 'pending'`,
      )
      .bind(this.tenant, targetId)
      .first<ApprovalRow>();
  }

  async createApproval(targetId: string, approverUserId: string | null): Promise<ApprovalRow> {
    const id = newId();
    const t = nowIso();
    await this.db
      .prepare(
        `INSERT INTO approvals (id, tenant_id, target_type, target_id, requester_user_id, approver_user_id, status, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, 'workitem', ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .bind(id, this.tenant, targetId, this.ctx.userId, approverUserId, this.ctx.userId, this.ctx.userId, t, t)
      .run();
    return {
      id,
      target_id: targetId,
      requester_user_id: this.ctx.userId,
      approver_user_id: approverUserId,
      status: "pending",
      decided_by: null,
      decided_at: null,
      decision_note: null,
      created_at: t,
      updated_at: t,
      version: 1,
    };
  }

  async getApproval(id: string): Promise<ApprovalRow | null> {
    return this.db
      .prepare(
        `SELECT id, target_id, requester_user_id, approver_user_id, status, decided_by, decided_at, decision_note, created_at, updated_at, version
           FROM approvals WHERE id = ? AND tenant_id = ?`,
      )
      .bind(id, this.tenant)
      .first<ApprovalRow>();
  }

  async listApprovals(scope: Scope, limit = 100): Promise<ApprovalRow[]> {
    let extra = "";
    const params: unknown[] = [this.tenant];
    if (scope === "own") {
      extra = " AND requester_user_id = ?";
      params.push(this.ctx.userId);
    } else if (scope === "related" || scope === "designated") {
      extra = " AND (requester_user_id = ? OR approver_user_id = ?)";
      params.push(this.ctx.userId, this.ctx.userId);
    }
    params.push(limit);
    const { results } = await this.db
      .prepare(
        `SELECT id, target_id, requester_user_id, approver_user_id, status, decided_by, decided_at, decision_note, created_at, updated_at, version
           FROM approvals WHERE tenant_id = ?${extra}
          ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(...params)
      .all<ApprovalRow>();
    return results;
  }

  async decideApproval(id: string, decision: "approved" | "rejected", note: string | null): Promise<ApprovalRow> {
    const t = nowIso();
    const r = await this.db
      .prepare(
        `UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_by = ?, updated_at = ?, version = version + 1
          WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
      )
      .bind(decision, this.ctx.userId, t, note, this.ctx.userId, t, id, this.tenant)
      .run();
    if (r.changes === 0) {
      const exists = await this.getApproval(id);
      if (!exists) throw err.notFound("approval");
      throw err.conflict("approval_already_decided", "This approval has already been decided.");
    }
    const row = await this.getApproval(id);
    if (!row) throw err.notFound("approval");
    return row;
  }

  // -------------------------------------------------------------------------
  // Audit reading, usage, export

  async listAuditEvents(limit = 100, offset = 0): Promise<AuditRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, actor_user_id, action, resource_type, resource_id, occurred_at, detail
           FROM audit_events WHERE tenant_id = ?
          ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .bind(this.tenant, Math.min(limit, 500), offset)
      .all<AuditRow>();
    return results;
  }

  async usageCounts(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    const tables: [string, string][] = [
      ["members", "SELECT COUNT(*) AS n FROM memberships WHERE tenant_id = ? AND deleted_at IS NULL"],
      ["teams", "SELECT COUNT(*) AS n FROM teams WHERE tenant_id = ? AND deleted_at IS NULL"],
      ["work_items", "SELECT COUNT(*) AS n FROM work_items WHERE tenant_id = ? AND deleted_at IS NULL"],
      ["comments", "SELECT COUNT(*) AS n FROM comments WHERE tenant_id = ? AND deleted_at IS NULL"],
      ["approvals", "SELECT COUNT(*) AS n FROM approvals WHERE tenant_id = ?"],
      ["audit_events", "SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = ?"],
      ["notifications", "SELECT COUNT(*) AS n FROM notifications WHERE tenant_id = ?"],
    ];
    for (const [name, sql] of tables) {
      const row = await this.db.prepare(sql).bind(this.tenant).first<{ n: number }>();
      counts[name] = row?.n ?? 0;
    }
    return counts;
  }

  // -------------------------------------------------------------------------
  // Usage counters, storage snapshot, fair-use status (Track B4)

  async getUsageCounter(day = utcDay()): Promise<{
    rowsWritten: number;
    logicalRowsWritten: number;
    operations: number;
    storageBytes: number | null;
    storageMeasuredAt: string | null;
  }> {
    const row = await this.raw
      .prepare(
        `SELECT rows_written, logical_rows_written, operations, storage_bytes, storage_measured_at
           FROM usage_counters WHERE tenant_id = ? AND day = ?`,
      )
      .bind(this.tenant, day)
      .first<{
        rows_written: number;
        logical_rows_written: number;
        operations: number;
        storage_bytes: number | null;
        storage_measured_at: string | null;
      }>();
    return {
      rowsWritten: row?.rows_written ?? 0,
      logicalRowsWritten: row?.logical_rows_written ?? 0,
      operations: row?.operations ?? 0,
      storageBytes: row?.storage_bytes ?? null,
      storageMeasuredAt: row?.storage_measured_at ?? null,
    };
  }

  /** Sum of today's metered rows written across ALL tenants of this
   * database — the Business-side total used by the account budget
   * guard (the shared account also serves Yunedia Tools, whose
   * consumption is measured separately; see COST_MODEL.md §8/§9). */
  async getAccountRowsWritten(day = utcDay()): Promise<number> {
    const row = await this.raw
      .prepare("SELECT COALESCE(SUM(rows_written), 0) AS n FROM usage_counters WHERE day = ?")
      .bind(day)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * Estimate this tenant's stored bytes and record the snapshot in
   * today's counter row. Method: sum over the tenant's rows of
   * (UTF-8 text length + 8 per numeric value + fixed per-row
   * overhead), scaled by STORAGE_OVERHEAD_FACTOR (calibrated against
   * dbstat marginal growth in tests/cost-measurement.test.ts). This
   * is an estimate for fair-use warning levels, not a billing-grade
   * measurement; it runs on demand (usage reads), not per write.
   */
  async snapshotStorageBytes(): Promise<number> {
    const tables = [
      "organizations", "roles", "role_permissions", "memberships", "teams", "team_members",
      "invitations", "work_items", "ticket_detail", "comments", "approvals", "audit_events",
      "notifications",
    ];
    const enc = new TextEncoder();
    let payload = 0;
    for (const t of tables) {
      const { results } = await this.raw
        .prepare(`SELECT * FROM "${t}" WHERE tenant_id = ?`)
        .bind(this.tenant)
        .all<Record<string, unknown>>();
      for (const row of results) {
        payload += STORAGE_ROW_OVERHEAD_BYTES;
        for (const v of Object.values(row)) {
          if (typeof v === "string") payload += enc.encode(v).length;
          else if (typeof v === "number") payload += 8;
        }
      }
    }
    const estimate = Math.round(payload * STORAGE_OVERHEAD_FACTOR);
    const t = nowIso();
    await this.raw
      .prepare(
        `INSERT INTO usage_counters (tenant_id, day, rows_written, logical_rows_written, operations, storage_bytes, storage_measured_at, updated_at)
         VALUES (?, ?, 0, 0, 0, ?, ?, ?)
         ON CONFLICT (tenant_id, day) DO UPDATE SET
           storage_bytes = excluded.storage_bytes,
           storage_measured_at = excluded.storage_measured_at,
           updated_at = excluded.updated_at`,
      )
      .bind(this.tenant, utcDay(), estimate, t, t)
      .run();
    return estimate;
  }

  /** Fair-use evaluation for this tenant (provisional thresholds —
   * see FAIR_USE_LIMITS). Storage uses the latest snapshot; when no
   * snapshot exists yet it counts as 0, so a tenant is never
   * restricted by an unmeasured value. */
  async fairUseStatus(): Promise<FairUseStatus> {
    const counter = await this.getUsageCounter();
    const account = await this.getAccountRowsWritten();
    return evaluateFairUse({
      tenantRowsWrittenToday: counter.rowsWritten,
      tenantStorageBytes: counter.storageBytes ?? 0,
      accountRowsWrittenToday: account,
    });
  }

  /** Combined usage report for the usage endpoint. All limit-related
   * values are provisional planning values (provisional: true). */
  async usageReport(): Promise<Record<string, unknown>> {
    const counter = await this.getUsageCounter();
    const account = await this.getAccountRowsWritten();
    const status = evaluateFairUse({
      tenantRowsWrittenToday: counter.rowsWritten,
      tenantStorageBytes: counter.storageBytes ?? 0,
      accountRowsWrittenToday: account,
    });
    return {
      rows_written_today: counter.rowsWritten,
      logical_rows_written_today: counter.logicalRowsWritten,
      operations_today: counter.operations,
      storage_bytes: counter.storageBytes,
      storage_measured_at: counter.storageMeasuredAt,
      account_rows_written_today: account,
      fair_use: { level: status.level, blocked: status.blocked, reasons: status.reasons },
      limits_provisional: true,
    };
  }

  /** Full organization export (JSON). Tenant-scoped by construction;
   * secrets (session hashes, credential public keys beyond ids,
   * invitation token hashes) are never included. */
  async exportData(): Promise<Record<string, unknown>> {
    const org = await this.getOrganization();
    const members = await this.listMembers();
    const teams = await this.listTeams();
    const { results: items } = await this.db
      .prepare(`SELECT ${WORK_ITEM_COLS} FROM work_items WHERE tenant_id = ? ORDER BY created_at ASC`)
      .bind(this.tenant)
      .all<WorkItemRow>();
    const { results: comments } = await this.db
      .prepare(
        "SELECT id, target_id, author_user_id, body, created_at FROM comments WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY created_at ASC",
      )
      .bind(this.tenant)
      .all<Record<string, unknown>>();
    const { results: approvals } = await this.db
      .prepare(
        "SELECT id, target_id, requester_user_id, approver_user_id, status, decided_by, decided_at, created_at FROM approvals WHERE tenant_id = ? ORDER BY created_at ASC",
      )
      .bind(this.tenant)
      .all<Record<string, unknown>>();
    const audit = await this.listAuditEvents(100000, 0);
    return {
      schema_version: "1",
      exported_at: nowIso(),
      organization: org,
      members,
      teams,
      work_items: items,
      comments,
      approvals,
      audit_events: audit,
    };
  }
}
