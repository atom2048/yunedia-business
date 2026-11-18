import type { SqlDatabase, SqlStatement } from "./types";
import { toSqlValue } from "./types";

/** Adapter over a real Cloudflare D1 binding. */
export function d1Database(db: D1Database): SqlDatabase {
  return {
    prepare(sql: string): SqlStatement {
      const make = (stmt: D1PreparedStatement): SqlStatement => ({
        bind(...params: unknown[]) {
          return make(stmt.bind(...params.map(toSqlValue)));
        },
        async run() {
          const r = await stmt.run();
          return { changes: r.meta?.changes ?? 0 };
        },
        async all<T>() {
          const r = await stmt.all<Record<string, unknown>>();
          return { results: r.results as T[] };
        },
        async first<T>() {
          return (await stmt.first<Record<string, unknown>>()) as T | null;
        },
      });
      return make(db.prepare(sql));
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
  };
}
