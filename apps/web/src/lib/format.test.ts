import { describe, expect, it } from "vitest";
import { formatRelativeTime } from "./format";

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-12-03T12:00:00.000Z");

  it("returns null for empty or invalid input", () => {
    expect(formatRelativeTime(null, now)).toBeNull();
    expect(formatRelativeTime(undefined, now)).toBeNull();
    expect(formatRelativeTime("not-a-date", now)).toBeNull();
  });

  it("formats recent timestamps as just now, minutes ago, hours ago, and days ago", () => {
    expect(formatRelativeTime("2026-12-03T11:59:30.000Z", now)?.relative).toBe("just now");
    expect(formatRelativeTime("2026-12-03T12:00:20.000Z", now)?.relative).toBe("just now");
    expect(formatRelativeTime("2026-12-03T11:55:00.000Z", now)?.relative).toBe("5m ago");
    expect(formatRelativeTime("2026-12-03T10:00:00.000Z", now)?.relative).toBe("2h ago");
    expect(formatRelativeTime("2026-11-30T12:00:00.000Z", now)?.relative).toBe("3d ago");
  });

  it("formats timestamps older than 7 days as short date and includes exact tooltip", () => {
    const sameYear = formatRelativeTime("2026-11-10T12:00:00.000Z", now);
    expect(sameYear?.relative).toContain("10");
    expect(sameYear?.exact.length).toBeGreaterThan(10);

    const priorYear = formatRelativeTime("2025-06-15T12:00:00.000Z", now);
    expect(priorYear?.relative).toContain("2025");
    expect(priorYear?.exact).toContain("2025");
  });
});
