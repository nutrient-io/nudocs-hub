import { availableParallelism } from "node:os";
import { defineConfig, devices } from "@playwright/test";
import { APP_ORIGIN } from "./e2e/env";

// The hub runs once for the whole suite (e2e/globalSetup.ts builds the app, creates a throwaway
// database and starts the hub with node; its returned function stops it and drops the database).
// Tests use fresh people with unique addresses, so they do not depend on each other.
// Both Chromium and Firefox enforce Cross-Origin-Opener-Policy under Playwright 1.65.1 (the
// legacy Playwright 1.49.1 Firefox COOP pref workaround was removed; see docs/ARCHITECTURE.md).

// Custom hubs have separate ports per worker, even when both projects run together.
const parsedWorkers = Number(process.env.E2E_WORKERS);
const workers =
  Number.isInteger(parsedWorkers) && parsedWorkers >= 1
    ? parsedWorkers
    : Math.min(availableParallelism(), process.env.CI ? 2 : 4);

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts", // e2e/*.test.ts are vitest unit tests
  globalSetup: "./e2e/globalSetup.ts",
  fullyParallel: false,
  workers,
  retries: 0, // a flake is reported, never retried away
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL: APP_ORIGIN,
    viewport: { width: 1280, height: 800 },
    // Off: a trace would store response bodies, including the one-time agent token.
    trace: "off",
    screenshot: "off",
  },
  projects: [
    // CI installs individual browser binaries. Run the phone checks with E2E_IPHONE=1.
    ...(process.env.E2E_IPHONE === "1"
      ? [
          {
            name: "iphone",
            testMatch: "**/mobile-links.spec.ts",
            use: { ...devices["iPhone 15"], browserName: "webkit" as const },
          },
        ]
      : []),
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
});
