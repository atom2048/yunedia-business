-- Yunedia Business — Phase 1 (Track B4): per-tenant usage counters
-- for Hosted Free protection (HOSTED_FREE_POLICY.md, COST_MODEL.md §9).
--
-- One row per (tenant, UTC day). rows_written is the D1-equivalent
-- estimate (logical rows x (1 + index factor), see
-- src/domain/usage.ts) of writes performed through the tenant DAL;
-- global-store writes (sessions, credentials, organization
-- provisioning in src/dal/store.ts) are NOT attributed here — the
-- provisioning cost is a known fixed value measured in
-- tests/cost-measurement.test.ts and accounted for in the cost
-- model instead. storage_bytes is the latest snapshot estimate
-- produced by TenantDal.snapshotStorageBytes (NULL = never taken).
-- All thresholds applied to these numbers are provisional
-- (FAIR_USE_LIMITS in src/domain/usage.ts).

CREATE TABLE usage_counters (
  tenant_id TEXT NOT NULL REFERENCES organizations (id),
  day TEXT NOT NULL, -- UTC date, YYYY-MM-DD (D1 quotas reset 00:00 UTC)
  rows_written INTEGER NOT NULL DEFAULT 0, -- D1-equivalent estimate
  logical_rows_written INTEGER NOT NULL DEFAULT 0,
  operations INTEGER NOT NULL DEFAULT 0, -- write statements executed via the tenant DAL
  storage_bytes INTEGER, -- latest snapshot estimate, NULL = never measured
  storage_measured_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, day)
);
