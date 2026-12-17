import { expect, it } from "vitest";
import { stripTrailingSlashes } from "../src/url.js";

it("removes only a trailing run of slashes, preserving URL and path interiors", () => {
  expect(stripTrailingSlashes("")).toBe("");
  expect(stripTrailingSlashes("///")).toBe("");
  expect(stripTrailingSlashes("/ai/v1/")).toBe("/ai/v1");
  expect(stripTrailingSlashes("https://example.test/a//b///")).toBe("https://example.test/a//b");
  const path = `/a${"/".repeat(20_000)}b`;
  expect(stripTrailingSlashes(path)).toBe(path);
});
