import { describe, expect, it } from "vitest";
import { APP_TITLE, documentTitle } from "./useDocumentTitle";

describe("documentTitle", () => {
  it("puts the item name first", () => {
    expect(documentTitle("Q4 report")).toBe("Q4 report · NuDocs Hub");
  });

  it("falls back to the app name when there is no name", () => {
    expect(documentTitle(undefined)).toBe(APP_TITLE);
    expect(documentTitle(null)).toBe(APP_TITLE);
    expect(documentTitle("   ")).toBe(APP_TITLE);
  });

  it("trims the name", () => {
    expect(documentTitle("  Plan  ")).toBe("Plan · NuDocs Hub");
  });
});
