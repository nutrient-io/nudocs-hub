// Unit test (vitest) for the browser suite's port choice; Playwright runs only e2e/*.spec.ts.
import { describe, expect, it } from "vitest";
import { portBaseFrom, workerHubBase } from "./env";

describe("portBaseFrom (E2E_PORT_BASE)", () => {
  it("defaults to 4500 only when the variable is unset", () => {
    expect(portBaseFrom(undefined)).toBe(4500);
    expect(portBaseFrom("4510")).toBe(4510);
  });

  it("refuses an explicitly empty value instead of falling back to the shared default", () => {
    expect(() => portBaseFrom("")).toThrow(/E2E_PORT_BASE must be a whole number/);
    expect(() => portBaseFrom("  ")).toThrow(/E2E_PORT_BASE must be a whole number/);
  });

  it("refuses a base that puts any hub on a port fetch and browsers block, naming that port", () => {
    expect(() => portBaseFrom("6000")).toThrow(/the suite's hub on port 6000/);
    expect(portBaseFrom("5998")).toBe(5998); // 6000 is no longer used by a dedicated PDF hub.
    expect(() => portBaseFrom("10071")).toThrow(/bridge-ai\.spec\.ts's hub on port 10080/);
    expect(() => portBaseFrom("5991")).toThrow(/bridge-ai\.spec\.ts's hub on port 6000/);
    expect(() => portBaseFrom("5990")).toThrow(/bridge-connector\.spec\.ts's hub on port 6000/);
    expect(portBaseFrom("5999")).toBe(5999); // 5999, 6008 and 6009: none blocked
  });

  it("keeps every hub port below the default ephemeral ranges, where the fake providers listen", () => {
    expect(portBaseFrom("32757")).toBe(32757);
    expect(() => portBaseFrom("32758")).toThrow(/from 1024 to 32757/);
    expect(() => portBaseFrom("50000")).toThrow(/from 1024 to 32757/);
  });
});

describe("workerHubBase", () => {
  it("keeps dedicated hubs in disjoint port ranges", () => {
    expect(workerHubBase(4500, 0)).toBe(4500);
    expect(workerHubBase(4500, 1)).toBe(4510);
    expect(workerHubBase(4500, 3)).toBe(4530);
  });

  it("checks blocked ports and the ephemeral range in later slots", () => {
    expect(() => workerHubBase(5981, 1)).toThrow(/port 6000 in worker slot 1/);
    expect(() => workerHubBase(32748, 1)).toThrow(/leaves no hub ports for worker slot 1/);
  });
});
