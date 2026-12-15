import { describe, expect, it } from "vitest";
import { viewerInitials } from "./PresenceBar";

describe("PresenceBar viewerInitials", () => {
  it("extracts two-letter initials from full name or single word or email", () => {
    expect(viewerInitials("Alex Rivera", "alex@example.com")).toBe("AR");
    expect(viewerInitials("Samira", "samira@example.com")).toBe("SA");
    expect(viewerInitials("", "dev@example.com")).toBe("DE");
  });
});
