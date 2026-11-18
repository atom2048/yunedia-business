import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import type { SqlDatabase, SqlStatement, SqlValue } from "./types";
import { toSqlValue } from "./types";

// Loaded via createRequire on purpose: Vite/Vitest's resolver does
// not recognise the (newer) node:sqlite builtin and tries to load it
// as a file. A runtime require defers resolution to Node itself.
const { DatabaseSync: DatabaseSyncCtor } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

/**
 * Adapter over Node's built-in SQLite (node:sqlite), used for local
 * development and the test suite.
 *
 * CONSTRAINT: this verifies the application logic and SQL against a
 * real SQLite engine through the same SqlDatabase interface and the
 * same migration files as D1. It is NOT a verification of production
 * D1 behaviour (D1 has its own limits and semantics); nothing here
 * has been deployed.
 */
export function sqliteDatabase(path = ":memory:"): { db: SqlDatabase; raw: DatabaseSync } {
  const raw = new DatabaseSyncCtor(path);
  raw.exec("PRAGMA foreign_keys = ON");

  const db: SqlDatabase = {
    prepare(sql: string): SqlStatement {
      const stmt = raw.prepare(sql);
      let params: SqlValue[] = [];
      const api: SqlStatement = {
        bind(...p: unknown[]) {
          params = p.map(toSqlValue);
          return api;
        },
        async run() {
          const r = stmt.run(...(params as never[]));
          return { changes: Number(r.changes) };
        },
        async all<T>() {
          const rows = stmt.all(...(params as never[])) as T[];
          return { results: rows };
        },
        async first<T>() {
          const row = stmt.get(...(params as never[])) as T | undefined;
          return row ?? null;
        },
      };
      return api;
    },
    async exec(sql: string) {
      raw.exec(sql);
    },
  };
  return { db, raw };
}
