/**
 * Usage metering and fair-use model (HOSTED_FREE_POLICY.md,
 * COST_MODEL.md §9).
 *
 * Everything numeric in this file is PROVISIONAL (暫定・要実測):
 * the per-table index factors come from the schema in
 * migrations/0001_init.sql, the storage overhead factor was
 * calibrated once against a local node:sqlite measurement
 * (tests/cost-measurement.test.ts), and the fair-use thresholds are
 * planning values derived from the COST_MODEL.md §8.5.1 plan budget —
 * none of them has been measured against production D1. They exist
 * so the protection mechanism can be implemented and tested now;
 * the values must be re-derived from production measurements before
 * any limit is presented to users as a confirmed value.
 */

/**
 * Secondary-index count per table (explicit CREATE INDEX statements
 * plus UNIQUE constraints other than the primary key itself), from
 * migrations/0001_init.sql. D1 counts index entries as rows written,
 * so the D1-equivalent cost of writing R rows into a table is
 * estimated as R * (1 + factor). UPDATEs are charged at the same
 * factor (an upper bound: only indexes whose columns change are
 * actually rewritten).
 */
export const INDEX_FACTORS: Readonly<Record<string, number>> = {
  users: 1, // UNIQUE(email)
  credentials: 2, // idx_credentials_user + UNIQUE(credential_id)
  webauthn_challenges: 1, // UNIQUE(challenge)
  sessions: 1, // idx_sessions_user
  organizations: 1, // UNIQUE(id, tenant_id)
  roles: 2, // UNIQUE(tenant_id, name) + UNIQUE(id, tenant_id)
  role_permissions: 0, // composite PK only
  memberships: 3, // idx_memberships_user + 2 UNIQUE
  teams: 2, // UNIQUE(tenant_id, name) + UNIQUE(id, tenant_id)
  team_members: 0, // composite PK only
  invitations: 2, // UNIQUE(token_hash) + UNIQUE(id, tenant_id)
  work_items: 4, // 3 CREATE INDEX + UNIQUE(id, tenant_id)
  ticket_detail: 0, // PK only
  comments: 2, // idx_comments_target + UNIQUE(id, tenant_id)
  approvals: 2, // idx_approvals_target + UNIQUE(id, tenant_id)
  audit_events: 1, // idx_audit_tenant_time
  notifications: 2, // idx_notifications_recipient + UNIQUE(id, tenant_id)
  idempotency_keys: 0, // PK only
  usage_counters: 0, // PK only; also excluded from metering itself
};

/** Tables whose writes are never metered (infrastructure). */
export const METERING_EXCLUDED_TABLES: ReadonlySet<string> = new Set([
  "usage_counters",
  "idempotency_keys",
  "schema_migrations",
]);

/** D1-equivalent rows written for `rows` logical rows written to `table`. */
export function d1RowsWrittenEstimate(table: string, rows: number): number {
  return rows * (1 + (INDEX_FACTORS[table] ?? 0));
}

/**
 * Storage estimation (see TenantDal.snapshotStorageBytes): the
 * payload estimate sums the UTF-8 length of text values, 8 bytes per
 * numeric value and a fixed per-row overhead; the result is then
 * scaled by this factor to approximate index + page overhead.
 * Calibration (tests/cost-measurement.test.ts, local SQLite,
 * 2026-11-18): over 20 additional ticket lifecycles the marginal
 * dbstat growth was 163,840 B against 96,920 B of payload growth —
 * a marginal ratio of ≈1.69, rounded to 1.7. The whole-database
 * ratio at that tiny scale was 3.24, but it is dominated by the
 * fixed one-page minimum of every table/index, which is shared by
 * all tenants of a database and cannot be attributed per tenant;
 * the marginal ratio is the right factor for growth estimation.
 * Provisional: not calibrated against production D1.
 */
export const STORAGE_ROW_OVERHEAD_BYTES = 24;
export const STORAGE_OVERHEAD_FACTOR = 1.7;

// ---------------------------------------------------------------------------
// Fair-use thresholds (ALL PROVISIONAL — 暫定・要実測)

export interface FairUseLimits {
  /** Per-tenant D1-equivalent rows written per UTC day: warn level. */
  tenantDailyRowsWrittenWarn: number;
  /** Per-tenant D1-equivalent rows written per UTC day: restriction. */
  tenantDailyRowsWrittenLimit: number;
  /** Per-tenant stored bytes (snapshot estimate): warn level. */
  tenantStorageWarnBytes: number;
  /** Per-tenant stored bytes (snapshot estimate): restriction. */
  tenantStorageLimitBytes: number;
  /** Account-wide Business rows written per UTC day: warn level.
   * 70% of the §8.5.1 plan budget (40,000/day). */
  accountDailyRowsWrittenWarn: number;
  /** Account-wide Business rows written per UTC day: restriction.
   * The COST_MODEL.md §8.5.1 plan budget for Business as a whole, so
   * Business alone can never consume the shared account quota. */
  accountDailyRowsWrittenLimit: number;
}

export const FAIR_USE_LIMITS: FairUseLimits = {
  tenantDailyRowsWrittenWarn: 5_000,
  tenantDailyRowsWrittenLimit: 10_000,
  tenantStorageWarnBytes: 25 * 1024 * 1024,
  tenantStorageLimitBytes: 50 * 1024 * 1024,
  accountDailyRowsWrittenWarn: 28_000,
  accountDailyRowsWrittenLimit: 40_000,
};

/**
 * Operation classes for fair-use enforcement (HOSTED_FREE_POLICY.md
 * §4). Restriction blocks ONLY "create" (new records, invitations,
 * new organizations) and "low_priority" work. "read" and "export"
 * are never blocked — stored data stays readable and exportable —
 * and "update" is never blocked either, so work already in flight
 * (transitions, approval decisions) can finish.
 */
export type OpClass = "read" | "export" | "create" | "update" | "low_priority";

export interface UsageSnapshot {
  tenantRowsWrittenToday: number;
  tenantStorageBytes: number;
  accountRowsWrittenToday: number;
}

export type FairUseLevel = "ok" | "warn" | "restricted";

export interface FairUseStatus {
  level: FairUseLevel;
  /** Operation classes blocked at the current level. */
  blocked: OpClass[];
  /** Human-readable reasons (never shown as confirmed quota values). */
  reasons: string[];
}

export function evaluateFairUse(
  usage: UsageSnapshot,
  limits: FairUseLimits = FAIR_USE_LIMITS,
): FairUseStatus {
  const reasons: string[] = [];
  let restricted = false;
  let warn = false;

  if (usage.tenantRowsWrittenToday >= limits.tenantDailyRowsWrittenLimit) {
    restricted = true;
    reasons.push("tenant daily write volume reached the provisional fair-use limit");
  } else if (usage.tenantRowsWrittenToday >= limits.tenantDailyRowsWrittenWarn) {
    warn = true;
    reasons.push("tenant daily write volume is above the provisional warning level");
  }
  if (usage.tenantStorageBytes >= limits.tenantStorageLimitBytes) {
    restricted = true;
    reasons.push("tenant stored data reached the provisional fair-use limit");
  } else if (usage.tenantStorageBytes >= limits.tenantStorageWarnBytes) {
    warn = true;
    reasons.push("tenant stored data is above the provisional warning level");
  }
  if (usage.accountRowsWrittenToday >= limits.accountDailyRowsWrittenLimit) {
    restricted = true;
    reasons.push("the account-wide Business write budget for today is exhausted");
  } else if (usage.accountRowsWrittenToday >= limits.accountDailyRowsWrittenWarn) {
    warn = true;
    reasons.push("the account-wide Business write budget is above the warning level");
  }

  return {
    level: restricted ? "restricted" : warn ? "warn" : "ok",
    blocked: restricted ? ["create", "low_priority"] : [],
    reasons,
  };
}

/** UTC day key (YYYY-MM-DD) used by the usage counters. D1's daily
 * quotas reset at 00:00 UTC, so counters use the same boundary. */
export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}
