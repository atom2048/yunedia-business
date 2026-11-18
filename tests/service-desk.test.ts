import { describe, expect, it } from "vitest";
import { call, createOrg, inviteAndJoin, registerUser, setupEnv, type TestEnv, type TestUser } from "./helpers";

interface Cast {
  owner: TestUser;
  manager: TestUser;
  agent: TestUser;
  member: TestUser;
  orgId: string;
  base: string;
}

async function setupCast(env: TestEnv): Promise<Cast> {
  const owner = await registerUser(env, "owner");
  const manager = await registerUser(env, "manager");
  const agent = await registerUser(env, "agent");
  const member = await registerUser(env, "member");
  const orgId = await createOrg(env, owner, "Acme Support");
  await inviteAndJoin(env, orgId, owner, "manager", manager);
  await inviteAndJoin(env, orgId, owner, "agent", agent);
  await inviteAndJoin(env, orgId, owner, "member", member);
  return { owner, manager, agent, member, orgId, base: `/api/v1/orgs/${orgId}` };
}

async function createTicket(env: TestEnv, cast: Cast, title: string, token?: string) {
  const res = await call(env, "POST", `${cast.base}/workitems`, {
    token: token ?? cast.member.token,
    body: { title, kind: "ticket", ticket: { category: "incident", source: "portal" } },
  });
  expect(res.status).toBe(201);
  return res.json.workItem;
}

describe("Service Desk vertical slice", () => {
  it("runs create -> assign -> comment -> approve -> resolved -> closed", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);

    // 1. Member (reporter) creates a ticket.
    const item = await createTicket(env, cast, "VPN connection drops every hour");
    expect(item.status).toBe("new");
    expect(item.reporter_user_id).toBe(cast.member.userId);

    // 2. Owner assigns it to the agent; the agent is notified.
    const assigned = await call(env, "POST", `${cast.base}/workitems/${item.id}/assign`, {
      token: cast.owner.token,
      body: { assigneeUserId: cast.agent.userId },
    });
    expect(assigned.status).toBe(200);
    expect(assigned.json.workItem.assignee_user_id).toBe(cast.agent.userId);
    const agentNotifs = await call(env, "GET", `${cast.base}/notifications`, { token: cast.agent.token });
    expect(agentNotifs.json.notifications.some((n: { type: string }) => n.type === "workitem_assigned")).toBe(true);

    // 3. Agent moves it forward; invalid jumps are rejected.
    const badJump = await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
      token: cast.agent.token,
      body: { to: "resolved" },
    });
    expect(badJump.status).toBe(409);
    expect(badJump.json.error.code).toBe("invalid_transition");

    for (const to of ["triaged", "in_progress"]) {
      const tr = await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
        token: cast.agent.token,
        body: { to },
      });
      expect(tr.status).toBe(200);
      expect(tr.json.workItem.status).toBe(to);
    }

    // 4. Comments from agent and reporter.
    const c1 = await call(env, "POST", `${cast.base}/workitems/${item.id}/comments`, {
      token: cast.agent.token,
      body: { body: "Reproduced. Looks like a gateway timeout." },
    });
    expect(c1.status).toBe(201);
    const c2 = await call(env, "POST", `${cast.base}/workitems/${item.id}/comments`, {
      token: cast.member.token,
      body: { body: "Thanks, it also affects the Tokyo office." },
    });
    expect(c2.status).toBe(201);
    const comments = await call(env, "GET", `${cast.base}/workitems/${item.id}/comments`, {
      token: cast.manager.token,
    });
    expect(comments.json.comments).toHaveLength(2);

    // 5. Agent requests approval from the manager; direct transition
    //    into pending_approval is not possible.
    const directPending = await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
      token: cast.agent.token,
      body: { to: "pending_approval" },
    });
    expect(directPending.status).toBe(409);
    const approval = await call(env, "POST", `${cast.base}/workitems/${item.id}/approvals`, {
      token: cast.agent.token,
      body: { approverUserId: cast.manager.userId },
    });
    expect(approval.status).toBe(201);
    const afterReq = await call(env, "GET", `${cast.base}/workitems/${item.id}`, { token: cast.owner.token });
    expect(afterReq.json.workItem.status).toBe("pending_approval");

    // 6. Manager approves -> ticket becomes resolved.
    const decided = await call(env, "POST", `${cast.base}/approvals/${approval.json.approval.id}/decide`, {
      token: cast.manager.token,
      body: { decision: "approved", note: "Fix verified." },
    });
    expect(decided.status).toBe(200);
    const resolved = await call(env, "GET", `${cast.base}/workitems/${item.id}`, { token: cast.owner.token });
    expect(resolved.json.workItem.status).toBe("resolved");

    // 7. Reporter closes it.
    const closed = await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
      token: cast.member.token,
      body: { to: "closed" },
    });
    expect(closed.status).toBe(200);
    expect(closed.json.workItem.status).toBe("closed");

    // 8. The audit trail records the whole lifecycle.
    const audit = await call(env, "GET", `${cast.base}/audit-events?limit=100`, { token: cast.owner.token });
    const actions = audit.json.auditEvents.map((e: { action: string }) => e.action);
    for (const expected of [
      "organization.create",
      "invitation.create",
      "workitem.create",
      "workitem.assign",
      "workitem.transition",
      "comment.create",
      "approval.request",
      "approval.decide",
    ]) {
      expect(actions).toContain(expected);
    }
  });

  it("sends a rejected approval back to in_progress", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    const item = await createTicket(env, cast, "Replace the failing disk");
    await call(env, "POST", `${cast.base}/workitems/${item.id}/assign`, {
      token: cast.owner.token,
      body: { assigneeUserId: cast.agent.userId },
    });
    for (const to of ["triaged", "in_progress"]) {
      await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
        token: cast.agent.token,
        body: { to },
      });
    }
    const approval = await call(env, "POST", `${cast.base}/workitems/${item.id}/approvals`, {
      token: cast.agent.token,
      body: {},
    });
    expect(approval.status).toBe(201);
    const decided = await call(env, "POST", `${cast.base}/approvals/${approval.json.approval.id}/decide`, {
      token: cast.manager.token,
      body: { decision: "rejected", note: "Need a maintenance window first." },
    });
    expect(decided.status).toBe(200);
    const after = await call(env, "GET", `${cast.base}/workitems/${item.id}`, { token: cast.owner.token });
    expect(after.json.workItem.status).toBe("in_progress");
    // The agent can then resolve it directly and the reporter closes it.
    const res = await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
      token: cast.agent.token,
      body: { to: "resolved" },
    });
    expect(res.status).toBe(200);
  });

  it("forbids self-approval", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    // Manager creates and works a ticket, then requests approval
    // without a designated approver and tries to decide it herself.
    const item = await createTicket(env, cast, "Manager's own change", cast.manager.token);
    for (const to of ["triaged", "in_progress"]) {
      const tr = await call(env, "POST", `${cast.base}/workitems/${item.id}/transitions`, {
        token: cast.manager.token,
        body: { to },
      });
      expect(tr.status).toBe(200);
    }
    const approval = await call(env, "POST", `${cast.base}/workitems/${item.id}/approvals`, {
      token: cast.manager.token,
      body: {},
    });
    expect(approval.status).toBe(201);
    const self = await call(env, "POST", `${cast.base}/approvals/${approval.json.approval.id}/decide`, {
      token: cast.manager.token,
      body: { decision: "approved" },
    });
    expect(self.status).toBe(403);
    expect(self.json.error.code).toBe("self_approval_forbidden");
    // The owner can still decide it.
    const byOwner = await call(env, "POST", `${cast.base}/approvals/${approval.json.approval.id}/decide`, {
      token: cast.owner.token,
      body: { decision: "approved" },
    });
    expect(byOwner.status).toBe(200);
  });

  it("prevents duplicate creation with an Idempotency-Key", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    const headers = { "idempotency-key": "ticket-create-0001" };
    const payload = { title: "Printer is broken", kind: "ticket" };
    const first = await call(env, "POST", `${cast.base}/workitems`, {
      token: cast.member.token,
      body: payload,
      headers,
    });
    expect(first.status).toBe(201);
    const second = await call(env, "POST", `${cast.base}/workitems`, {
      token: cast.member.token,
      body: payload,
      headers,
    });
    expect(second.status).toBe(201);
    expect(second.json.workItem.id).toBe(first.json.workItem.id);
    expect(second.headers.get("idempotency-replayed")).toBe("true");

    const list = await call(env, "GET", `${cast.base}/workitems`, { token: cast.owner.token });
    expect(list.json.workItems).toHaveLength(1);

    // Same key, different payload -> 409, and still only one record.
    const conflict = await call(env, "POST", `${cast.base}/workitems`, {
      token: cast.member.token,
      body: { title: "A different ticket", kind: "ticket" },
      headers,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe("idempotency_key_reused");
    const list2 = await call(env, "GET", `${cast.base}/workitems`, { token: cast.owner.token });
    expect(list2.json.workItems).toHaveLength(1);
  });

  it("enforces optimistic locking on updates", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    const item = await createTicket(env, cast, "Locking test ticket");
    const ok = await call(env, "PATCH", `${cast.base}/workitems/${item.id}`, {
      token: cast.owner.token,
      body: { title: "Renamed once", version: item.version },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.workItem.version).toBe(item.version + 1);
    const stale = await call(env, "PATCH", `${cast.base}/workitems/${item.id}`, {
      token: cast.owner.token,
      body: { title: "Renamed twice", version: item.version },
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("version_conflict");
  });

  it("lets usage counts reflect the tenant's data", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    await createTicket(env, cast, "Counted ticket");
    const usage = await call(env, "GET", `${cast.base}/usage`, { token: cast.owner.token });
    expect(usage.status).toBe(200);
    expect(usage.json.usage.members).toBe(4);
    expect(usage.json.usage.work_items).toBe(1);
  });
});
