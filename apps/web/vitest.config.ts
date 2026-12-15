import { defineConfig } from "vitest/config";

// Unit tests only (pure logic, node environment). The browser suite is Playwright (e2e/*.spec.ts);
// e2e/env.test.ts is a unit test of its port choice.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "e2e/**/*.test.ts"],
    environment: "node",
  },
});
