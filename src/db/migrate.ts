import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SqlDatabase } from "./types";

/**
 * Migration application for LOCAL development and tests: reads the
 * canonical SQL files from <repo>/migrations and applies any that
 * have not been recorded yet. Production D1 migrations are applied
 * with `wrangler d1 migrations apply` against the same files; the
 * Worker itself never runs migrations.
 */
export function loadMigrationSql(): { name: string; sql: string }[] {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

export async function applyMigrations(db: SqlDatabase): Promise<string[]> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const { results } = await db
    .prepare("SELECT name FROM schema_migrations")
    .all<{ name: string }>();
  const done = new Set(results.map((r) => r.name));
  const applied: string[] = [];
  for (const m of loadMigrationSql()) {
    if (done.has(m.name)) continue;
    await db.exec(m.sql);
    await db
      .prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)")
      .bind(m.name, new Date().toISOString())
      .run();
    applied.push(m.name);
  }
  return applied;
}
