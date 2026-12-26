import { describe, expect, it } from "vitest";
import { locatePassage, pagePins, passagePlacement } from "./passages";

describe("matching earlier HTML comments", () => {
  const quote = { exact: "84.2%", prefix: "Target: ", suffix: " next year" };
  const line = "Target: 84.2% next year";
  const page = (text: string) => ({ text, revision: 7 });
  it("distinguishes a move from an inline wrapper only when both elements are known", () => {
    const point = { kind: "html" as const, x: 0, y: 0, path: [2], tag: "p" };
    expect(passagePlacement(point, point)).toBe("exact");
    expect(passagePlacement(point, { ...point, path: [2, 0], tag: "b" })).toBe("exact");
    expect(passagePlacement(point, { ...point, path: [3, 1] })).toBe("moved");
    expect(passagePlacement({ kind: "text", text: quote }, point)).toBeUndefined();
  });
  it("finds a whole quote with its saved context, even after moving past a repeated value", () => {
    const moved = "Actual: 84.2% this year\n";
    for (const prefix of ["", moved]) {
      const text = prefix + line;
      expect(locatePassage(page(text), quote)).toEqual({
        kind: "passage",
        revision: 7,
        start: prefix.length + 8,
        end: prefix.length + 13,
      });
    }
  });
  it("rejects changed text, mismatched context, word fragments, deletions and joins between paragraphs", () => {
    for (const text of ["Target: 84.3% next year", "Actual: 84.2% next year", "", "Target: 84.2% next\nyear"])
      expect(locatePassage(page(text), quote)).toBe("orphaned");
    expect(locatePassage(page("120"), { exact: "12" })).toBe("orphaned");
    expect(locatePassage(page("12.5"), { exact: "12" })).toBe("orphaned");
    expect(locatePassage(page("12,500"), { exact: "500" })).toBe("orphaned");
    expect(locatePassage(page("préfixe"), { exact: "fixe" })).toBe("orphaned");
  });
  it("refuses even overlapping duplicates and a second match after a long prefix", () => {
    expect(locatePassage(page("aaa"), { exact: "aa" })).toBe("ambiguous");
    expect(locatePassage(page(line + " ".repeat(120_000) + line), quote)).toBe("ambiguous");
  });
  it("never projects a bare positive number into a negative value", () => {
    for (const text of ["−12%", "-12%", "Loss: − 12%", "Loss: - 12%"]) {
      expect(locatePassage(page(text), { exact: "12%" })).toBe("orphaned");
    }
    // Indentation retained by a browser selection supplies no evidence about a changed sign.
    for (const sign of ["−", "-"]) {
      const indented = { exact: "12%", prefix: "\n  " };
      expect(locatePassage(page(`${sign} 12%`), indented)).toBe("orphaned");
      expect(locatePassage(page(`${sign} 12%`), { exact: "12%", prefix: `${sign} ` })).toMatchObject({
        start: 2,
        end: 5,
      });
    }
    expect(locatePassage(page("Return: 12%"), { exact: "12%" })).toMatchObject({ start: 8, end: 11 });
    expect(locatePassage(page("−12%"), { exact: "−12%" })).toMatchObject({ start: 0, end: 4 });
  });
  it("rejects a new minus before the currency symbol or the digits, even across a selection boundary", () => {
    for (const symbol of ["$", "€", "£", "¥", "₹"]) {
      for (const sign of ["−", "-"]) {
        for (const space of ["", " "]) {
          const prefix = symbol + space;
          const amount = `${prefix}84,000`;
          const loss = page(sign + space + amount);
          expect(locatePassage(loss, { exact: amount })).toBe("orphaned");
          expect(locatePassage(loss, { exact: "84,000", prefix })).toBe("orphaned");
          expect(locatePassage(loss, { exact: "84,000" })).toBe("orphaned");
          const signAfterSymbol = page(`${prefix}${sign}${space}84,000`);
          expect(locatePassage(signAfterSymbol, { exact: "84,000" })).toBe("orphaned");
        }
      }
    }
  });
  it("rejects accounting parentheses around an amount without rejecting a parenthetical sentence", () => {
    expect(locatePassage(page("($84,000)"), { exact: "$84,000" })).toBe("orphaned");
    expect(locatePassage(page("( € 84,000 )"), { exact: "84,000", prefix: "€ " })).toBe("orphaned");
    expect(locatePassage(page("(84,000 £)"), { exact: "84,000" })).toBe("orphaned");
    expect(locatePassage(page("($84,000 budget)"), { exact: "$84,000" })).toMatchObject({ start: 1 });
  });
  it("respects explicit signs in the quote or context and unchanged amounts", () => {
    expect(locatePassage(page("−$84,000"), { exact: "−$84,000" })).toMatchObject({ start: 0 });
    expect(locatePassage(page("−$84,000"), { exact: "$84,000", prefix: "−" })).toMatchObject({ start: 1 });
    expect(locatePassage(page("- £ 42"), { exact: "42", prefix: "- £ " })).toMatchObject({ start: 4 });
    expect(locatePassage(page("($400)"), { exact: "400", prefix: "($", suffix: ")" })).toMatchObject({
      start: 2,
    });
    expect(locatePassage(page("Budget: $84,000"), { exact: "$84,000" })).toMatchObject({ start: 8 });
    expect(locatePassage(page("−\n€12"), { exact: "€12" })).toMatchObject({ start: 2 });
  });
  it("only projects offsets, never an old quote, context, element id or point", () => {
    const pin = {
      thread_id: "old",
      version_number: 1,
      anchor: { kind: "html" as const, text: quote, id: "previous", path: [0], tag: "p", x: 0, y: 0 },
    };
    const data = { can_comment: false, anchors: [], earlier: [pin] };
    expect(pagePins(data, null).pins).toEqual([]);
    expect(pagePins(data, page("")).pins).toEqual([]);
    expect(pagePins(data, page(line)).pins[0]?.anchor).toEqual({
      kind: "passage",
      revision: 7,
      start: 8,
      end: 13,
    });
  });
});
