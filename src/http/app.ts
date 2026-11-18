import { Hono } from "hono";
import type { Context, Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { SqlDatabase } from "../db/types";
import { buildTenantContext, requirePermission, type TenantContext } from "../dal/context";
import { TenantDal } from "../dal/dal";
import * as store from "../dal/store";
import { ApiError, err } from "../domain/errors";
import { ROLE_RANK, isRoleName, type RoleName } from "../domain/rbac";
import { FAIR_USE_LIMITS, utcDay } from "../domain/usage";
import { DIRECT_TRANSITIONS, REPORTER_TRANSITIONS, isTicketStatus } from "../domain/workflow";
import * as authService from "../services/auth";
import { newId, nowIso, randomToken, sha256Hex } from "../util";

export interface AppConfig {
  rpID: string;
  rpName: string;
  origin: string;
  /** Set the Secure attribute on the session cookie (https origins). */
  sessionCookieSecure: boolean;
}

export const DEFAULT_CONFIG: AppConfig = {
  rpID: "localhost",
  rpName: "Yunedia Business (local)",
  origin: "http://localhost:8787",
  sessionCookieSecure: false,
};

interface Vars {
  requestId: string;
  userId: string;
  sessionToken: string;
  ctx: TenantContext;
  dal: TenantDal;
}

type Ctx = Context<{ Variables: Vars }>;

const SESSION_COOKIE = "yb_session";

// ---------------------------------------------------------------------------
// small helpers

async function body(c: Ctx): Promise<Record<string, unknown>> {
  try {
    const b = (await c.req.json()) as unknown;
    if (typeof b !== "object" || b === null) throw new Error("not an object");
    return b as Record<string, unknown>;
  } catch {
    throw err.validation("Request body must be a JSON object.");
  }
}

function reqString(b: Record<string, unknown>, field: string, max = 500): string {
  const v = b[field];
  if (typeof v !== "string" || v.trim().length === 0) {
    throw err.validation(`Field '${field}' is required.`);
  }
  if (v.length > max) throw err.validation(`Field '${field}' is too long (max ${max}).`);
  return v.trim();
}

function optString(b: Record<string, unknown>, field: string, max = 5000): string | undefined {
  const v = b[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw err.validation(`Field '${field}' must be a string.`);
  if (v.length > max) throw err.validation(`Field '${field}' is too long (max ${max}).`);
  return v;
}

function optBool(b: Record<string, unknown>, field: string): boolean {
  return b[field] === true;
}

function isEmail(v: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

// ---------------------------------------------------------------------------

export function createApp(db: SqlDatabase, config: AppConfig = DEFAULT_CONFIG) {
  const app = new Hono<{ Variables: Vars }>();
  const authCfg: authService.AuthConfig = { rpID: config.rpID, rpName: config.rpName, origin: config.origin };

  // -- request id ------------------------------------------------------------
  app.use("*", async (c, next) => {
    c.set("requestId", c.req.header("x-request-id") ?? newId());
    await next();
    c.header("x-request-id", c.get("requestId"));
  });

  // -- CSRF (SECURITY.md §4.2) ------------------------------------------------
  // Mutating cookie-authenticated requests must carry a custom
  // header, which forces a CORS preflight in browsers. Bearer-token
  // requests are not cookie-ambient and are exempt.
  app.use("/api/v1/*", async (c, next) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(c.req.method)) {
      // The check applies only when the request is actually
      // cookie-ambient (a session cookie is attached). Pre-auth
      // endpoints (registration / login ceremonies) carry no session
      // yet, and Bearer requests are not ambient.
      const cookieHeader = c.req.header("cookie") ?? "";
      const hasSessionCookie = cookieHeader.includes(`${SESSION_COOKIE}=`);
      if (
        hasSessionCookie &&
        !c.req.header("authorization") &&
        c.req.header("x-yb-request") !== "1"
      ) {
        throw new ApiError(403, "csrf_check_failed", "Missing required request header.");
      }
    }
    await next();
  });

  // -- rate limiting (best effort, per isolate) -------------------------------
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const rateLimit = (group: string, limit: number) => async (c: Ctx, next: Next) => {
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "local";
    const key = `${group}:${ip}`;
    const now = Date.now();
    const b = buckets.get(key);
    if (!b || b.resetAt < now) {
      buckets.set(key, { count: 1, resetAt: now + 5 * 60_000 });
    } else if (b.count >= limit) {
      throw err.rateLimited();
    } else {
      b.count++;
    }
    await next();
  };
  app.use("/api/v1/auth/*", rateLimit("auth", 120));
  app.use("/api/v1/invitations/*", rateLimit("invitation", 120));

  // -- authentication ----------------------------------------------------------
  const requireAuth = async (c: Ctx, next: Next) => {
    const authz = c.req.header("authorization");
    let token: string | undefined;
    if (authz?.startsWith("Bearer ")) token = authz.slice("Bearer ".length);
    else token = getCookie(c, SESSION_COOKIE);
    const userId = token ? await store.getSessionUserId(db, token) : null;
    if (!userId || !token) throw err.unauthenticated();
    c.set("userId", userId);
    c.set("sessionToken", token);
    await next();
  };

  const startSession = (c: Ctx, token: string) => {
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: config.sessionCookieSecure,
      sameSite: "Lax",
      path: "/",
      maxAge: 7 * 24 * 3600,
    });
  };

  // -- tenant context ------------------------------------------------------------
  const requireTenant = async (c: Ctx, next: Next) => {
    const orgId = c.req.param("orgId");
    if (!orgId) throw err.notFound("organization");
    const ctx = await buildTenantContext(db, c.get("userId"), orgId, c.get("requestId"));
    c.set("ctx", ctx);
    c.set("dal", new TenantDal(db, ctx));
    await next();
  };

  // -- fair-use guard (Track B4, HOSTED_FREE_POLICY.md §4) ---------------------
  // When a tenant (or the account-wide Business budget) reaches the
  // provisional restriction level, "create"-class operations fail
  // with an explicit 429 fair_use_limit_exceeded. Reads, updates of
  // in-flight work and exports are NEVER blocked by this guard.
  const assertCreateAllowed = async (c: Ctx) => {
    const status = await c.get("dal").fairUseStatus();
    if (status.blocked.includes("create")) {
      throw err.fairUseLimit(
        `Fair-use limit reached for this organization (${status.reasons.join("; ")}). ` +
          "Existing data remains readable and exportable.",
      );
    }
  };

  // -- idempotency (API_SPEC.md §4) ----------------------------------------------
  const idempotent = async (c: Ctx, next: Next) => {
    if (c.req.method !== "POST") return next();
    const key = c.req.header("idempotency-key");
    if (!key) return next();
    const scopeKey = c.req.param("orgId") ?? `user:${c.get("userId")}`;
    const endpoint = `${c.req.method} ${c.req.path}`;
    const raw = await c.req.text();
    const requestHash = await sha256Hex(raw);
    const existing = await db
      .prepare(
        "SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE scope_key = ? AND endpoint = ? AND idem_key = ?",
      )
      .bind(scopeKey, endpoint, key)
      .first<{ request_hash: string; response_status: number; response_body: string }>();
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw err.conflict(
          "idempotency_key_reused",
          "This Idempotency-Key was already used with a different payload.",
        );
      }
      return c.body(existing.response_body, existing.response_status as never, {
        "content-type": "application/json; charset=utf-8",
        "idempotency-replayed": "true",
      });
    }
    await next();
    const res = c.res;
    if (res.status < 500) {
      const text = await res.clone().text();
      await db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (scope_key, endpoint, idem_key, request_hash, response_status, response_body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(scopeKey, endpoint, key, requestHash, res.status, text, nowIso())
        .run();
    }
    return;
  };

  // ===========================================================================
  // Health
  app.get("/healthz", (c) => c.json({ ok: true }));

  // ===========================================================================
  // Auth (AUTHENTICATION.md)
  app.post("/api/v1/auth/register/options", async (c) => {
    const b = await body(c);
    const email = reqString(b, "email", 254).toLowerCase();
    const displayName = reqString(b, "displayName", 100);
    if (!isEmail(email)) throw err.validation("Field 'email' must be an email address.");
    const { options } = await authService.registrationOptions(db, authCfg, email, displayName);
    return c.json({ options });
  });

  app.post("/api/v1/auth/register/verify", async (c) => {
    const b = await body(c);
    const email = reqString(b, "email", 254).toLowerCase();
    const response = b["response"];
    if (typeof response !== "object" || response === null) throw err.validation("Field 'response' is required.");
    const { user, token } = await authService.verifyRegistration(
      db, authCfg, email, response as never,
    );
    startSession(c, token);
    return c.json({ user: { id: user.id, email: user.email, displayName: user.display_name }, token });
  });

  app.post("/api/v1/auth/authenticate/options", async (c) => {
    const b = await body(c);
    const email = optString(b, "email", 254)?.toLowerCase();
    const options = await authService.authenticationOptions(db, authCfg, email);
    return c.json({ options });
  });

  app.post("/api/v1/auth/authenticate/verify", async (c) => {
    const b = await body(c);
    const email = reqString(b, "email", 254).toLowerCase();
    const response = b["response"];
    if (typeof response !== "object" || response === null) throw err.validation("Field 'response' is required.");
    const { user, token } = await authService.verifyAuthentication(
      db, authCfg, email, response as never,
    );
    startSession(c, token);
    return c.json({ user: { id: user.id, email: user.email, displayName: user.display_name }, token });
  });

  app.post("/api/v1/auth/logout", requireAuth, async (c) => {
    await store.revokeSession(db, c.get("sessionToken"));
    return c.json({ ok: true });
  });

  app.get("/api/v1/me", requireAuth, async (c) => {
    const user = await store.getUserById(db, c.get("userId"));
    if (!user) throw err.unauthenticated();
    const memberships = await store.listUserMemberships(db, user.id);
    return c.json({
      user: { id: user.id, email: user.email, displayName: user.display_name },
      memberships,
    });
  });

  // ===========================================================================
  // Organizations
  app.post("/api/v1/orgs", requireAuth, idempotent, async (c) => {
    // Account budget guard: Business as a whole must not exhaust the
    // shared account's write budget (COST_MODEL.md §8.5.1). New
    // organizations are the first thing restricted; existing
    // organizations keep read/export access (HOSTED_FREE_POLICY §4).
    const accountToday = await store.getAccountUsageRowsWritten(db, utcDay());
    if (accountToday >= FAIR_USE_LIMITS.accountDailyRowsWrittenLimit) {
      throw err.fairUseLimit(
        "New organizations are temporarily not accepted: the account-wide Business write budget for today is exhausted. Existing organizations remain readable and exportable.",
      );
    }
    const b = await body(c);
    const name = reqString(b, "name", 100);
    const created = await store.createOrganizationWithOwner(db, c.get("userId"), name);
    const ctx = await buildTenantContext(db, c.get("userId"), created.organizationId, c.get("requestId"));
    const dal = new TenantDal(db, ctx);
    await dal.audit("organization.create", "organization", created.organizationId, { name });
    return c.json(
      {
        organization: { id: created.organizationId, name },
        membershipId: created.ownerMembershipId,
      },
      201,
    );
  });

  const org = "/api/v1/orgs/:orgId";
  app.use(`${org}`, requireAuth, requireTenant);
  app.use(`${org}/*`, requireAuth, requireTenant);

  app.get(org, async (c) => {
    const dal = c.get("dal");
    requirePermission(c.get("ctx"), "member:read");
    return c.json({ organization: await dal.getOrganization() });
  });

  app.patch(org, async (c) => {
    const dal = c.get("dal");
    requirePermission(c.get("ctx"), "org:settings");
    const b = await body(c);
    const name = reqString(b, "name", 100);
    await dal.renameOrganization(name);
    await dal.audit("organization.rename", "organization", c.get("ctx").organizationId, { name });
    return c.json({ organization: await dal.getOrganization() });
  });

  app.delete(org, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "org:delete"); // Owner only per RBAC_MATRIX.md
    const b = await body(c);
    if (!optBool(b, "confirm")) throw err.confirmationRequired("close the organization");
    await dal.audit("organization.close", "organization", ctx.organizationId, {});
    await dal.closeOrganization();
    return c.json({ ok: true });
  });

  // ===========================================================================
  // Members
  app.get(`${org}/members`, async (c) => {
    requirePermission(c.get("ctx"), "member:read");
    return c.json({ members: await c.get("dal").listMembers() });
  });

  app.patch(`${org}/members/:membershipId`, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "member:role");
    const target = await dal.getMembership(c.req.param("membershipId"));
    if (!target) throw err.notFound("membership");
    if (target.user_id === ctx.userId) {
      throw new ApiError(403, "cannot_change_own_role", "You cannot change your own role.");
    }
    if (target.role_name === "owner" && ctx.roleName !== "owner") throw err.forbidden();
    const b = await body(c);
    const roleName = reqString(b, "role", 32);
    if (!isRoleName(roleName)) throw err.validation("Unknown role.");
    if (ROLE_RANK[roleName as RoleName] > ROLE_RANK[ctx.roleName]) throw err.forbidden();
    if (roleName === "owner" && ctx.roleName !== "owner") throw err.forbidden();
    const role = await dal.getRoleByName(roleName);
    if (!role) throw err.validation("Unknown role.");
    await dal.setMembershipRole(target.membership_id, role.id);
    await dal.audit("membership.role_change", "membership", target.membership_id, {
      from: target.role_name,
      to: roleName,
    });
    await dal.notify(target.user_id, "role_changed", "Your role was changed", `Your role is now ${roleName}.`, "membership", target.membership_id);
    return c.json({ member: await dal.getMembership(target.membership_id) });
  });

  app.delete(`${org}/members/:membershipId`, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "member:revoke");
    const target = await dal.getMembership(c.req.param("membershipId"));
    if (!target) throw err.notFound("membership");
    if (target.user_id === ctx.userId) {
      throw err.validation("You cannot revoke your own membership with this endpoint.");
    }
    if (target.role_name === "owner" && ctx.roleName !== "owner") throw err.forbidden();
    if (target.status === "revoked") throw err.conflict("already_revoked", "This membership is already revoked.");
    if (target.role_name === "owner") {
      const owners = (await dal.listMembers()).filter(
        (m) => m.role_name === "owner" && m.status === "active",
      );
      if (owners.length <= 1) {
        throw err.conflict("last_owner", "The last active Owner cannot be revoked.");
      }
    }
    await dal.revokeMembership(target.membership_id);
    await dal.applyRevocationSideEffects(target.user_id);
    await dal.audit("membership.revoke", "membership", target.membership_id, {
      user_id: target.user_id,
      role: target.role_name,
    });
    return c.json({ ok: true });
  });

  // ===========================================================================
  // Teams
  app.get(`${org}/teams`, async (c) => {
    requirePermission(c.get("ctx"), "member:read");
    return c.json({ teams: await c.get("dal").listTeams() });
  });

  app.post(`${org}/teams`, async (c) => {
    const dal = c.get("dal");
    requirePermission(c.get("ctx"), "team:manage");
    await assertCreateAllowed(c);
    const b = await body(c);
    const name = reqString(b, "name", 100);
    try {
      const team = await dal.createTeam(name);
      await dal.audit("team.create", "team", team.id, { name });
      return c.json({ team }, 201);
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message)) {
        throw err.conflict("team_name_in_use", "A team with this name already exists.");
      }
      throw e;
    }
  });

  app.post(`${org}/teams/:teamId/members`, async (c) => {
    const dal = c.get("dal");
    requirePermission(c.get("ctx"), "team:manage");
    await assertCreateAllowed(c);
    const team = await dal.getTeam(c.req.param("teamId"));
    if (!team) throw err.notFound("team");
    const b = await body(c);
    const membershipId = reqString(b, "membershipId", 64);
    const member = await dal.getMembership(membershipId);
    if (!member) throw err.notFound("membership");
    await dal.addTeamMember(team.id, member.membership_id);
    await dal.audit("team.member_add", "team", team.id, { membership_id: member.membership_id });
    return c.json({ ok: true });
  });

  // ===========================================================================
  // Invitations
  app.post(`${org}/invitations`, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "member:invite");
    await assertCreateAllowed(c);
    const b = await body(c);
    const roleName = reqString(b, "role", 32);
    if (!isRoleName(roleName)) throw err.validation("Unknown role.");
    if (ROLE_RANK[roleName as RoleName] > ROLE_RANK[ctx.roleName]) throw err.forbidden();
    const role = await dal.getRoleByName(roleName);
    if (!role) throw err.validation("Unknown role.");
    const hoursRaw = b["expiresInHours"];
    const hours = typeof hoursRaw === "number" && hoursRaw > 0 && hoursRaw <= 24 * 30 ? hoursRaw : 72;
    const token = randomToken(32);
    const tokenHash = await sha256Hex(token);
    const expiresAt = new Date(Date.now() + hours * 3600_000).toISOString();
    const id = await dal.createInvitation(role.id, tokenHash, expiresAt);
    await dal.audit("invitation.create", "invitation", id, { role: roleName });
    // The plaintext token is returned exactly once (AUTHENTICATION.md §3.1).
    return c.json({ invitation: { id, role: roleName, expiresAt }, token }, 201);
  });

  app.delete(`${org}/invitations/:invitationId`, async (c) => {
    const dal = c.get("dal");
    requirePermission(c.get("ctx"), "member:invite");
    const ok = await dal.revokeInvitation(c.req.param("invitationId"));
    if (!ok) throw err.notFound("invitation");
    await dal.audit("invitation.revoke", "invitation", c.req.param("invitationId"), {});
    return c.json({ ok: true });
  });

  app.post("/api/v1/invitations/:token/accept", requireAuth, async (c) => {
    const tokenHash = await sha256Hex(c.req.param("token"));
    const invitation = await store.getInvitationByTokenHash(db, tokenHash);
    if (!invitation) throw err.notFound("invitation");
    if (invitation.status === "accepted") {
      throw err.conflict("invitation_already_used", "This invitation has already been used.");
    }
    if (invitation.status !== "pending") {
      throw err.conflict("invitation_not_usable", "This invitation is no longer valid.");
    }
    if (invitation.expires_at <= nowIso()) {
      throw new ApiError(410, "invitation_expired", "This invitation has expired.");
    }
    const orgRow = await store.getOrganizationById(db, invitation.tenant_id);
    if (!orgRow || orgRow.status !== "active") throw err.notFound("invitation");
    // Already a member of this organization?
    const existing = await db
      .prepare("SELECT id FROM memberships WHERE tenant_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(invitation.tenant_id, c.get("userId"))
      .first<{ id: string }>();
    if (existing) throw err.conflict("already_member", "You are already a member of this organization.");
    const membershipId = await store.acceptInvitation(db, invitation, c.get("userId"));
    const ctx = await buildTenantContext(db, c.get("userId"), invitation.tenant_id, c.get("requestId"));
    const dal = new TenantDal(db, ctx);
    await dal.audit("invitation.accept", "invitation", invitation.id, { membership_id: membershipId });
    await dal.notify(
      invitation.created_by,
      "invitation_accepted",
      "Invitation accepted",
      "Your invitation was accepted.",
      "invitation",
      invitation.id,
    );
    return c.json(
      { membershipId, organization: { id: orgRow.id, name: orgRow.name } },
      201,
    );
  });

  // ===========================================================================
  // Work items (Service Desk tickets)
  const items = `${org}/workitems`;

  function workItemJson(row: unknown) {
    return row;
  }

  async function visibleItem(c: Ctx, id: string) {
    const ctx = c.get("ctx");
    const readScope = requirePermission(ctx, "workitem:read");
    const item = await c.get("dal").getWorkItemVisible(id, readScope);
    if (!item) throw err.notFound("workitem");
    return item;
  }

  app.get(items, async (c) => {
    const ctx = c.get("ctx");
    const scope = requirePermission(ctx, "workitem:read");
    const q = c.req.query();
    const filter: { status?: string; query?: string; assigneeUserId?: string; limit?: number; offset?: number } = {};
    if (q["status"]) filter.status = q["status"];
    if (q["q"]) filter.query = q["q"];
    if (q["assignee"]) filter.assigneeUserId = q["assignee"];
    if (q["limit"]) filter.limit = Number(q["limit"]) || 50;
    if (q["offset"]) filter.offset = Number(q["offset"]) || 0;
    const rows = await c.get("dal").listWorkItems(scope, filter);
    return c.json({ workItems: rows.map(workItemJson) });
  });

  app.post(items, idempotent, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "workitem:create");
    await assertCreateAllowed(c);
    const b = await body(c);
    const title = reqString(b, "title", 200);
    const description = optString(b, "description", 10000) ?? "";
    const priorityRaw = optString(b, "priority", 16) ?? "normal";
    if (!["low", "normal", "high", "urgent"].includes(priorityRaw)) {
      throw err.validation("Field 'priority' is invalid.");
    }
    const kindRaw = optString(b, "kind", 16) ?? "ticket";
    if (!["ticket", "task", "case"].includes(kindRaw)) throw err.validation("Field 'kind' is invalid.");
    let assigneeUserId: string | null = null;
    let assigneeTeamId: string | null = null;
    if (b["assigneeUserId"] !== undefined && b["assigneeUserId"] !== null) {
      // Assigning at creation time requires the assign permission too.
      requirePermission(ctx, "workitem:assign");
      const uid = reqString(b, "assigneeUserId", 64);
      const m = await dal.getActiveMembershipOf(uid);
      if (!m) throw err.validation("The assignee is not an active member of this organization.");
      assigneeUserId = uid;
    }
    if (b["assigneeTeamId"] !== undefined && b["assigneeTeamId"] !== null) {
      requirePermission(ctx, "workitem:assign");
      const tid = reqString(b, "assigneeTeamId", 64);
      const team = await dal.getTeam(tid);
      if (!team) throw err.validation("The assignee team does not exist in this organization.");
      assigneeTeamId = tid;
    }
    let ticket: { impact?: string; urgency?: string; category?: string; source?: string } | null = null;
    if (kindRaw === "ticket" && typeof b["ticket"] === "object" && b["ticket"] !== null) {
      const t = b["ticket"] as Record<string, unknown>;
      ticket = {
        impact: optString(t, "impact", 32),
        urgency: optString(t, "urgency", 32),
        category: optString(t, "category", 64),
        source: optString(t, "source", 32),
      };
    }
    const item = await dal.createWorkItem({
      kind: kindRaw,
      title,
      description,
      priority: priorityRaw,
      assigneeUserId,
      assigneeTeamId,
      dueAt: optString(b, "dueAt", 40) ?? null,
      ticket,
    });
    await dal.audit("workitem.create", "workitem", item.id, { title, kind: kindRaw });
    if (assigneeUserId && assigneeUserId !== ctx.userId) {
      await dal.notify(assigneeUserId, "workitem_assigned", "A ticket was assigned to you", title, "workitem", item.id);
    }
    return c.json({ workItem: item }, 201);
  });

  app.get(`${items}/:itemId`, async (c) => {
    const item = await visibleItem(c, c.req.param("itemId"));
    return c.json({ workItem: item });
  });

  function checkUpdateScope(c: Ctx, item: { reporter_user_id: string; assignee_user_id: string | null }, scope: string) {
    const userId = c.get("ctx").userId;
    if (scope === "org") return;
    if (scope === "assigned" && item.assignee_user_id === userId) return;
    if (scope === "own" && item.reporter_user_id === userId) return;
    throw err.forbidden();
  }

  app.patch(`${items}/:itemId`, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    const scope = requirePermission(ctx, "workitem:update");
    const item = await dal.getWorkItemRaw(c.req.param("itemId"));
    if (!item) throw err.notFound("workitem");
    checkUpdateScope(c, item, scope);
    const b = await body(c);
    const version = b["version"];
    if (typeof version !== "number") {
      throw err.validation("Field 'version' (number) is required for updates (optimistic locking).");
    }
    const patch: Parameters<TenantDal["updateWorkItem"]>[1] = {};
    if (b["title"] !== undefined) patch.title = reqString(b, "title", 200);
    if (b["description"] !== undefined) patch.description = optString(b, "description", 10000) ?? "";
    if (b["priority"] !== undefined) {
      const p = reqString(b, "priority", 16);
      if (!["low", "normal", "high", "urgent"].includes(p)) throw err.validation("Field 'priority' is invalid.");
      patch.priority = p;
    }
    if (b["dueAt"] !== undefined) patch.dueAt = b["dueAt"] === null ? null : optString(b, "dueAt", 40) ?? null;
    const updated = await dal.updateWorkItem(item.id, patch, version);
    await dal.audit("workitem.update", "workitem", item.id, { fields: Object.keys(patch) });
    return c.json({ workItem: updated });
  });

  app.post(`${items}/:itemId/assign`, idempotent, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "workitem:assign");
    const item = await dal.getWorkItemRaw(c.req.param("itemId"));
    if (!item) throw err.notFound("workitem");
    const b = await body(c);
    let assigneeUserId: string | null = null;
    let assigneeTeamId: string | null = null;
    if (typeof b["assigneeUserId"] === "string") {
      const m = await dal.getActiveMembershipOf(b["assigneeUserId"]);
      if (!m) throw err.validation("The assignee is not an active member of this organization.");
      assigneeUserId = b["assigneeUserId"];
    } else if (typeof b["assigneeTeamId"] === "string") {
      const team = await dal.getTeam(b["assigneeTeamId"]);
      if (!team) throw err.validation("The assignee team does not exist in this organization.");
      assigneeTeamId = b["assigneeTeamId"];
    } else if (b["assigneeUserId"] !== null && b["unassign"] !== true) {
      throw err.validation("Provide assigneeUserId, assigneeTeamId, or unassign: true.");
    }
    const updated = await dal.updateWorkItem(item.id, { assigneeUserId, assigneeTeamId });
    await dal.audit("workitem.assign", "workitem", item.id, {
      assignee_user_id: assigneeUserId,
      assignee_team_id: assigneeTeamId,
    });
    if (assigneeUserId && assigneeUserId !== ctx.userId) {
      await dal.notify(assigneeUserId, "workitem_assigned", "A ticket was assigned to you", item.title, "workitem", item.id);
    }
    return c.json({ workItem: updated });
  });

  app.post(`${items}/:itemId/transitions`, idempotent, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    const scope = requirePermission(ctx, "workitem:transition");
    const item = await dal.getWorkItemRaw(c.req.param("itemId"));
    if (!item) throw err.notFound("workitem");
    const b = await body(c);
    const to = reqString(b, "to", 32);
    if (!isTicketStatus(to)) throw err.validation("Field 'to' is not a valid status.");
    if (item.status === "pending_approval" || to === "pending_approval") {
      throw err.conflict(
        "approval_flow_required",
        "Transitions into or out of pending_approval happen only through the approval flow.",
      );
    }
    const from = item.status as keyof typeof DIRECT_TRANSITIONS;
    if (scope === "own") {
      if (item.reporter_user_id !== ctx.userId) throw err.forbidden();
      if (!REPORTER_TRANSITIONS[from]?.includes(to)) {
        throw err.conflict("invalid_transition", `Reporters cannot transition ${from} -> ${to}.`);
      }
    } else if (scope === "assigned") {
      if (item.assignee_user_id !== ctx.userId) throw err.forbidden();
      if (!DIRECT_TRANSITIONS[from]?.includes(to)) {
        throw err.conflict("invalid_transition", `Cannot transition ${from} -> ${to}.`);
      }
    } else {
      if (!DIRECT_TRANSITIONS[from]?.includes(to)) {
        throw err.conflict("invalid_transition", `Cannot transition ${from} -> ${to}.`);
      }
    }
    const updated = await dal.updateWorkItem(item.id, { status: to });
    await dal.audit("workitem.transition", "workitem", item.id, { from, to });
    if (item.reporter_user_id !== ctx.userId) {
      await dal.notify(item.reporter_user_id, "workitem_transition", "Ticket status changed", `${item.title}: ${from} -> ${to}`, "workitem", item.id);
    }
    return c.json({ workItem: updated });
  });

  app.delete(`${items}/:itemId`, async (c) => {
    const dal = c.get("dal");
    requirePermission(c.get("ctx"), "workitem:delete");
    const item = await dal.getWorkItemRaw(c.req.param("itemId"));
    if (!item) throw err.notFound("workitem");
    await dal.softDeleteWorkItem(item.id);
    await dal.audit("workitem.delete", "workitem", item.id, { title: item.title });
    return c.json({ ok: true });
  });

  // ===========================================================================
  // Comments
  app.get(`${items}/:itemId/comments`, async (c) => {
    const item = await visibleItem(c, c.req.param("itemId"));
    const comments = await c.get("dal").listComments(item.id);
    return c.json({ comments });
  });

  app.post(`${items}/:itemId/comments`, idempotent, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "comment:create");
    await assertCreateAllowed(c);
    // The target must be readable by the commenter (RBAC_MATRIX.md:
    // comment:create applies to readable targets only). The target id
    // is validated through the tenant DAL — a foreign tenant's id is
    // indistinguishable from a missing one.
    const item = await visibleItem(c, c.req.param("itemId"));
    const b = await body(c);
    const text = reqString(b, "body", 10000);
    const comment = await dal.createComment(item.id, text);
    await dal.audit("comment.create", "comment", comment.id, { workitem_id: item.id });
    const recipients = new Set([item.reporter_user_id, item.assignee_user_id]);
    for (const r of recipients) {
      if (r && r !== ctx.userId) {
        await dal.notify(r, "comment_added", "New comment on a ticket", item.title, "workitem", item.id);
      }
    }
    return c.json({ comment }, 201);
  });

  // ===========================================================================
  // Approvals
  app.post(`${items}/:itemId/approvals`, idempotent, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "approval:request");
    await assertCreateAllowed(c);
    const item = await visibleItem(c, c.req.param("itemId"));
    if (item.status !== "in_progress") {
      throw err.conflict(
        "invalid_state_for_approval",
        `Approvals can only be requested from in_progress (current: ${item.status}).`,
      );
    }
    const b = await body(c);
    let approverUserId: string | null = null;
    if (typeof b["approverUserId"] === "string") {
      if (b["approverUserId"] === ctx.userId) {
        throw err.validation("You cannot request approval from yourself.");
      }
      const m = await dal.getActiveMembershipOf(b["approverUserId"]);
      if (!m) throw err.validation("The approver is not an active member of this organization.");
      approverUserId = b["approverUserId"];
    }
    if (await dal.getPendingApprovalFor(item.id)) {
      throw err.conflict("approval_already_pending", "An approval is already pending for this item.");
    }
    const approval = await dal.createApproval(item.id, approverUserId);
    await dal.updateWorkItem(item.id, { status: "pending_approval" });
    await dal.audit("approval.request", "approval", approval.id, { workitem_id: item.id });
    if (approverUserId) {
      await dal.notify(approverUserId, "approval_requested", "Approval requested", item.title, "workitem", item.id);
    } else {
      // Notify everyone who can decide at org scope.
      for (const m of await dal.listMembers()) {
        if (m.status !== "active" || m.user_id === ctx.userId) continue;
        if (["owner", "admin", "manager"].includes(m.role_name)) {
          await dal.notify(m.user_id, "approval_requested", "Approval requested", item.title, "workitem", item.id);
        }
      }
    }
    return c.json({ approval }, 201);
  });

  app.get(`${org}/approvals`, async (c) => {
    const ctx = c.get("ctx");
    const scope = requirePermission(ctx, "approval:read");
    const approvals = await c.get("dal").listApprovals(scope);
    return c.json({ approvals });
  });

  app.post(`${org}/approvals/:approvalId/decide`, idempotent, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    const scope = requirePermission(ctx, "approval:decide");
    const approval = await dal.getApproval(c.req.param("approvalId"));
    if (!approval) throw err.notFound("approval");
    if (approval.status !== "pending") {
      throw err.conflict("approval_already_decided", "This approval has already been decided.");
    }
    if (approval.requester_user_id === ctx.userId) {
      // Self-approval is prohibited in principle (RBAC_MATRIX.md §2.2).
      throw new ApiError(403, "self_approval_forbidden", "The requester cannot decide their own approval.");
    }
    if (scope !== "org" && approval.approver_user_id !== ctx.userId) throw err.forbidden();
    const b = await body(c);
    const decision = reqString(b, "decision", 16);
    if (decision !== "approved" && decision !== "rejected") {
      throw err.validation("Field 'decision' must be 'approved' or 'rejected'.");
    }
    const note = optString(b, "note", 1000) ?? null;
    const decided = await dal.decideApproval(approval.id, decision, note);
    const item = await dal.getWorkItemRaw(approval.target_id);
    if (item && item.status === "pending_approval") {
      await dal.updateWorkItem(item.id, { status: decision === "approved" ? "resolved" : "in_progress" });
    }
    await dal.audit("approval.decide", "approval", approval.id, {
      decision,
      workitem_id: approval.target_id,
    });
    await dal.notify(
      approval.requester_user_id,
      "approval_decided",
      `Approval ${decision}`,
      item?.title ?? "",
      "workitem",
      approval.target_id,
    );
    return c.json({ approval: decided });
  });

  // ===========================================================================
  // Notifications, audit, usage, exports
  app.get(`${org}/notifications`, async (c) => {
    const notifications = await c.get("dal").listNotifications();
    return c.json({ notifications });
  });

  app.post(`${org}/notifications/:notificationId/read`, async (c) => {
    const ok = await c.get("dal").markNotificationRead(c.req.param("notificationId"));
    if (!ok) throw err.notFound("notification");
    return c.json({ ok: true });
  });

  app.get(`${org}/audit-events`, async (c) => {
    requirePermission(c.get("ctx"), "audit:read");
    const q = c.req.query();
    const events = await c.get("dal").listAuditEvents(Number(q["limit"]) || 100, Number(q["offset"]) || 0);
    return c.json({ auditEvents: events });
  });

  app.get(`${org}/usage`, async (c) => {
    requirePermission(c.get("ctx"), "usage:read");
    const dal = c.get("dal");
    // Refresh the storage snapshot on read (estimation is O(rows)
    // and deliberately not done per write).
    await dal.snapshotStorageBytes();
    return c.json({ usage: { ...(await dal.usageCounts()), ...(await dal.usageReport()) } });
  });

  app.post(`${org}/exports`, async (c) => {
    const dal = c.get("dal");
    const ctx = c.get("ctx");
    requirePermission(ctx, "org:export");
    const b = await body(c);
    if (!optBool(b, "confirm")) throw err.confirmationRequired("export organization data");
    const data = await dal.exportData();
    await dal.audit("organization.export", "organization", ctx.organizationId, {
      work_items: (data["work_items"] as unknown[]).length,
    });
    c.header("content-disposition", `attachment; filename="yunedia-business-export-${ctx.organizationId}.json"`);
    return c.json({ export: data });
  });

  // ===========================================================================
  app.notFound((c) =>
    c.json(
      { error: { code: "not_found", message: "The requested resource was not found.", request_id: c.get("requestId") ?? null } },
      404,
    ),
  );

  app.onError((e, c) => {
    if (e instanceof ApiError) {
      return c.json(
        { error: { code: e.code, message: e.message, request_id: c.get("requestId") ?? null } },
        e.status as never,
      );
    }
    console.error("unhandled error", e);
    return c.json(
      { error: { code: "internal_error", message: "Internal server error.", request_id: c.get("requestId") ?? null } },
      500,
    );
  });

  return app;
}
