import { defineConfig } from "vitest/config";

// Tests run the real application stack (Hono app + DAL) against a real
// SQLite database via Node's built-in node:sqlite, behind the same
// SqlDatabase interface the D1 adapter implements. See
// src/db/sqlite.ts and docs in tests/README notes in
// docs/business/IMPLEMENTATION_STATUS.md for the constraints of this
// substitution (it is NOT a production D1 verification).
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 20000,
    server: {
      deps: {
        // node:sqlite is a newer Node builtin that Vite's resolver
        // does not recognise yet; load it from Node at runtime.
        external: ["node:sqlite"],
      },
    },
  },
});
