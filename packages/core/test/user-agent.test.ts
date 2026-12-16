import { expect, test } from "vitest";
import { hubUserAgent } from "../src/user-agent.js";

test("DWS requests identify the running build", () => {
  expect(hubUserAgent("0.1.1")).toBe("nudocs-hub/0.1.1");
  expect(hubUserAgent("0.1.1-rc.1")).toBe("nudocs-hub/0.1.1-rc.1");
  for (const label of ["", "local build", "bad\r\nheader", "a".repeat(65)]) {
    expect(hubUserAgent(label)).toBe("nudocs-hub/0.0.0-dev");
  }
});
