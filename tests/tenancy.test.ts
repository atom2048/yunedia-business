import { describe, expect, it } from "vitest";
import { call, createOrg, inviteAndJoin, registerUser, setupEnv, type TestEnv, type TestUser } from "./helpers";

interface TwoOrgs {
  ownerA: TestUser;
  memberA: TestUser;
  ownerB: TestUser;
  memberB: TestUser;
  orgA: string;
  orgB: string;
  baseA: string;
  baseB: string;
  ticketAId: string;
  ticketATitle: string;
}

async function setupTwoOrgs(env: TestEnv): Promise<TwoOrgs> {
  const ownerA = await registerUser(env, "ownerA");
  const memberA = await registerUser(env, "memberA");
  const ownerB = await registerUser(env, "ownerB");
  const memberB = await registerUser(env, "memberB");
  const orgA = await createOrg(env, ownerA, "Org A");
  const orgB = await createOrg(env, ownerB, "Org B");
  await inviteAndJoin(env, orgA, ownerA, "member", memberA);
  await inviteAndJoin(env, orgB, ownerB, "member", memberB);
  const title = "A-SECRET payroll incident";
  const created = await call(env, "POST", `/api/v1/orgs/${orgA}/workitems`, {
    token: memberA.token,
    body: { title, kind: "ticket" },
  });
  expect(created.status).toBe(201);
  return {
    ownerA, memberA, ownerB, memberB, orgA, orgB,
    baseA: `/api/v1/orgs/${orgA}`,
    baseB: `/api/v1/orgs/${orgB}`,
    ticketAId: created.json.workItem.id as string,
    ticketATitle: title,
  };
}

describe("Tenant isolation (adversarial)", () => {
  it("hides organization A entirely from non-members", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    // B's owner is not a member of A: every route under A's id is 404.
    for (const [method, path] of [
      ["GET", t.baseA],
      ["GET", `${t.baseA}/members`],
      ["GET", `${t.baseA}/workitems`],
      ["GET", `${t.baseA}/workitems/${t.ticketAId}`],
      ["GET", `${t.baseA}/audit-events`],
      ["GET", `${t.baseA}/usage`],
    ] as const) {
      const res = await call(env, method, path, { token: t.ownerB.token });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // A's owner using B's id in the path gets the same treatment.
    const cross = await call(env, "GET", `${t.baseB}/workitems`, { token: t.ownerA.token });
    expect(cross.status).toBe(404);
    // A tampered (non-existent) organization id is also 404, never 403.
    const tampered = await call(env, "GET", `/api/v1/orgs/${t.orgA.slice(0, -2)}zz/workitems`, {
      token: t.ownerA.token,
    });
    expect(tampered.status).toBe(404);
  });

  it("makes A's record ids indistinguishable from missing ids inside B", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    const asB = { token: t.ownerB.token };
    const attempts: Array<[string, string, object?]> = [
      ["GET", `${t.baseB}/workitems/${t.ticketAId}`],
      ["PATCH", `${t.baseB}/workitems/${t.ticketAId}`, { title: "hijack", version: 1 }],
      ["DELETE", `${t.baseB}/workitems/${t.ticketAId}`],
      ["POST", `${t.baseB}/workitems/${t.ticketAId}/comments`, { body: "intrusion" }],
      ["POST", `${t.baseB}/workitems/${t.ticketAId}/assign`, { assigneeUserId: t.ownerB.userId }],
      ["POST", `${t.baseB}/workitems/${t.ticketAId}/transitions`, { to: "closed" }],
      ["POST", `${t.baseB}/workitems/${t.ticketAId}/approvals`, {}],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(env, method, path, { ...asB, body });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // A's data is untouched.
    const check = await call(env, "GET", `${t.baseA}/workitems/${t.ticketAId}`, { token: t.ownerA.token });
    expect(check.status).toBe(200);
    expect(check.json.workItem.title).toBe(t.ticketATitle);
    expect(check.json.workItem.status).toBe("new");
  });

  it("does not leak A's data through search or export from B", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    const search = await call(env, "GET", `${t.baseB}/workitems?q=A-SECRET`, { token: t.ownerB.token });
    expect(search.status).toBe(200);
    expect(search.json.workItems).toHaveLength(0);

    const exp = await call(env, "POST", `${t.baseB}/exports`, {
      token: t.ownerB.token,
      body: { confirm: true },
    });
    expect(exp.status).toBe(200);
    expect(exp.text).not.toContain(t.ticketATitle);
    expect(exp.text).not.toContain(t.ticketAId);
    expect(exp.text).not.toContain(t.orgA);
  });

  it("rejects cross-tenant references in assignments and approvals", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    // Assign A's ticket to a user who is only in B.
    const assign = await call(env, "POST", `${t.baseA}/workitems/${t.ticketAId}/assign`, {
      token: t.ownerA.token,
      body: { assigneeUserId: t.memberB.userId },
    });
    expect(assign.status).toBe(400);
    // Designate a B-only user as approver on A's ticket.
    for (const to of ["triaged", "in_progress"]) {
      await call(env, "POST", `${t.baseA}/workitems/${t.ticketAId}/transitions`, {
        token: t.ownerA.token,
        body: { to },
      });
    }
    const approval = await call(env, "POST", `${t.baseA}/workitems/${t.ticketAId}/approvals`, {
      token: t.ownerA.token,
      body: { approverUserId: t.memberB.userId },
    });
    expect(approval.status).toBe(400);
    // B's member cannot decide approvals in A at all (not a member).
    const listB = await call(env, "GET", `${t.baseA}/approvals`, { token: t.memberB.token });
    expect(listB.status).toBe(404);
  });

  it("binds invitation tokens to exactly one organization and one use", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    const outsider = await registerUser(env, "outsider");
    const inv = await call(env, "POST", `${t.baseA}/invitations`, {
      token: t.ownerA.token,
      body: { role: "viewer" },
    });
    expect(inv.status).toBe(201);
    const token = inv.json.token as string;
    const accept = await call(env, "POST", `/api/v1/invitations/${token}/accept`, { token: outsider.token });
    expect(accept.status).toBe(201);
    expect(accept.json.organization.id).toBe(t.orgA);
    // The new A-member still cannot see B.
    const intoB = await call(env, "GET", `${t.baseB}/workitems`, { token: outsider.token });
    expect(intoB.status).toBe(404);
    // Second use of the same token fails.
    const other = await registerUser(env, "latecomer");
    const reuse = await call(env, "POST", `/api/v1/invitations/${token}/accept`, { token: other.token });
    expect(reuse.status).toBe(409);
  });

  it("rejects revoked and expired invitations", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    const candidate = await registerUser(env, "candidate");

    const inv1 = await call(env, "POST", `${t.baseA}/invitations`, {
      token: t.ownerA.token,
      body: { role: "member" },
    });
    const revoke = await call(env, "DELETE", `${t.baseA}/invitations/${inv1.json.invitation.id}`, {
      token: t.ownerA.token,
    });
    expect(revoke.status).toBe(200);
    const acceptRevoked = await call(env, "POST", `/api/v1/invitations/${inv1.json.token}/accept`, {
      token: candidate.token,
    });
    expect(acceptRevoked.status).toBe(409);

    const inv2 = await call(env, "POST", `${t.baseA}/invitations`, {
      token: t.ownerA.token,
      body: { role: "member" },
    });
    // Force expiry directly in the database (test-only manipulation).
    await env.db
      .prepare("UPDATE invitations SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(inv2.json.invitation.id)
      .run();
    const acceptExpired = await call(env, "POST", `/api/v1/invitations/${inv2.json.token}/accept`, {
      token: candidate.token,
    });
    expect(acceptExpired.status).toBe(410);
    expect(acceptExpired.json.error.code).toBe("invitation_expired");
  });
});

describe("Revocation and role changes take effect immediately", () => {
  it("rejects a revoked member's existing session on tenant routes", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    // memberA's session works before revocation.
    const before = await call(env, "GET", `${t.baseA}/workitems`, { token: t.memberA.token });
    expect(before.status).toBe(200);
    // Owner revokes memberA.
    const members = await call(env, "GET", `${t.baseA}/members`, { token: t.ownerA.token });
    const target = members.json.members.find((m: { user_id: string }) => m.user_id === t.memberA.userId);
    const revoke = await call(env, "DELETE", `${t.baseA}/members/${target.membership_id}`, {
      token: t.ownerA.token,
    });
    expect(revoke.status).toBe(200);
    // The very same session token is now useless inside the tenant.
    const after = await call(env, "GET", `${t.baseA}/workitems`, { token: t.memberA.token });
    expect(after.status).toBe(404);
    // But the account itself still exists (global routes still work).
    const me = await call(env, "GET", "/api/v1/me", { token: t.memberA.token });
    expect(me.status).toBe(200);
    expect(me.json.memberships).toHaveLength(0);
  });

  it("applies a role downgrade on the next request", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    const agent = await registerUser(env, "agentx");
    const agentMembership = await inviteAndJoin(env, t.orgA, t.ownerA, "agent", agent);
    const created = await call(env, "POST", `${t.baseA}/workitems`, {
      token: agent.token,
      body: { title: "Agent-created ticket", kind: "ticket" },
    });
    expect(created.status).toBe(201);
    // Downgrade agent -> viewer.
    const patch = await call(env, "PATCH", `${t.baseA}/members/${agentMembership}`, {
      token: t.ownerA.token,
      body: { role: "viewer" },
    });
    expect(patch.status).toBe(200);
    // Creating is now forbidden for the same session.
    const denied = await call(env, "POST", `${t.baseA}/workitems`, {
      token: agent.token,
      body: { title: "Should not exist", kind: "ticket" },
    });
    expect(denied.status).toBe(403);
    // Transitions are forbidden too.
    const deniedTransition = await call(env, "POST", `${t.baseA}/workitems/${created.json.workItem.id}/transitions`, {
      token: agent.token,
      body: { to: "triaged" },
    });
    expect(deniedTransition.status).toBe(403);
    // Per RBAC_MATRIX.md §2.1 the Viewer role is read-only across the
    // organization, so reads still work — but nothing can be changed.
    const list = await call(env, "GET", `${t.baseA}/workitems`, { token: agent.token });
    expect(list.status).toBe(200);
    const titles = list.json.workItems.map((w: { title: string }) => w.title);
    expect(titles).toContain("Agent-created ticket");
    expect(titles).toContain(t.ticketATitle);
  });

  it("prevents members from reading other members' tickets (scope=own)", async () => {
    const env = await setupEnv();
    const t = await setupTwoOrgs(env);
    const other = await registerUser(env, "memberA2");
    await inviteAndJoin(env, t.orgA, t.ownerA, "member", other);
    const detail = await call(env, "GET", `${t.baseA}/workitems/${t.ticketAId}`, { token: other.token });
    expect(detail.status).toBe(404);
    const list = await call(env, "GET", `${t.baseA}/workitems`, { token: other.token });
    expect(list.json.workItems).toHaveLength(0);
  });
});
