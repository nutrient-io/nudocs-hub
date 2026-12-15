import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../../api/types";
import { activityQueryViews, filterActivityEvents } from "./ActivityPanel";

function mkEvent(overrides: Partial<AuditEvent>): AuditEvent {
  return {
    id: "1",
    at: "2026-12-07T00:00:00.000Z",
    actor: { name: "Alice", email: "alice@nutrient.io" },
    agent: null,
    action: "item.open",
    outcome: "allowed",
    reason: null,
    version_id: "ver_1",
    detail: {},
    ...overrides,
  };
}

describe("ActivityPanel 3-state filter helpers", () => {
  it("maps Changes and Opens to views=hide and Full audit to views=show", () => {
    expect(activityQueryViews("changes")).toBe("hide");
    expect(activityQueryViews("opens")).toBe("hide");
    expect(activityQueryViews("full")).toBe("show");
  });

  it("filters routine allowed item.open rows only in Changes mode while keeping denials and mutations", () => {
    const events: AuditEvent[] = [
      mkEvent({ id: "1", action: "item.publish", outcome: "allowed" }),
      mkEvent({ id: "2", action: "item.open", outcome: "allowed" }),
      mkEvent({ id: "3", action: "item.open", outcome: "denied", reason: "not_shared" }),
      mkEvent({ id: "4", action: "item.get", outcome: "allowed" }),
    ];

    expect(filterActivityEvents(events, "changes").map((e) => e.id)).toEqual(["1", "3", "4"]);
    expect(filterActivityEvents(events, "opens").map((e) => e.id)).toEqual(["1", "2", "3", "4"]);
    expect(filterActivityEvents(events, "full").map((e) => e.id)).toEqual(["1", "2", "3", "4"]);
  });
});
