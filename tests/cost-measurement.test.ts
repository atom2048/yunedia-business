import { describe, expect, it } from "vitest";
import { sqliteDatabase } from "../src/db/sqlite";
import { applyMigrations } from "../src/db/migrate";
import { createApp } from "../src/http/app";
import type { SqlDatabase, SqlStatement } from "../src/db/types";
import { INDEX_FACTORS, d1RowsWrittenEstimate } from "../src/domain/usage";
import {
  call,
  createOrg,
  inviteAndJoin,
  loginUser,
  registerUser,
  type TestEnv,
  type TestUser,
} from "./helpers";

/**
 * COST MEASUREMENT (COST_MODEL.md §4 / §9) — local node:sqlite only.
 *
 * This suite runs the milestone-1 Service Desk vertical scenario
 * through the real HTTP app and measures, per phase:
 *   - logical rows written per table (statement-level recorder:
 *     every INSERT/UPDATE/DELETE run() and its affected-row count),
 *   - the D1-equivalent estimate (logical rows x (1 + index factor)),
 *   - actual stored bytes per table/index from SQLite dbstat,
 *   - a payload-byte estimate (sum of value lengths) used to
 *     calibrate STORAGE_OVERHEAD_FACTOR in src/domain/usage.ts.
 *
 * It is a measurement harness, not a behaviour test: the numbers are
 * printed for COST_MODEL.md §9 and only sanity invariants are
 * asserted. SQLite numbers are NOT production D1 measurements.
 */

interface WriteRecord {
  verb: string;
  table: string;
  changes: number;
}

function recordingDb(inner: SqlDatabase, log: WriteRecord[]): SqlDatabase {
  return {
    prepare(sql: string): SqlStatement {
      const m =
        /^\s*INSERT\s+INTO\s+["'`]?(\w+)/i.exec(sql) ??
        /^\s*UPDATE\s+["'`]?(\w+)/i.exec(sql) ??
        /^\s*DELETE\s+FROM\s+["'`]?(\w+)/i.exec(sql);
      const verb = m ? (sql.trimStart().split(/\s/)[0] ?? "").toUpperCase() : null;
      let stmt = inner.prepare(sql);
      const api: SqlStatement = {
        bind(...p: unknown[]) {
          stmt = stmt.bind(...p);
          return api;
        },
        async run() {
          const r = await stmt.run();
          if (m && m[1] && verb && r.changes > 0) log.push({ verb, table: m[1], changes: r.changes });
          return r;
        },
        all: () => stmt.all(),
        first: () => stmt.first(),
      };
      return api;
    },
    exec: (sql: string) => inner.exec(sql),
  };
}

interface PhaseResult {
  name: string;
  logicalByTable: Map<string, number>;
  logicalTotal: number;
  d1Total: number;
  countDelta: Map<string, number>;
  dbstatDelta: Map<string, number>;
  payloadDelta: number;
}

async function tableCounts(db: SqlDatabase): Promise<Map<string, number>> {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();
  const out = new Map<string, number>();
  for (const { name } of results) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).first<{ n: number }>();
    out.set(name, row?.n ?? 0);
  }
  return out;
}

function dbstatBytes(raw: { prepare: (sql: string) => { all: (...p: never[]) => unknown } }): Map<string, number> {
  const rows = raw
    .prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name")
    .all() as { name: string; bytes: number }[];
  return new Map(rows.map((r) => [r.name, r.bytes]));
}

function indexToTable(raw: { prepare: (sql: string) => { all: (...p: never[]) => unknown } }): Map<string, string> {
  const rows = raw
    .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'")
    .all() as { name: string; tbl_name: string }[];
  return new Map(rows.map((r) => [r.name, r.tbl_name]));
}

function diffMap(a: Map<string, number>, b: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [k, v] of b) {
    const d = v - (a.get(k) ?? 0);
    if (d !== 0) out.set(k, d);
  }
  return out;
}

/** Payload-byte estimate for one tenant: sum over its rows of
 * (text UTF-8 length + 8 per number), excluding row overhead. */
async function payloadBytes(db: SqlDatabase, tenantId: string): Promise<number> {
  const tables = [
    "organizations", "roles", "role_permissions", "memberships", "teams", "team_members",
    "invitations", "work_items", "ticket_detail", "comments", "approvals", "audit_events",
    "notifications",
  ];
  let total = 0;
  const enc = new TextEncoder();
  for (const t of tables) {
    const { results } = await db.prepare(`SELECT * FROM "${t}" WHERE tenant_id = ?`).bind(tenantId).all<Record<string, unknown>>();
    for (const row of results) {
      for (const v of Object.values(row)) {
        if (typeof v === "string") total += enc.encode(v).length;
        else if (typeof v === "number") total += 8;
      }
    }
  }
  return total;
}

describe("cost measurement (local SQLite, for COST_MODEL.md §9)", () => {
  it("measures the Service Desk vertical scenario per phase", async () => {
    const { db: rawDb, raw } = sqliteDatabase(":memory:");
    const log: WriteRecord[] = [];
    const db = recordingDb(rawDb, log);
    await applyMigrations(db);
    const app = createApp(db, {
      rpID: "localhost",
      rpName: "Yunedia Business (measurement)",
      origin: "http://localhost:8787",
      sessionCookieSecure: false,
    });
    const env: TestEnv = { db, app };
    const idx2tbl = indexToTable(raw as never);

    const phases: PhaseResult[] = [];
    let countsBefore = await tableCounts(db);
    let statBefore = dbstatBytes(raw as never);
    let logMark = log.length; // exclude migration-application writes
    let orgIdRef = "";
    let payloadBefore = 0;

    async function phase(name: string, fn: () => Promise<void>): Promise<void> {
      await fn();
      const payloadAfter = orgIdRef ? await payloadBytes(db, orgIdRef) : 0;
      const payloadDelta = payloadAfter - payloadBefore;
      payloadBefore = payloadAfter;
      const countsAfter = await tableCounts(db);
      const statAfter = dbstatBytes(raw as never);
      const slice = log.slice(logMark);
      logMark = log.length;
      const logicalByTable = new Map<string, number>();
      for (const r of slice) logicalByTable.set(r.table, (logicalByTable.get(r.table) ?? 0) + r.changes);
      let logicalTotal = 0;
      let d1Total = 0;
      for (const [t, n] of logicalByTable) {
        logicalTotal += n;
        d1Total += d1RowsWrittenEstimate(t, n);
      }
      // Attribute index bytes to their table for readability.
      const statDeltaRaw = diffMap(statBefore, statAfter);
      const statDelta = new Map<string, number>();
      for (const [name, bytes] of statDeltaRaw) {
        const tbl = idx2tbl.get(name) ?? name;
        statDelta.set(tbl, (statDelta.get(tbl) ?? 0) + bytes);
      }
      phases.push({
        name,
        logicalByTable,
        logicalTotal,
        d1Total,
        countDelta: diffMap(countsBefore, countsAfter),
        dbstatDelta: statDelta,
        payloadDelta,
      });
      countsBefore = countsAfter;
      statBefore = statAfter;
    }

    // -- Phase U: one user registration + one login (global tables).
    let owner!: TestUser;
    await phase("U: register+login (1 user)", async () => {
      owner = await registerUser(env, "owner");
      await loginUser(env, owner);
    });

    // -- Phase A: organization creation (provisioning + audit).
    let orgId = "";
    await phase("A: create organization", async () => {
      orgId = await createOrg(env, owner, "Acme Support");
      orgIdRef = orgId;
    });
    const base = `/api/v1/orgs/${orgId}`;

    // -- Phase B: invite + join x3 (manager, agent, member).
    let manager!: TestUser, agent!: TestUser, member!: TestUser;
    await phase("B: invite+join x3", async () => {
      manager = await registerUser(env, "manager");
      agent = await registerUser(env, "agent");
      member = await registerUser(env, "member");
      await inviteAndJoin(env, orgId, owner, "manager", manager);
      await inviteAndJoin(env, orgId, owner, "agent", agent);
      await inviteAndJoin(env, orgId, owner, "member", member);
    });

    // -- Phase C: one ticket lifecycle (create -> assign -> triaged ->
    //    in_progress -> 2 comments -> approval -> approved -> closed).
    let itemId = "";
    await phase("C: ticket lifecycle x1", async () => {
      const created = await call(env, "POST", `${base}/workitems`, {
        token: member.token,
        body: { title: "VPN connection drops every hour", kind: "ticket", ticket: { category: "incident", source: "portal" } },
      });
      expect(created.status).toBe(201);
      itemId = created.json.workItem.id;
      const assigned = await call(env, "POST", `${base}/workitems/${itemId}/assign`, {
        token: owner.token,
        body: { assigneeUserId: agent.userId },
      });
      expect(assigned.status).toBe(200);
      for (const to of ["triaged", "in_progress"]) {
        const tr = await call(env, "POST", `${base}/workitems/${itemId}/transitions`, {
          token: agent.token,
          body: { to },
        });
        expect(tr.status).toBe(200);
      }
      for (const [who, text] of [
        [agent, "Reproduced. Looks like a gateway timeout."],
        [member, "Thanks, it also affects the Tokyo office."],
      ] as const) {
        const cm = await call(env, "POST", `${base}/workitems/${itemId}/comments`, {
          token: who.token,
          body: { body: text },
        });
        expect(cm.status).toBe(201);
      }
      const approval = await call(env, "POST", `${base}/workitems/${itemId}/approvals`, {
        token: agent.token,
        body: { approverUserId: manager.userId },
      });
      expect(approval.status).toBe(201);
      const decided = await call(env, "POST", `${base}/approvals/${approval.json.approval.id}/decide`, {
        token: manager.token,
        body: { decision: "approved", note: "Fix verified." },
      });
      expect(decided.status).toBe(200);
      const closed = await call(env, "POST", `${base}/workitems/${itemId}/transitions`, {
        token: member.token,
        body: { to: "closed" },
      });
      expect(closed.status).toBe(200);
    });

    // -- Phase D: full export (1 audit write; the rest is reads).
    await phase("D: export x1", async () => {
      const ex = await call(env, "POST", `${base}/exports`, { token: owner.token, body: { confirm: true } });
      expect(ex.status).toBe(200);
    });

    // -- Phase F: 20 more ticket lifecycles (bytes-per-ticket with
    //    less page-granularity noise). Same shape as Phase C minus
    //    the approval flow: create -> assign -> 2 transitions ->
    //    2 comments -> resolved -> closed.
    await phase("F: ticket lifecycle (no approval) x20", async () => {
      for (let i = 0; i < 20; i++) {
        const created = await call(env, "POST", `${base}/workitems`, {
          token: member.token,
          body: { title: `Bulk ticket ${i}`, kind: "ticket", ticket: { category: "incident", source: "portal" } },
        });
        expect(created.status).toBe(201);
        const id = created.json.workItem.id as string;
        await call(env, "POST", `${base}/workitems/${id}/assign`, {
          token: owner.token,
          body: { assigneeUserId: agent.userId },
        });
        for (const to of ["triaged", "in_progress"]) {
          await call(env, "POST", `${base}/workitems/${id}/transitions`, { token: agent.token, body: { to } });
        }
        for (const who of [agent, member]) {
          await call(env, "POST", `${base}/workitems/${id}/comments`, {
            token: who.token,
            body: { body: "Bulk comment body for measurement." },
          });
        }
        for (const [who, to] of [
          [agent, "resolved"],
          [member, "closed"],
        ] as const) {
          await call(env, "POST", `${base}/workitems/${id}/transitions`, { token: who.token, body: { to } });
        }
      }
    });

    // ------------------------------------------------------------------
    // Report
    const lines: string[] = ["", "=== COST MEASUREMENT (local node:sqlite; NOT production D1) ==="];
    let grandLogical = 0;
    let grandD1 = 0;
    for (const p of phases) {
      grandLogical += p.logicalTotal;
      grandD1 += p.d1Total;
      lines.push(`\n--- Phase ${p.name}: logical rows written=${p.logicalTotal}, D1-equivalent=${p.d1Total}, tenantPayloadDelta=${p.payloadDelta}B`);
      const tables = [...p.logicalByTable.entries()].sort((a, b) => b[1] - a[1]);
      for (const [t, n] of tables) {
        lines.push(
          `    ${t.padEnd(22)} writes=${String(n).padStart(4)}  d1est=${String(d1RowsWrittenEstimate(t, n)).padStart(4)}  countDelta=${p.countDelta.get(t) ?? 0}  dbstatDelta=${p.dbstatDelta.get(t) ?? 0}B`,
        );
      }
    }
    lines.push(`\nTOTAL (U+A+B+C+D+F): logical=${grandLogical}, D1-equivalent=${grandD1}`);

    const cPhase = phases.find((p) => p.name.startsWith("C:"))!;
    const fPhase = phases.find((p) => p.name.startsWith("F:"))!;
    lines.push(`Per ticket lifecycle WITH approval (phase C): logical=${cPhase.logicalTotal}, D1-equivalent=${cPhase.d1Total}`);
    lines.push(
      `Per ticket lifecycle WITHOUT approval (phase F / 20): logical=${(fPhase.logicalTotal / 20).toFixed(1)}, D1-equivalent=${(fPhase.d1Total / 20).toFixed(1)}, dbstat=${(fPhase.dbstatDelta ? [...fPhase.dbstatDelta.values()].reduce((a, b) => a + b, 0) / 20 : 0).toFixed(0)}B`,
    );
    const auditPerC = cPhase.logicalByTable.get("audit_events") ?? 0;
    const auditPerF = (fPhase.logicalByTable.get("audit_events") ?? 0) / 20;
    lines.push(`Audit events written: per lifecycle with approval=${auditPerC}, without approval=${auditPerF.toFixed(1)}`);

    // Storage: total dbstat bytes attributable to the tenant's tables.
    const tenantTables = new Set([
      "organizations", "roles", "role_permissions", "memberships", "teams", "team_members",
      "invitations", "work_items", "ticket_detail", "comments", "approvals", "audit_events", "notifications",
    ]);
    const finalStat = dbstatBytes(raw as never);
    let tenantBytes = 0;
    for (const [name, bytes] of finalStat) {
      const tbl = idx2tbl.get(name) ?? name;
      if (tenantTables.has(tbl)) tenantBytes += bytes;
    }
    const payload = await payloadBytes(db, orgId);
    const ticketCountRow = await db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE tenant_id = ?").bind(orgId).first<{ n: number }>();
    lines.push(
      `Tenant storage after 21 tickets: dbstat=${tenantBytes}B, payloadEstimate=${payload}B, ratio=${(tenantBytes / Math.max(payload, 1)).toFixed(2)}, tickets=${ticketCountRow?.n}`,
    );
    const auditBytesRow = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = ?")
      .bind(orgId)
      .first<{ n: number }>();
    lines.push(`Audit events total for tenant: ${auditBytesRow?.n}`);
    lines.push(
      `Per-ticket payload (phase F / 20): ${(fPhase.payloadDelta / 20).toFixed(0)}B; per-ticket dbstat (phase F / 20): ${([...fPhase.dbstatDelta.values()].reduce((a, b) => a + b, 0) / 20).toFixed(0)}B`,
    );
    const finalByTable = new Map<string, number>();
    for (const [name, bytes] of finalStat) {
      const tbl = idx2tbl.get(name) ?? name;
      finalByTable.set(tbl, (finalByTable.get(tbl) ?? 0) + bytes);
    }
    lines.push("Final dbstat bytes by table (incl. its indexes):");
    for (const [t, b] of [...finalByTable.entries()].sort((a, b2) => b2[1] - a[1])) {
      lines.push(`    ${t.padEnd(22)} ${b}B`);
    }
    console.log(lines.join("\n"));

    // Sanity invariants (the measurement itself is the deliverable).
    expect(cPhase.logicalTotal).toBeGreaterThan(0);
    expect(auditPerC).toBeGreaterThanOrEqual(8); // create/assign/2 transitions/2 comments/request/decide/close
    expect(tenantBytes).toBeGreaterThan(payload); // indexes + page overhead exist
    expect(INDEX_FACTORS["work_items"]).toBe(4);
  });
});
