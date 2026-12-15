import { describe, expect, it } from "vitest";
import { formatVersionAgent } from "./VersionsPanel";

describe("formatVersionAgent", () => {
  it("uses 'via' for plain agent names", () => {
    expect(formatVersionAgent("claude-code")).toBe(" via claude-code");
  });

  it("avoids duplicate 'via' when the agent label already includes 'via'", () => {
    expect(formatVersionAgent("MCP via Cloudflare Access")).toBe(" · MCP via Cloudflare Access");
    expect(formatVersionAgent("CLI via Cloudflare Access")).toBe(" · CLI via Cloudflare Access");
  });
});
