#!/usr/bin/env node
// Verifies OSS repository hygiene invariants in CI:
// 1. No proprietary @baseline-ui/* imports in apps/ or packages/.
// 2. No client-side WASM @nutrient-sdk/document-authoring dependencies or routes.
// 3. No UI-less Stage 2 enterprise retention module imports in public OSS core.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const ROOT = process.cwd();
const SCAN_DIRS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "drizzle", "test-results", "playwright-report"]);
const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".css", ".html", ".go"]);

const RULES = [
  {
    name: "no-baseline-ui-import",
    pattern: /from\s+["']@baseline-ui\/|import\s+["']@baseline-ui\/|"@baseline-ui\//,
    allowFiles: new Set(["apps/web/vite.config.ts"]),
  },
  {
    name: "no-document-authoring",
    pattern: /@nutrient-sdk\/document-authoring|DOCAUTH_LICENSE_KEY/,
    allowFiles: new Set(["apps/web/vite.config.ts"]),
  },
  {
    name: "no-viewer-import",
    pattern: /@nutrient-sdk\/viewer\b/i,
    allowFiles: new Set(),
  },
  {
    name: "no-docx-edit-locks",
    pattern: /docx_edit_locks/,
    allowFiles: new Set(["packages/core/src/db/client.ts", "packages/core/test/cli.test.ts"]),
  },
  {
    name: "no-enterprise-retention",
    pattern: /org_retention_policies|orgRetentionPolicies|\/api\/org\/retention|\/api\/org\/audit-export/,
    allowFiles: new Set([]),
  },
];

const violations = [];

// Reject direct, optional, aliased and transitive SDK dependencies before pnpm runs.
// The lockfile covers resolutions, including packages absent on the CI platform.
const manifests = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
for (const dir of SCAN_DIRS) {
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry, "package.json");
    if (existsSync(file)) manifests.push(file);
  }
}
for (const file of manifests) {
  if (/@(?:nutrient-sdk|baseline-ui)\//i.test(readFileSync(file, "utf8"))) {
    violations.push(`${file}: commercial SDK dependency in the OSS workspace`);
  }
}
if (process.argv.includes("--installed")) {
  const store = join(ROOT, "node_modules", ".pnpm");
  if (!existsSync(store)) {
    violations.push("No installed pnpm workspace to inspect");
  } else {
    for (const entry of readdirSync(store)) {
      if (/^@(nutrient-sdk|baseline-ui)\+/i.test(entry)) {
        violations.push(`Installed commercial dependency: ${entry}`);
      }
    }
  }
}

// Canonical bytes at https://www.apache.org/licenses/LICENSE-2.0.txt. Attribution belongs in NOTICE.
const apacheLicenseSha256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";
if (createHash("sha256").update(readFileSync(join(ROOT, "LICENSE"))).digest("hex") !== apacheLicenseSha256) {
  violations.push("LICENSE differs from the Apache Software Foundation's Apache-2.0 text");
}

// An inherited API key must not turn on background conversions in the local demo.
const localCompose = readFileSync(join(ROOT, "docker-compose.local.yml"), "utf8");
const localDefault = "DWS_RENDITIONS: ${DWS_RENDITIONS:-0}";
if (!localCompose.split(/\r?\n/).some((line) => line.trim() === localDefault)) {
  violations.push(`docker-compose.local.yml must contain ${localDefault}`);
}

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (!SCAN_EXTS.has(extname(entry))) continue;
    const rel = relative(ROOT, full).replaceAll("\\", "/");
    const text = readFileSync(full, "utf8");
    const lines = text.split("\n");
    for (const rule of RULES) {
      if (rule.allowFiles.has(rel)) continue;
      for (let i = 0; i < lines.length; i++) {
        if (rule.pattern.test(lines[i])) {
          violations.push(`${rel}:${i + 1} [${rule.name}] ${lines[i].trim()}`);
        }
      }
    }
  }
}

for (const dir of SCAN_DIRS) {
  walk(join(ROOT, dir));
}

if (violations.length > 0) {
  console.error("OSS hygiene check failed:");
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log("OSS hygiene check passed (zero forbidden imports or modules).");
