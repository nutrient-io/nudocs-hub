import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { convertDesign, createDesignFields, designError } from "./design";

const sample = readFileSync(
  new URL("../../../../../examples/template-conversion/workshop-capacity.html", import.meta.url),
  "utf8",
);

describe("design preservation", () => {
  it("keeps field order when linking an existing percentage width in the editor", () => {
    const design = convertDesign('<input type="range"><div style="width:20%;height:40%"></div>');
    const edits = design.variables.map((v) => (v.kind === "percent" ? { ...v, linked: 0 } : v));
    const html = design.render(edits, "Report");
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Report")).toBe(html);
    expect(again.variables.map((v) => v.kind)).toEqual(["control", "percent", "style-height"]);
  });
  it("keeps percent bindings without a starting percentage or inline style", () => {
    const design = convertDesign(
      '<div data-nd-percent="sales"></div><div style="width:0;color:red" data-nd-percent="sales"></div><input type="range" data-nd-input="sales" value="70">',
    );
    const html = design.render(design.variables, "Report");
    expect(html).toContain('data-nd-percent="control-1" style="width:35%"');
    expect(html).toContain('data-nd-percent="control-1" style="color:red;width:35%"');
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Report")).toBe(html);
  });
  it("creates missing bound rectangle dimensions and preserves the provided baseline", () => {
    const design = convertDesign(
      '<input type="range" data-nd-input="sales" value="70"><svg><rect data-nd-width="sales"/><rect y="100" data-nd-height="sales"/></svg>',
    );
    const html = design.render(design.variables, "Report");
    expect(html).toContain('data-nd-width="control-1" width="35"');
    expect(html).toContain('y="65" data-nd-height="control-1" height="35"');
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Report")).toBe(html);
  });
  it("anchors a bound height with implicit SVG y while leaving an unrelated rect private", () => {
    const design = convertDesign(
      '<input type="range" data-nd-input="sales" value="70"><svg><rect height="70" data-nd-height="sales"/><rect height="87"/></svg>',
    );
    const html = design.render(design.variables, "Report");
    expect(html).toContain('height="35" y="35"');
    expect(design.geometry).toContain("rect · baseline 70");
    expect(html).not.toContain('y="77"');
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Report")).toBe(html);
  });
  it("discards the styled children of a fixed reset button before assigning selector names", () => {
    const design = convertDesign(
      '<style>.icon{color:red}.caption{color:blue}</style><button data-nd-reset><span class="icon">↺</span> Reset</button><p class="caption">Private</p>',
    );
    const html = design.render(design.variables, "Report");
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Report")).toBe(html);
    expect(html).toContain(".c1{color:blue}");
    expect(html).not.toContain("color:red");
  });
  it("keeps explicit vertical bars anchored through replacement and re-editing", () => {
    const d = convertDesign('<svg><rect y="30" height="70"/><rect height="80" y="20"/></svg>');
    const html = d.render(d.variables, "Chart");
    expect(html).toContain('y="90" height="10"');
    expect(html).toContain('height="10" y="90"');
    expect(d.geometry).not.toContain("rect · y 30");
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Chart")).toBe(html);
  });
  it("retains open bounds and fractional steps and projects linked values like the runtime", () => {
    const d = convertDesign(
      '<input type="number" step="any" data-nd-input="cost"><output data-nd-text="cost">5</output><div data-nd-percent="cost" style="width:5%"></div><svg><rect data-nd-width="cost" width="5"/></svg>',
    );
    for (const value of ["-4.25", "241"]) {
      const vars = d.variables.map((v, i) => (i ? v : { ...v, value }));
      expect(designError(vars)).toBeNull();
      const html = d.render(vars, "Budget");
      expect(html).not.toMatch(/ min=| max=/);
      expect(html).toContain(`>${value}</output>`);
      expect(html).toContain(value === "241" ? "width:100%" : "width:0%");
      expect(html).toContain(value === "241" ? 'width="241"' : 'width="0"');
    }
    const limited = convertDesign('<input type="number" min="210" step="5"><input type="number" max="-9">');
    expect(designError(limited.variables)).toBeNull();
    expect(designError(limited.variables.map((v) => ({ ...v, value: "211" })))).toBeTruthy();
  });
  it("lists retained style numbers and distinguishes whitespace around symbols", () => {
    const d = convertDesign(
      '<style>div{width:73%;background:url(private.png)}</style><div style="height:173px"><span>\n$\n</span><span>Rate</span></div>',
    );
    expect(d.geometry.join(" ")).toMatch(/width:73%/);
    expect(d.geometry.join(" ")).toMatch(/height:173px/);
    expect(d.geometry.join(" ")).not.toContain("private");
    expect(d.variables.map((v) => v.original)).toEqual(["Rate"]);
    expect(designError(d.variables.map((v) => ({ ...v, value: "$" })))).toBeTruthy();
  });
  it("shows retained numeric CSS variables without carrying over the source name", () => {
    const d = convertDesign(
      '<style>:root{--revenue:73%}.bar{width:var(--revenue)}</style><div class="bar">Amount</div>',
    );
    expect(d.render(d.variables, "Budget")).toContain("--v1:73%");
    expect(d.geometry).toContain("CSS · --v1:73%");
    expect(d.geometry.join(" ")).not.toContain("revenue");
  });
  it("round trips decimal readouts with the same formatting as the control", () => {
    const d = convertDesign(
      '<input type="number" min="0" max="10" step="0.01" data-nd-input="cost"><output data-nd-text="cost">5</output>',
    );
    for (const value of ["4.50", ".5", "05", "0.00"]) {
      const edited = d.variables.map((v, i) => (i ? v : { ...v, value }));
      expect(designError(edited)).toBeNull();
      const html = d.render(edited, "Budget");
      const restored = convertDesign(html, true);
      expect(restored.render(restored.variables, "Budget")).toBe(html);
      expect(html).toContain(`>${Number(value)}</output>`);
    }
  });
  it("uses one tree for selector names, merged text and reopened fields", () => {
    const d = convertDesign(
      '<html class="old"><head><style media="print">body{display:none}</style><style>.card{color:red}</style></head><body><form class="form"><button class="bad">Dropped</button><p class="card">Revenue <!-- secret -->grew</p><p>Very <u>strong</u> result</p></form></body></html>',
    );
    const html = d.render(d.variables, "Test");
    expect(html).not.toContain("display:none");
    expect(html).toContain(".c1{color:red}");
    expect(d.variables.map((v) => v.original)).toEqual(["Revenue grew", "Very strong result"]);
    const again = convertDesign(html, true);
    expect(again.render(again.variables, "Test")).toBe(html);
  });

  it("surfaces both chart dimensions, percentage heights and numeric limits", () => {
    const d = convertDesign(
      '<input type="range" min="100" max="500" step="10" value="230"><div style="height:73%"></div><svg><rect width="3" height="20"/><rect width="30" height="40"/></svg>',
    );
    expect(d.variables.map((v) => v.original)).toEqual(["230", "73", "3", "20", "30", "40"]);
    expect(d.original).toContain('max="500" step="10" value="230"');
    expect(d.render(d.variables, "Test")).not.toContain("height:73%");
    expect(designError(d.variables)).toBeNull();
    expect(designError(d.variables.map((v, i) => (i === 0 ? { ...v, value: "101" } : v)))).not.toBeNull();
  });
  it("keeps the grid, type, chart and bound controls without carrying over private fields", () => {
    const d = convertDesign(sample);
    expect(d.removed.scripts).toBe(0);
    expect(d.original).toContain("How full is the studio?");
    expect(d.original).not.toMatch(/<\/?script\b/i);
    const changed = d.variables.map((v, i) => (i === 0 ? { ...v, name: "first-day", value: "63" } : v));
    const proposal = d.render(changed, "A fictional plan");
    expect(proposal).not.toMatch(/Print studio|How full is the studio|day-one|Saturday|Sunday/i);
    expect(proposal).not.toMatch(/<\/?script\b/i);
    expect(proposal).toMatch(/font-family:georgia,\s*serif/i);
    expect(proposal).toContain("grid-template-columns:3fr 2fr");
    expect(proposal).toContain("@media");
    expect(proposal).toContain('data-nd-input="first-day"');
    expect(proposal).toMatch(/data-nd-width="first-day" width="63"/);
    expect(proposal).toContain('data-nd-text="first-day">63');
    expect(proposal).toContain("<details>");
    const restored = convertDesign(proposal, true);
    expect(restored.render(restored.variables, "A fictional plan")).toBe(proposal);
  });
  it("removes private attributes, embedded content, comments, assets and script instructions", () => {
    const source = `<title>CANARY_TITLE</title><meta name="description" content="CANARY_META">
    <style>.CANARY_COMPANY{display:grid;color:#234}#CANARY_NAME{font-family:Georgia}/* CANARY_CSS */</style>
    <main class="CANARY_COMPANY" data-email="CANARY_ATTR"><!-- CANARY_COMMENT -->
    <h1 id="CANARY_NAME" title="CANARY_TOOLTIP">CANARY_PERSON</h1>
    <a href="https://example.invalid/CANARY_URL">CANARY_TEXT</a>
    <input type="hidden" value="CANARY_VALUE"><img src="CANARY_ASSET">
    <div hidden>CANARY_HIDDEN</div><span aria-label="CANARY_ARIA">CANARY_RESULT</span>
    <script type="application/json">{"data":"CANARY_EMBED"}</script>
    <ScRiPt>throw new Error("CANARY_CODE")</ScRiPt></main>`;
    const d = convertDesign(source);
    expect(d.original).toContain("CANARY_PERSON");
    expect(d.removed.scripts).toBe(2);
    const publicHtml = d.render(d.variables, createDesignFields().title);
    expect(publicHtml).toContain("display:grid");
    expect(publicHtml).not.toMatch(/CANARY|example\.invalid|src=|href=/i);
    expect(publicHtml).not.toMatch(/<\/?script\b/i);
  });
  it("does not draw a bar's source value into another coordinate on export", () => {
    const d = convertDesign('<svg viewBox="0 0 100 100"><rect width="8" height="87"/></svg>');
    expect(d.render(d.variables, "A chart")).not.toContain('y="37"');
  });
  it("keeps fields stable when a creator chooses a small bar or a numeric label", () => {
    const d = convertDesign(
      '<h1>Private title</h1><svg viewBox="0 0 100 5"><rect height="5" width="68"/></svg>',
    );
    const changed = d.variables.map((v) => ({ ...v, value: v.kind === "text" ? "2027" : "4" }));
    const html = d.render(changed, "A chart");
    const restored = convertDesign(html, true);
    expect(restored.variables.map((v) => v.kind)).toEqual(["text", "height", "width"]);
    expect(restored.render(restored.variables, "A chart")).toBe(html);
  });
  it("accepts named bindings only with valid, unique, fictional replacements", () => {
    const d = convertDesign(sample);
    expect(designError(d.variables)).toBeNull();
    const first = d.variables[0];
    if (!first) throw Error("Expected a control");
    for (const value of ["", "105", "abc", "-4"]) expect(designError([{ ...first, value }])).not.toBeNull();
    expect(designError([first, first])).toContain("unique");
    expect(designError([{ ...first, name: "bad field" }])).not.toBeNull();
    expect(designError([{ ...first, kind: "text", value: "https://example.invalid" }])).not.toBeNull();
    expect(designError([{ ...first, kind: "number", linked: 10 }])).not.toBeNull();
  });
});
