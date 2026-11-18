import { describe, expect, it } from "vitest";
import { FAIR_USE_LIMITS } from "../src/domain/usage";
import { call, createOrg, inviteAndJoin, registerUser, setupEnv, type TestEnv, type TestUser } from "./helpers";

/**
 * Track B4 — usage counters and fair-use protection
 * (HOSTED_FREE_POLICY.md §4, COST_MODEL.md §9).
 *
 * All thresholds are the provisional FAIR_USE_LIMITS; tests seed the
 * counters directly to reach warn/restricted levels deterministically
 * instead of generating tens of thousands of writes.
 */

async function seedUsage(env: TestEnv, tenantId: string, rowsWritten: number): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  await env.db
    .prepare(
      `INSERT INTO usage_counters (tenant_id, day, rows_written, logical_rows_written, operations, updated_at)
       VALUES (?, ?, ?, ?, 0, ?)
       ON CONFLICT (tenant_id, day) DO UPDATE SET rows_written = excluded.rows_written`,
    )
    .bind(tenantId, day, rowsWritten, rowsWritten, new Date().toISOString())
    .run();
}

interface Cast {
  owner: TestUser;
  agent: TestUser;
  orgId: string;
  base: string;
}

async function setupCast(env: TestEnv): Promise<Cast> {
  const owner = await registerUser(env, "owner");
  const agent = await registerUser(env, "agent");
  const orgId = await createOrg(env, owner, "Usage Org");
  await inviteAndJoin(env, orgId, owner, "agent", agent);
  return { owner, agent, orgId, base: `/api/v1/orgs/${orgId}` };
}

async function createTicket(env: TestEnv, cast: Cast, title = "Metered ticket"): Promise<string> {
  const res = await call(env, "POST", `${cast.base}/workitems`, {
    token: cast.owner.token,
    body: { title, kind: "ticket" },
  });
  expect(res.status).toBe(201);
  return res.json.workItem.id as string;
}

describe("usage counters (B4)", () => {
  it("records DAL writes per tenant per day, isolated per tenant", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    // Assigned to the agent so the agent's team read-scope covers it.
    const created = await call(env, "POST", `${cast.base}/workitems`, {
      token: cast.owner.token,
      body: { title: "Metered ticket", kind: "ticket", assigneeUserId: cast.agent.userId },
    });
    expect(created.status).toBe(201);
    const ticketId = created.json.workItem.id as string;
    const comment = await call(env, "POST", `${cast.base}/workitems/${ticketId}/comments`, {
      token: cast.agent.token,
      body: { body: "A metered comment." },
    });
    expect(comment.status).toBe(201);

    const usage = await call(env, "GET", `${cast.base}/usage`, { token: cast.owner.token });
    expect(usage.status).toBe(200);
    // Metered writes for this cast (D1-equivalent): org-create audit
    // 2, invitation insert 3 + audit 2, accept audit 2 + notification
    // 3, ticket insert 5 + detail 1 + audit 2 + notification 3,
    // comment insert 3 + audit 2 + notification 3 = 31.
    expect(usage.json.usage.rows_written_today).toBeGreaterThan(25);
    expect(usage.json.usage.operations_today).toBeGreaterThanOrEqual(10);
    expect(usage.json.usage.logical_rows_written_today).toBeGreaterThan(0);
    expect(usage.json.usage.logical_rows_written_today).toBeLessThanOrEqual(
      usage.json.usage.rows_written_today,
    );
    expect(usage.json.usage.fair_use.level).toBe("ok");
    expect(usage.json.usage.limits_provisional).toBe(true);

    // The API report matches the stored counter row exactly (the
    // usage read itself performs no metered writes).
    const day = new Date().toISOString().slice(0, 10);
    const row = await env.db
      .prepare("SELECT rows_written, operations FROM usage_counters WHERE tenant_id = ? AND day = ?")
      .bind(cast.orgId, day)
      .first<{ rows_written: number; operations: number }>();
    expect(row?.rows_written).toBe(usage.json.usage.rows_written_today);
    expect(row?.operations).toBe(usage.json.usage.operations_today);

    // A second organization only carries its own creation audit:
    // counters never leak across tenants.
    const other = await createOrg(env, cast.owner, "Other Org");
    const otherRow = await env.db
      .prepare("SELECT rows_written, operations FROM usage_counters WHERE tenant_id = ? AND day = ?")
      .bind(other, day)
      .first<{ rows_written: number; operations: number }>();
    expect(otherRow?.operations).toBe(1); // organization.create audit only
    expect(otherRow?.rows_written).toBe(2); // 1 audit row x (1 + 1 index)
    const afterRow = await env.db
      .prepare("SELECT rows_written FROM usage_counters WHERE tenant_id = ? AND day = ?")
      .bind(cast.orgId, day)
      .first<{ rows_written: number }>();
    expect(afterRow?.rows_written).toBe(usage.json.usage.rows_written_today);
  });

  it("snapshots storage bytes and grows with stored data", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    const first = await call(env, "GET", `${cast.base}/usage`, { token: cast.owner.token });
    expect(first.status).toBe(200);
    const bytesBefore = first.json.usage.storage_bytes as number;
    expect(bytesBefore).toBeGreaterThan(0);
    expect(first.json.usage.storage_measured_at).toBeTruthy();

    const big = await call(env, "POST", `${cast.base}/workitems`, {
      token: cast.owner.token,
      body: { title: "Big ticket", kind: "ticket", description: "x".repeat(5000) },
    });
    expect(big.status).toBe(201);

    const second = await call(env, "GET", `${cast.base}/usage`, { token: cast.owner.token });
    expect(second.json.usage.storage_bytes).toBeGreaterThan(bytesBefore + 4000);
  });
});

describe("fair-use guard (B4)", () => {
  it("blocks creates with an explicit error but never reads, updates or exports", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    const ticketId = await createTicket(env, cast);
    await seedUsage(env, cast.orgId, FAIR_USE_LIMITS.tenantDailyRowsWrittenLimit);

    // Create-class operations are blocked with an explicit error.
    for (const attempt of [
      () =>
        call(env, "POST", `${cast.base}/workitems`, {
          token: cast.owner.token,
          body: { title: "Blocked ticket", kind: "ticket" },
        }),
      () =>
        call(env, "POST", `${cast.base}/workitems/${ticketId}/comments`, {
          token: cast.agent.token,
          body: { body: "Blocked comment" },
        }),
      () =>
        call(env, "POST", `${cast.base}/teams`, {
          token: cast.owner.token,
          body: { name: "Blocked Team" },
        }),
      () =>
        call(env, "POST", `${cast.base}/invitations`, {
          token: cast.owner.token,
          body: { role: "member" },
        }),
    ]) {
      const res = await attempt();
      expect(res.status).toBe(429);
      expect(res.json.error.code).toBe("fair_use_limit_exceeded");
    }

    // Reads keep working.
    const list = await call(env, "GET", `${cast.base}/workitems`, { token: cast.owner.token });
    expect(list.status).toBe(200);
    expect(list.json.workItems).toHaveLength(1);
    const detail = await call(env, "GET", `${cast.base}/workitems/${ticketId}`, { token: cast.owner.token });
    expect(detail.status).toBe(200);
    const audit = await call(env, "GET", `${cast.base}/audit-events`, { token: cast.owner.token });
    expect(audit.status).toBe(200);

    // In-flight work can still move (update class is not blocked).
    const transition = await call(env, "POST", `${cast.base}/workitems/${ticketId}/transitions`, {
      token: cast.owner.token,
      body: { to: "triaged" },
    });
    expect(transition.status).toBe(200);

    // Export — the migration path off Hosted Free — keeps working.
    const exported = await call(env, "POST", `${cast.base}/exports`, {
      token: cast.owner.token,
      body: { confirm: true },
    });
    expect(exported.status).toBe(200);
    expect(exported.json.export.organization.id).toBe(cast.orgId);

    // The usage endpoint reports the restricted state honestly.
    const usage = await call(env, "GET", `${cast.base}/usage`, { token: cast.owner.token });
    expect(usage.json.usage.fair_use.level).toBe("restricted");
    expect(usage.json.usage.fair_use.blocked).toContain("create");
    expect(usage.json.usage.fair_use.blocked).not.toContain("read");
    expect(usage.json.usage.fair_use.blocked).not.toContain("export");
  });

  it("warns without blocking at the warning level", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    await seedUsage(env, cast.orgId, FAIR_USE_LIMITS.tenantDailyRowsWrittenWarn);
    const created = await call(env, "POST", `${cast.base}/workitems`, {
      token: cast.owner.token,
      body: { title: "Still allowed", kind: "ticket" },
    });
    expect(created.status).toBe(201);
    const usage = await call(env, "GET", `${cast.base}/usage`, { token: cast.owner.token });
    expect(usage.json.usage.fair_use.level).toBe("warn");
    expect(usage.json.usage.fair_use.blocked).toEqual([]);
  });

  it("account budget blocks new organizations, not existing data access", async () => {
    const env = await setupEnv();
    const cast = await setupCast(env);
    await createTicket(env, cast);
    await seedUsage(env, cast.orgId, FAIR_USE_LIMITS.accountDailyRowsWrittenLimit);

    const blocked = await call(env, "POST", "/api/v1/orgs", {
      token: cast.owner.token,
      body: { name: "One Org Too Many" },
    });
    expect(blocked.status).toBe(429);
    expect(blocked.json.error.code).toBe("fair_use_limit_exceeded");

    const list = await call(env, "GET", `${cast.base}/workitems`, { token: cast.owner.token });
    expect(list.status).toBe(200);
    const exported = await call(env, "POST", `${cast.base}/exports`, {
      token: cast.owner.token,
      body: { confirm: true },
    });
    expect(exported.status).toBe(200);
  });
});
