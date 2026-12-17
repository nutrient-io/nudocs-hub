// The parts of the negative-control runner (controls.ts) that decide what a Playwright run
// proved. Kept apart from the runner so they can be tested without browsers
// (test/controls-lib.test.ts).
//
// A run counts only when it completed: the child process ran and exited as Playwright does
// (0, or 1 when tests failed), was not killed by a signal, wrote a JSON report with no
// top-level errors (a webServer that never became ready is one), and reported tests in every
// project it was asked for. Anything else is an infrastructure failure and throws: it must not
// read as a moot row or as a control that broke its test.
//
// A switched test is credited only when it failed on one of its own breach assertions: the
// named checks that say a protection was crossed (`Breaches`, one pattern per test id, matched
// against the first line of the failure message). A timeout, an interruption, or a failure
// anywhere else in the test (browser setup, navigation, a fixture or precondition check), or a
// breach assertion on an element that was not found, says the control did not exercise its
// check, not that the layer was load-bearing. A gated row
// whose expected test has no breach pattern is a mistake in the runner and throws. Skipped
// entries are not results: a project whose tests were all skipped did not run.

export type Status = "passed" | "failed" | "error" | "skipped";
export interface Outcome {
  status: Status;
  message: string;
}
export type Result = Map<string, Outcome>;

export interface Row {
  name: string;
  env: Record<string, string>;
  expect: string[];
  projects: string[];
  grep?: string;
  info?: boolean;
  note?: string;
}

/** Per test id, the pattern of the assertions that mean its protection was crossed. */
export type Breaches = Record<string, RegExp>;

export interface Spawned {
  status: number | null;
  signal: string | null;
  error?: Error;
  stderr?: string;
}

interface JsonResult {
  status: string;
  error?: { message?: string };
  errors?: { message?: string }[];
}
interface JsonSuite {
  specs?: { title: string; tests: { projectName: string; results: JsonResult[] }[] }[];
  suites?: JsonSuite[];
}
interface JsonReport {
  suites?: JsonSuite[];
  errors?: { message?: string }[];
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const plain = (s: string | undefined) => (s ?? "").replace(ANSI, "");

/** Parse one Playwright JSON report into per-test outcomes, or throw if the run did not complete. */
export function readRun(
  label: string,
  spawned: Spawned,
  reportText: string | undefined,
  projects: string[],
): Result {
  const tail = () => plain(spawned.stderr).slice(-2000);
  if (spawned.error) throw new Error(`[${label}] could not run Playwright: ${spawned.error.message}`);
  if (spawned.signal) throw new Error(`[${label}] Playwright was killed by ${spawned.signal}: ${tail()}`);
  if (spawned.status !== 0 && spawned.status !== 1)
    throw new Error(`[${label}] Playwright exited ${spawned.status}: ${tail()}`);
  if (reportText === undefined) throw new Error(`[${label}] no JSON report: ${tail()}`);
  let json: JsonReport;
  try {
    json = JSON.parse(reportText) as JsonReport;
  } catch {
    throw new Error(`[${label}] the JSON report does not parse: ${tail()}`);
  }
  const top = (json.errors ?? []).map((e) => plain(e.message).split("\n")[0]);
  if (top.length)
    throw new Error(`[${label}] Playwright reported errors outside any test: ${top.join("; ")}`);

  const out: Result = new Map();
  const interrupted: string[] = [];
  const walk = (s: JsonSuite) => {
    for (const sp of s.specs ?? [])
      for (const t of sp.tests) {
        const key = `${t.projectName}|${sp.title.split(" ")[0]}`;
        const last = t.results[t.results.length - 1];
        const message = plain(last?.error?.message ?? last?.errors?.[0]?.message);
        let status: Status;
        if (!last || last.status === "skipped") status = "skipped";
        else if (last.status === "passed") status = "passed";
        else if (last.status === "failed") status = "failed";
        else status = "error"; // timedOut, interrupted
        if (last?.status === "interrupted") interrupted.push(key);
        out.set(key, { status, message });
      }
    for (const c of s.suites ?? []) walk(c);
  };
  for (const s of json.suites ?? []) walk(s);
  if (interrupted.length) throw new Error(`[${label}] the run was interrupted: ${interrupted.join(", ")}`);
  const ran = new Set([...out].filter(([, o]) => o.status !== "skipped").map(([k]) => k.split("|")[0]));
  const absent = projects.filter((p) => !ran.has(p));
  if (absent.length) throw new Error(`[${label}] no test results for project(s) ${absent.join(", ")}`);
  return out;
}

const firstLine = (m: string) => m.split("\n")[0] ?? "";

// A locator assertion whose element was not there reports Playwright's "<element(s) not found>"
// under the assertion's own message: the protection's state was never read, so it is not a breach.
const NOT_FOUND = /<element\(s\) not found>/;

/** True when the outcome is a failure on one of the test's own breach assertions. */
function breached(breaches: Breaches, id: string, o: Outcome | undefined): boolean {
  const pattern = breaches[id];
  return (
    o?.status === "failed" &&
    pattern !== undefined &&
    pattern.test(firstLine(o.message)) &&
    !NOT_FOUND.test(o.message)
  );
}

function whyNot(o: Outcome | undefined): string {
  if (!o) return "absent";
  if (o.status === "error") return /timeout/i.test(o.message) ? "timed out" : "error";
  return o.status;
}

export interface Judgement {
  newly: string[];
  missing: string[];
  moot: string[];
  verdict: string;
  bad: boolean;
}

/**
 * Compare a switched run with its baseline. An expected test that did not pass at baseline is
 * moot (it proves nothing either way); one absent from a completed baseline is a mistake in the
 * row and fails it, and so does one that failed somewhere other than its breach assertions.
 * A gated row whose every expected test was moot observed nothing and fails as unproven.
 * `newly` lists only breach failures, so the static load-bearing check uses the same rule.
 */
export function judgeRow(row: Row, base: Result, res: Result, breaches: Breaches): Judgement {
  if (!row.info)
    for (const id of row.expect)
      if (!breaches[id]) throw new Error(`row ${row.name}: no breach assertion for ${id}`);
  const newly: string[] = [];
  for (const [k, o] of res) {
    const id = k.split("|")[1] as string;
    if (base.get(k)?.status === "passed" && breached(breaches, id, o)) newly.push(k);
  }
  const missing: string[] = [];
  const elsewhere: string[] = [];
  const moot: string[] = [];
  let eligible = 0;
  for (const p of row.projects)
    for (const id of row.expect) {
      const k = `${p}|${id}`;
      const b = base.get(k);
      if (!b) {
        missing.push(`${k} (absent at baseline)`);
        continue;
      }
      if (b.status !== "passed") {
        moot.push(`${k} (baseline ${b.status})`);
        continue;
      }
      eligible++;
      const o = res.get(k);
      if (breached(breaches, id, o)) continue;
      if (o?.status === "failed") elsewhere.push(`${k} (failed on: ${firstLine(o.message).slice(0, 120)})`);
      else missing.push(`${k} (${whyNot(o)})`);
    }
  const problems: string[] = [];
  // A gated row none of whose expected tests passed at baseline observed nothing at all.
  if (row.expect.length > 0 && eligible === 0 && missing.length === 0)
    problems.push("unproven: every expected test was moot");
  if (missing.length) problems.push(`did not fail: ${missing.join(", ")}`);
  if (elsewhere.length) problems.push(`control did not exercise its check: ${elsewhere.join(", ")}`);
  let verdict = "OK";
  if (row.info) verdict = "info";
  else if (problems.length) verdict = `FAIL: ${problems.join("; ")}`;
  if (moot.length) verdict += ` [moot: ${moot.join("; ")}]`;
  return { newly, missing: [...missing, ...elsewhere], moot, verdict, bad: !row.info && problems.length > 0 };
}

/** Escape literal backslashes too, so a following pipe always stays in the cell. */
export const cell = (s: string) => s.replace(/[\\|]/g, (c) => `\\${c}`);

/**
 * Problems that make the report-only suite run unusable as a baseline: no file, not JSON,
 * errors outside any test, or a project with no executed (non-skipped) results. Test failures are not problems here;
 * the suite fails on purpose.
 */
export function suiteReportProblems(reportText: string | undefined, projects: string[]): string[] {
  try {
    readRun("isolation suite", { status: 1, signal: null }, reportText, projects);
    return [];
  } catch (e) {
    return [(e as Error).message];
  }
}
