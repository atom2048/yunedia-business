// Minimal SQL abstraction shared by the D1 adapter (production
// target) and the node:sqlite adapter (local development and tests).
// The DAL only ever talks to this interface, so tenant enforcement is
// identical regardless of the backing engine.

export interface SqlRunResult {
  changes: number;
}

export interface SqlStatement {
  bind(...params: unknown[]): SqlStatement;
  run(): Promise<SqlRunResult>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  all<T = any>(): Promise<{ results: T[] }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  first<T = any>(): Promise<T | null>;
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  /** Execute one or more statements without parameters (migrations). */
  exec(sql: string): Promise<void>;
}

/** Values must be bindable by both D1 and SQLite. */
export type SqlValue = string | number | null;

export function toSqlValue(v: unknown): SqlValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" || typeof v === "number") return v;
  throw new Error(`Cannot bind value of type ${typeof v}`);
}
