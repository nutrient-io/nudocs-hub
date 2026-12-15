// Builds the web app and starts the suite's hub (hubProcess.ts: a throwaway database, a
// temporary blob root, the hub started with node directly so the recorded PID is the server
// itself). The returned function is Playwright's global teardown: it stops exactly that PID,
// drops the database and removes the blob root.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FullConfig } from "@playwright/test";
import {
  APP_ORIGIN,
  allowedHost,
  CONTENT_ORIGIN_TEMPLATE,
  PORT,
  STATEFUL_EMAIL_DOMAINS,
  workerHubBase,
} from "./env";
import { startHubProcess } from "./hubProcess";

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, "..");

export default async function globalSetup({ workers }: FullConfig) {
  // Validate the full port range before building the app or starting any hubs.
  for (let slot = 1; slot < workers; slot++) workerHubBase(PORT, slot);

  // 1. Build the app the hub will serve (apps/web/dist).
  const vite = join(webDir, "node_modules", "vite", "bin", "vite.js");
  const build = spawnSync(process.execPath, [vite, "build", "--logLevel", "warn"], {
    cwd: webDir,
    stdio: "inherit",
  });
  if (build.status !== 0) throw new Error(`vite build failed (${build.status})`);

  // The run-wide request log (fixtures.ts appends every browser request's origin per test).
  const requestLog = join(webDir, "test-results", "requests.log");
  rmSync(requestLog, { force: true });

  // 2. The hub, on a throwaway database. Only what it needs is passed: in particular no
  //    DWS_API_KEY, so cloud conversions are disabled.
  //    Email domains: nutrient.io, and the three of stateful.spec.ts's proof (env.ts); nutrient.io
  //    first, so the refusal messages other specs read still begin with it.
  const hub = await startHubProcess({
    port: PORT,
    env: {
      APP_ORIGIN,
      CONTENT_ORIGIN_TEMPLATE,
      ALLOWED_EMAIL_DOMAINS: ["nutrient.io", ...STATEFUL_EMAIL_DOMAINS].join(","),
    },
  });

  return async () => {
    await hub.stop();
    const out = join(webDir, "test-results");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "hub.log"), hub.log.join(""));
    // Flow 9, for the whole run: no browser request in any test left the hub's two sites.
    if (existsSync(requestLog)) {
      const origins = readFileSync(requestLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t")[2] ?? "");
      const outside = [...new Set(origins.filter((o) => !allowedHost(o)))];
      if (outside.length > 0)
        throw new Error(`browser requests left the hub during the run: ${outside.join(", ")}`);
    }
  };
}
