import { describe, expect, it } from "vitest";
import { formatAppVersion, getUserInitials } from "./AccountMenu";

describe("getUserInitials", () => {
  it("extracts initials from multi-word names, dotted names, single words, and emails", () => {
    expect(getUserInitials("Alex D. Rivera", "alex@example.com")).toBe("AR");
    expect(getUserInitials("Alex Rivera", "alex@example.com")).toBe("AR");
    expect(getUserInitials("alex.rivera", "alex.rivera@example.com")).toBe("AR");
    expect(getUserInitials("alice.9a3b12", "alice.9a3b12@example.com")).toBe("AL");
    expect(getUserInitials("", "jane.doe@example.com")).toBe("JD");
    expect(getUserInitials("", "sam@example.com")).toBe("SA");
    expect(getUserInitials("", "")).toBe("");
  });
});

describe("formatAppVersion", () => {
  it("formats SemVer releases with short commit SHAs without duplicating leading v", () => {
    expect(formatAppVersion("0.1.0", "abc1234")).toBe("v0.1.0 (abc1234)");
    expect(formatAppVersion("v0.1.0", "ABC1234567890ABCDEF")).toBe("v0.1.0 (abc1234)");
    expect(formatAppVersion("0.1.0-dev", "1fe16e97")).toBe("v0.1.0-dev (1fe16e9)");
    expect(formatAppVersion("0.2.0-rc.1", "dev")).toBe("v0.2.0-rc.1");
    expect(formatAppVersion("0.1.0", "unknown")).toBe("v0.1.0");
  });

  it("formats local development defaults cleanly and returns null when metadata is absent", () => {
    expect(formatAppVersion("0.0.0-dev", "dev")).toBe("dev");
    expect(formatAppVersion("0.0.0-dev", "unknown")).toBe("dev");
    expect(formatAppVersion("0.0.0-dev", "abc1234")).toBe("dev (abc1234)");
    expect(formatAppVersion(undefined, "abc1234")).toBe("dev (abc1234)");
    expect(formatAppVersion("custom-build", "abc1234")).toBe("custom-build (abc1234)");
    expect(formatAppVersion(undefined, undefined)).toBeNull();
    expect(formatAppVersion("  ", " ")).toBeNull();
  });
});
