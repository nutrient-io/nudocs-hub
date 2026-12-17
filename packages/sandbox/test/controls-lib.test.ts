import { describe, expect, it } from "vitest";
import {
  type Breaches,
  cell,
  judgeRow,
  type Result,
  type Row,
  readRun,
  suiteReportProblems,
} from "../scripts/controls-lib.js";

// The breach assertions these tests use; the runner's real map is in scripts/controls.ts.
const B: Breaches = {
  T9: /no shim for signed-out user|signed-out user must be denied/,
  T10: /revoked access must be re-checked on return/,
  T12: /COOP must sever/,
  S1: /S1: attacker HTTP listener must receive nothing/,
};

const ok = { status: 1, signal: null };
type T = { title: string; project: string; status: string; message?: string };
const report = (tests: T[], errors: { message: string }[] = []) =>
  JSON.stringify({
    errors,
    suites: [
      {
        specs: tests.map((t) => ({
          title: t.title,
          tests: [
            {
              projectName: t.project,
              results: [{ status: t.status, error: t.message ? { message: t.message } : undefined }],
            },
          ],
        })),
      },
    ],
  });
const row = (over: Partial<Row> = {}): Row => ({
  name: "X",
  env: {},
  expect: ["T12"],
  projects: ["chromium"],
  ...over,
});
const res = (entries: [string, string, string?][]): Result =>
  new Map(entries.map(([k, status, message]) => [k, { status, message: message ?? "" }] as const)) as Result;

describe("readRun: only a completed run counts", () => {
  it("throws on a report with a top-level error and no tests (webServer never ready)", () => {
    const text = report([], [{ message: "Error: Timed out waiting 30000ms from config.webServer." }]);
    expect(() => readRun("baseline", ok, text, ["chromium"])).toThrow(/errors outside any test/);
  });

  it("throws when the child could not be spawned or was killed", () => {
    const text = report([{ title: "T12 x", project: "chromium", status: "passed" }]);
    expect(() =>
      readRun("b", { status: null, signal: null, error: new Error("ENOENT") }, text, ["chromium"]),
    ).toThrow(/could not run Playwright/);
    expect(() => readRun("b", { status: null, signal: "SIGKILL" }, text, ["chromium"])).toThrow(
      /killed by SIGKILL/,
    );
  });

  it("throws when a project it asked for has no results", () => {
    const text = report([{ title: "T10 x", project: "chromium", status: "passed" }]);
    expect(() => readRun("b", ok, text, ["chromium", "webkit"])).toThrow(
      /no test results for project\(s\) webkit/,
    );
  });

  it("throws on an interrupted test", () => {
    const text = report([{ title: "T10 x", project: "chromium", status: "interrupted" }]);
    expect(() => readRun("b", ok, text, ["chromium"])).toThrow(/interrupted/);
  });

  it("reads a timeout as an error, not as a failure, and strips colour codes", () => {
    const esc = String.fromCharCode(27);
    const text = report([
      {
        title: "T10 back",
        project: "chromium",
        status: "timedOut",
        message: `${esc}[31mTest timeout${esc}[39m`,
      },
      { title: "T12 coop", project: "chromium", status: "failed", message: "Error: boom" },
    ]);
    const r = readRun("b", ok, text, ["chromium"]);
    expect(r.get("chromium|T10")).toEqual({ status: "error", message: "Test timeout" });
    expect(r.get("chromium|T12")?.status).toBe("failed");
  });
});

describe("judgeRow: what a switched run is credited with", () => {
  it("does not credit a switched timeout after a passing baseline", () => {
    const run = (status: string, message?: string) =>
      readRun("r", ok, report([{ title: "T10 back", project: "chromium", status, message }]), ["chromium"]);
    const j = judgeRow(
      row({ expect: ["T10"] }),
      run("passed"),
      run("timedOut", "Test timeout of 45000ms exceeded."),
      B,
    );
    expect(j.bad).toBe(true);
    expect(j.newly).toEqual([]);
    expect(j.verdict).toBe("FAIL: did not fail: chromium|T10 (timed out)");
  });

  it("credits only the test's breach assertion", () => {
    const r = row();
    const base = res([["chromium|T12", "passed"]]);
    const header = judgeRow(
      r,
      base,
      res([["chromium|T12", "failed", 'Expected: "same-origin" Received: null']]),
      B,
    );
    expect(header.bad).toBe(true);
    expect(header.verdict).toMatch(/control did not exercise its check/);
    const opener = judgeRow(
      r,
      base,
      res([["chromium|T12", "failed", "Error: COOP must sever the opener"]]),
      B,
    );
    expect(opener.bad).toBe(false);
    expect(opener.newly).toEqual(["chromium|T12"]);
  });

  it("fails a row whose expected test is absent from a completed baseline", () => {
    const j = judgeRow(row(), res([["chromium|T11", "passed"]]), res([["chromium|T11", "passed"]]), B);
    expect(j.bad).toBe(true);
    expect(j.verdict).toBe("FAIL: did not fail: chromium|T12 (absent at baseline)");
  });

  it("keeps a test that failed at baseline moot in an info row", () => {
    const j = judgeRow(
      row({ info: true }),
      res([["chromium|T12", "failed"]]),
      res([["chromium|T12", "failed"]]),
      B,
    );
    expect(j.bad).toBe(false);
    expect(j.verdict).toBe("info [moot: chromium|T12 (baseline failed)]");
  });
});

describe("judgeRow: a failure that is not the breach does not count (fix-infra, finding 6)", () => {
  const access = row({ name: "HUB_NO_ACCESS_CHECK", expect: ["T9", "T10"] });
  const base = res([
    ["chromium|T9", "passed"],
    ["chromium|T10", "passed"],
  ]);

  it("does not credit a browser closed during setup as a broken access check", () => {
    const closed = "Error: browserContext.newPage: Target page, context or browser has been closed";
    const j = judgeRow(
      access,
      base,
      res([
        ["chromium|T9", "failed", closed],
        ["chromium|T10", "failed", closed],
      ]),
      B,
    );
    expect(j.bad).toBe(true);
    expect(j.newly).toEqual([]);
    expect(j.verdict).toMatch(
      /control did not exercise its check: chromium\|T9 \(failed on: Error: browserContext/,
    );
  });

  it("credits both when each fails on its own breach assertion", () => {
    const j = judgeRow(
      access,
      base,
      res([
        ["chromium|T9", "failed", "Error: no shim for signed-out user\n\nexpect(received).toBeFalsy()"],
        ["chromium|T10", "failed", "Error: revoked access must be re-checked on return"],
      ]),
      B,
    );
    expect(j.bad).toBe(false);
    expect(j.newly).toEqual(["chromium|T9", "chromium|T10"]);
  });

  it("matches the first line of the message only", () => {
    const quoted =
      'Error: expect(received).toEqual(expected)\nReceived: "revoked access must be re-checked on return"';
    const j = judgeRow(
      row({ expect: ["T10"] }),
      res([["chromium|T10", "passed"]]),
      res([["chromium|T10", "failed", quoted]]),
      B,
    );
    expect(j.bad).toBe(true);
  });

  it("leaves a static test that failed in its setup out of the newly failed list", () => {
    const info = row({ name: "STATIC_NO_SANITISER", expect: [], info: true });
    const j = judgeRow(
      info,
      res([["webkit|S1", "passed"]]),
      res([["webkit|S1", "failed", "Error: expect(received).toBe(expected) // Object.is equality"]]),
      B,
    );
    expect(j.newly).toEqual([]);
    const k = judgeRow(
      info,
      res([["webkit|S1", "passed"]]),
      res([["webkit|S1", "failed", "Error: S1: attacker HTTP listener must receive nothing"]]),
      B,
    );
    expect(k.newly).toEqual(["webkit|S1"]);
  });

  it("refuses a gated row that expects a test with no breach assertion", () => {
    expect(() =>
      judgeRow(
        row({ expect: ["T6"] }),
        res([["chromium|T6", "passed"]]),
        res([["chromium|T6", "failed", "x"]]),
        B,
      ),
    ).toThrow(/no breach assertion for T6/);
  });
});

describe("judgeRow: a gated row with nothing to observe proves nothing (fix-infra, review round 1)", () => {
  it("fails a gated row whose every expected test was moot", () => {
    const j = judgeRow(
      row({ name: "SANDBOX_NO_SOURCE_CHECK", expect: ["T12"] }),
      res([["chromium|T12", "failed", "Error: Timed out 5000ms waiting for expect(locator)"]]),
      res([["chromium|T12", "failed", "Error: Timed out 5000ms waiting for expect(locator)"]]),
      B,
    );
    expect(j.bad).toBe(true);
    expect(j.verdict).toMatch(/^FAIL: unproven: every expected test was moot/);
  });

  it("keeps a row with one moot project and one credited project OK", () => {
    const j = judgeRow(
      row({ expect: ["T12"], projects: ["chromium", "webkit"] }),
      res([
        ["chromium|T12", "passed"],
        ["webkit|T12", "failed", "x"],
      ]),
      res([
        ["chromium|T12", "failed", "Error: COOP must sever the cross-site opener"],
        ["webkit|T12", "failed", "x"],
      ]),
      B,
    );
    expect(j.bad).toBe(false);
    expect(j.verdict).toBe("OK [moot: webkit|T12 (baseline failed)]");
  });
});

describe("readRun: skipped entries are not results (fix-infra, finding 6)", () => {
  it("throws when a project it asked for has only skipped tests", () => {
    const text = report([
      { title: "T10 x", project: "chromium", status: "passed" },
      { title: "G3c x", project: "webkit", status: "skipped" },
    ]);
    expect(() => readRun("b", ok, text, ["chromium", "webkit"])).toThrow(
      /no test results for project\(s\) webkit/,
    );
    expect(suiteReportProblems(text, ["chromium", "webkit"])).toEqual([
      expect.stringMatching(/no test results for project\(s\) webkit/),
    ]);
  });
});

describe("table cells", () => {
  it("preserves literal backslashes next to a pipe", () => {
    expect(cell("left\\|right")).toBe("left\\\\\\|right");
  });

  it("escapes pipes so a moot key stays in its cell", () => {
    const line = `| ${["X", "OK [moot: chromium|T12 (baseline failed)]"].map(cell).join(" | ")} |`;
    expect(line.split(/(?<!\\)\|/).length - 2).toBe(2);
  });
});

describe("judgeRow: an element that was not there is not a breach (R8)", () => {
  const access = row({ name: "HUB_NO_ACCESS_CHECK", expect: ["T10"] });
  const base = res([["chromium|T10", "passed"]]);
  // What Playwright 1.49.1 wrote for T10's second read of #access at 4f0049d when the element
  // was gone by then (colour codes and the call log left out): the breach message on its first
  // line, though the denial was never read.
  const gone = [
    "Error: revoked access must be re-checked on return",
    "",
    "Timed out 5000ms waiting for expect(locator).toHaveText(expected)",
    "",
    "Locator: locator('#access')",
    'Expected string: "access: DENIED"',
    "Received: <element(s) not found>",
  ].join("\n");

  it("does not credit a breach message whose locator found no element", () => {
    const j = judgeRow(access, base, res([["chromium|T10", "failed", gone]]), B);
    expect(j.newly, "an element not found is not a breach").toEqual([]);
    expect(j.bad).toBe(true);
    expect(j.verdict).toMatch(/control did not exercise its check: chromium\|T10/);
  });

  it("credits the breach message on a value that was read", () => {
    const read = [
      "Error: revoked access must be re-checked on return",
      "",
      "expect(received).toBe(expected) // Object.is equality",
      "",
      'Expected: "access: DENIED"',
      'Received: "access: granted"',
    ].join("\n");
    const j = judgeRow(access, base, res([["chromium|T10", "failed", read]]), B);
    expect(j.newly).toEqual(["chromium|T10"]);
    expect(j.bad).toBe(false);
  });
});

describe("suiteReportProblems: is the report-only run usable as a baseline", () => {
  const all = ["chromium", "firefox"];
  it("reports a missing file and a top-level error", () => {
    expect(suiteReportProblems(undefined, all)).toEqual([expect.stringMatching(/no JSON report/)]);
    expect(suiteReportProblems(report([], [{ message: "webServer exited early" }]), all)).toEqual([
      expect.stringMatching(/errors outside any test: webServer exited early/),
    ]);
  });

  it("accepts a report whose tests fail, as the suite does on purpose", () => {
    const text = report([
      { title: "G1b x", project: "chromium", status: "failed", message: "leak" },
      { title: "S1 y", project: "firefox", status: "passed" },
    ]);
    expect(suiteReportProblems(text, all)).toEqual([]);
  });
});
