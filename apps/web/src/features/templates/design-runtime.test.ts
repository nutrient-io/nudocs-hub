import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { designRuntime, isDesignRuntime } from "./design-runtime";

const sample = readFileSync(
  new URL("../../../../../examples/template-conversion/workshop-capacity.html", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

describe("template conversion runtime", () => {
  it("recognizes only the exact runtime, including leading and trailing whitespace", () => {
    expect(isDesignRuntime(designRuntime)).toBe(true);
    for (const changed of [
      "",
      designRuntime.trim(),
      designRuntime.slice(1),
      designRuntime.replace("Math.max", "Math.min"),
      `/* other code */${designRuntime}`,
      `${designRuntime}\nvoid 0;`,
      designRuntime + designRuntime,
    ]) {
      expect(isDesignRuntime(changed)).toBe(false);
    }
  });

  it("keeps the working example independent of any additional scripts or event attributes", () => {
    const scripts = [...sample.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
    expect(scripts).toEqual([designRuntime]);
    expect(sample.match(/<script\b/gi)).toHaveLength(1);
    expect(sample).not.toMatch(/\son[a-z]+\s*=|\b(?:src|href)\s*=|@import|url\(/i);
    expect(sample).toMatch(/<details>\s*<summary>/);
    expect(sample).toContain("data-nd-reset");
  });

  it.each([
    ["saturday", "day-one", 72],
    ["sunday", "day-two", 48],
  ])("starts the %s chart and number at the same value as the labeled slider", (id, name, value) => {
    expect(sample).toContain(`<label for="${id}">`);
    expect(sample).toContain(
      `<input id="${id}" type="range" min="0" max="100" step="1" value="${value}" data-nd-input="${name}">`,
    );
    expect(sample).toContain(`<output for="${id}" data-nd-text="${name}">${value}</output>`);
    expect(sample).toContain(`<span data-nd-text="${name}">${value}</span>`);
    const bar = sample.match(new RegExp(`<rect [^>]*data-nd-width="${name}"[^>]*>`))?.[0];
    expect(bar).toContain(` width="${value}"`);
  });
});
