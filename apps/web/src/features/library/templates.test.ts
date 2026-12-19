import { describe, expect, it } from "vitest";
import { templates } from "./templates";

describe("first-use report templates", () => {
  it("offers a distinct starter for each walkthrough", () => {
    expect(templates.map(({ id }) => id)).toEqual([
      "marketing",
      "project",
      "approval",
      "extraction",
      "sales",
      "onboarding",
    ]);
    expect(new Set(templates.map(({ html }) => html)).size).toBe(6);
  });

  it.each(templates)(
    "$label opens a self-contained fictional report with a review question",
    ({ title, html }) => {
      expect(html).toContain(`<h1>${title}</h1>`);
      expect(html).toContain("Fictional data");
      expect(html).toContain("Suggested review comment");
      expect(html).not.toMatch(/<script|<iframe|<form|\s(?:src|href|action)=|url\(|@import/i);
    },
  );
});
