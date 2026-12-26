// Checks that the report-only isolation suite run left a usable report: the file exists,
// parses, has no errors outside a test, and has results for every project it should cover. The suite's own
// test failures are not checked; it fails on purpose. Used by CI
// (.github/workflows/sandbox-controls.yml).
//
//   node --import tsx scripts/check-report.ts test-results/results.json
//   node --import tsx scripts/check-report.ts test-results/results.json chromium chromium-proxy
import { existsSync, readFileSync } from "node:fs";
import { suiteReportProblems } from "./controls-lib.js";

const ALL = ["chromium", "chromium-proxy", "firefox", "webkit"];
const named = process.argv.slice(3);
const unknown = named.filter((p) => !ALL.includes(p));
if (unknown.length) throw new Error(`unknown project(s) ${unknown.join(", ")}`);
const PROJECTS = named.length ? named : ALL;
const file = process.argv[2] ?? "test-results/results.json";
const problems = suiteReportProblems(existsSync(file) ? readFileSync(file, "utf8") : undefined, PROJECTS);
if (problems.length) {
  for (const p of problems)
    console.log(
      `::error title=Isolation suite report unusable::${p.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`,
    );
  process.exit(1);
}
console.log(`${file}: usable (results for ${PROJECTS.join(", ")}, no errors outside a test)`);
