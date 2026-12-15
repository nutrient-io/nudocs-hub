import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each test file creates and drops its own database against a single Docker Postgres instance
    // (default max_connections = 100). Cap parallel workers so high-core machines do not
    // oversubscribe Postgres and stall short-lease renewal tests.
    maxWorkers: 6,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
