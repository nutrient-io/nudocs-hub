import { describe, expect, it } from "vitest";
import { BRIDGE_BREACHES, BRIDGE_ROWS } from "../scripts/controls-bridge.js";
import { judgeRow, type Result, type Row } from "../scripts/controls-lib.js";

// Review round 1, F4: a relay control is credited only on its own named assertion. Each
// row's switch breaks one check; the first line of the assertion that check's failure reports
// is below, as e2e/bridge.spec.ts writes it. A row must be credited on its own line and on no
// other row's.
const OWN: Record<string, string> = {
  SANDBOX_APP_NO_SOURCE_CHECK:
    "Error: the app page must not pass on a call from a window that is not its shim",
  SANDBOX_APP_NO_NONCE_CHECK: "Error: the app page must not pass on a call behind a wrong nonce",
  SANDBOX_SHIM_NO_DOWN_SOURCE_CHECK:
    "Error: the shim must not pass on a result from a window that is not the app page",
  SANDBOX_SHIM_NO_NONCE_CHECK: "Error: the shim must not pass on a result behind a wrong nonce",
  SANDBOX_SHIM_NO_UP_SOURCE_CHECK:
    "Error: the shim must not pass on a message from a frame inside the artifact",
  SANDBOX_APP_NO_VERSION_CHECK: "Error: a mount whose shim whose ready says bridge: 1 must have no bridge",
  SANDBOX_KEEP_FRAGMENT: "Error: the artifact's base address must not hold the nonce",
  SANDBOX_SHIM_NO_TYPE_CHECK: "Error: the shim must not pass on a message that is not a string",
  SANDBOX_SHIM_NO_LENGTH_CHECK: "Error: the shim must not pass on a message over its cap",
  HUB_NO_CAP_CHECK: "Error: the hub must store nothing for a page whose item has no approval",
  HUB_NO_SIZE_LIMIT: "Error: the hub must refuse a body over its limit",
  HUB_NO_RATE_LIMIT: "Error: the fourth call must be rate_limited",
};

const rowNamed = (name: string) => BRIDGE_ROWS.find((r) => r.name === name) as Row;
/** Every expected test of the row passed at baseline, in every project of the row. */
const baseline = (row: Row): Result =>
  new Map(
    row.projects.flatMap((p) =>
      row.expect.map((id) => [`${p}|${id}`, { status: "passed", message: "" }] as const),
    ),
  );
/** The switched run: every expected test of the row failed with this first line. */
const failedWith = (row: Row, message: string): Result =>
  new Map(
    row.projects.flatMap((p) =>
      row.expect.map(
        (id) => [`${p}|${id}`, { status: "failed", message: `${message}\n\nexpect(received)…` }] as const,
      ),
    ),
  );
const judge = (row: Row, message: string) =>
  judgeRow(row, baseline(row), failedWith(row, message), BRIDGE_BREACHES);

describe("the relay's control rows", () => {
  it("every row has its own assertion line here, and every expected test a breach pattern", () => {
    expect(Object.keys(OWN).sort()).toEqual(BRIDGE_ROWS.map((r) => r.name).sort());
    for (const r of BRIDGE_ROWS)
      for (const id of r.expect) expect(BRIDGE_BREACHES[id], `${r.name} ${id}`).toBeDefined();
  });
  it("each row is credited on its own assertion", () => {
    for (const r of BRIDGE_ROWS) expect(judge(r, OWN[r.name] as string).verdict, r.name).toBe("OK");
  });
  it("the string row is not credited on the cap assertion, nor the cap row on the string assertion", () => {
    const type = rowNamed("SANDBOX_SHIM_NO_TYPE_CHECK");
    const cap = rowNamed("SANDBOX_SHIM_NO_LENGTH_CHECK");
    expect(judge(type, OWN.SANDBOX_SHIM_NO_LENGTH_CHECK as string).bad).toBe(true);
    expect(judge(cap, OWN.SANDBOX_SHIM_NO_TYPE_CHECK as string).bad).toBe(true);
  });
  it("no row is credited on another row's assertion", () => {
    for (const r of BRIDGE_ROWS)
      for (const [other, line] of Object.entries(OWN))
        if (other !== r.name) expect(judge(r, line).bad, `${r.name} on ${other}'s assertion`).toBe(true);
  });
  it("no row is credited on a fixture assertion or a timeout", () => {
    for (const r of BRIDGE_ROWS) {
      expect(judge(r, "Error: fixture: the relay serves a call").bad, r.name).toBe(true);
      const timedOut: Result = new Map(
        r.projects.flatMap((p) =>
          r.expect.map(
            (id) =>
              [`${p}|${id}`, { status: "error", message: "Test timeout of 45000ms exceeded." }] as const,
          ),
        ),
      );
      expect(judgeRow(r, baseline(r), timedOut, BRIDGE_BREACHES).bad, r.name).toBe(true);
    }
  });
});
