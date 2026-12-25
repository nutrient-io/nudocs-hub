import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { designCss } from "./design-css";

const names = {
  classes: new Map([
    ["private-client", "c1"],
    ["card", "c2"],
    ["over", "c3"],
  ]),
  ids: new Map([
    ["private-id", "i1"],
    ["count", "i2"],
    ["result", "i3"],
    ["cost", "i4"],
  ]),
};

describe("template design styles", () => {
  it("keeps the public workshop example's responsive type, controls and layout", () => {
    const sample = readFileSync(
      new URL("../../../../../examples/community/decision-check/template.html", import.meta.url),
      "utf8",
    );
    const styles = sample.match(/<style>([\s\S]+?)<\/style>/)?.[1] ?? "";
    const { css, removed } = designCss(styles, names);
    expect(removed).toBe(0);
    expect(css).toContain("font:17px/1.45 system-ui, sans-serif");
    expect(css).toContain("font-size:clamp(34px, 6vw, 56px)");
    expect(css).toContain("#i3.c3{color:#942e12}");
    expect(css).toContain("accent-color:#103d41");
    expect(css).toContain(":focus-visible{outline:");
  });

  it("preserves the installed sales template and its table design", () => {
    const sample = readFileSync(new URL("../library/templates/sales.html.txt", import.meta.url), "utf8");
    const styles = sample.match(/<style>([\s\S]+?)<\/style>/)?.[1] ?? "";
    const { css, removed } = designCss(styles, {
      classes: new Map([
        ["focus", "c1"],
        ["statement", "c2"],
        ["value", "c3"],
      ]),
      ids: new Map(),
    });
    expect(removed).toBe(0);
    expect(css).toContain("table-layout:fixed;width:100%;border-collapse:collapse");
    expect(css).toContain("th:first-child{width:40%}");
    expect(css).toContain(".c1 small{color:#a9dfd0}");
    expect(css).toContain("letter-spacing:-.045em");
  });

  it("remaps selectors and color tokens and keeps a stable design when reopened", () => {
    const style = `
      :root { --PRIVATE-color: #32A790; --PRIVATE-gap: 12px }
      #private-id > .private-client.card:hover { display:grid; gap:var(--PRIVATE-gap);
        grid-template-columns:repeat(3,minmax(0,1fr));
        background:linear-gradient(120deg,var(--PRIVATE-color), rgba(20,0,0,0.25));
        box-shadow:0 4px 12px rgb(0 0 0 / 12%); border-radius:12px }
      input[type="range"] { width:calc(100% - 8px) }
      h1 { font: bold 26px/1.2 "Segoe UI", Arial, sans-serif; }
      @media ( max-width : 740px ) {
        .private-client { display:flex; flex-wrap:wrap; padding:1.5rem }
        .card { grid-template-columns:1fr }
      }`;
    const result = designCss(style, names);
    expect(result.removed).toBe(0);
    expect(result.css).not.toMatch(/private|["']/i);
    expect(result.css).toContain("#i1 > .c1.c2:hover{display:grid;gap:var(--v2)");
    expect(result.css).toContain("linear-gradient(120deg,var(--v1), rgba(20,0,0,0.25))");
    expect(result.css).toContain("segoe ui, arial, sans-serif");
    expect(result.css).toContain("@media (max-width:740px){.c1{display:flex;flex-wrap:wrap");
    expect(
      designCss(result.css, {
        classes: new Map([
          ["c1", "c1"],
          ["c2", "c2"],
        ]),
        ids: new Map([["i1", "i1"]]),
      }),
    ).toEqual(result);
  });

  it("keeps just one bindable chart width and leaves other sizing intact", () => {
    const result = designCss("width:82%; height:8px; width:.5%; background:#e7d577", names, true);
    expect(result).toEqual({
      css: "height:8px;width:0.5%;background:#e7d577",
      removed: 1,
      losses: ["width"],
    });
    expect(designCss(result.css, names, true)).toEqual({ css: result.css, removed: 0 });
  });

  it("reports duplicate inline dimensions once per name and normalizes leading decimals on both axes", () => {
    const result = designCss(
      "height:74%;width:29%;HEIGHT:.45%;width:.7%;height:+.5%;min-height:2px",
      names,
      true,
    );
    expect(result).toEqual({
      css: "width:0.7%;height:0.5%;min-height:2px",
      removed: 3,
      losses: ["height", "width"],
    });
    expect(designCss(result.css, names, true)).toEqual({ css: result.css, removed: 0 });
  });

  it("reports known properties and fixed categories without exposing rejected identifiers or values", () => {
    const result = designCss(
      `
      @media PRIVATE_BREAKPOINT { .card { color:red } }
      @font-face {font-family:PRIVATE_FONT}
      .PRIVATE_CLASS {background:red}
      a:hover { color:green; WIDTH:PRIVATE; width:PRIVATE_AGAIN; --PRIVATE:PRIVATE;
        content:"PRIVATE_NOTE"; background:url("https://private.invalid");
        PRIVATE_NAME:PRIVATE; font-family:"PRIVATE_FAMILY"; filter:blur(6px) }
    `,
      names,
    );
    expect(result.css).toBe("a:hover{color:green}");
    expect(result.removed).toBe(11);
    expect(result.losses).toEqual([
      "media rule",
      "font",
      "selector",
      "width",
      "custom property",
      "generated content",
      "background",
      "URL",
      "unsupported declaration",
      "font-family",
      "filter",
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private/i);
  });

  it("discards private names, unsupported strings, network resources and active declarations", () => {
    const style = `
      /* PRIVATE_comment */
      @import "https://private.invalid";
      @font-face {font-family: PRIVATE;src:url(PRIVATE_location)}
      @keyframes PRIVATE {from{color:red}to{color:blue}}
      [data-label="PRIVATE"], .private-client { display:flex;
        background:url("https://private.invalid/asset"); content:"PRIVATE; width:82%;}";
        font-family: "PRIVATE"; background-image: image-set("PRIVATE" 1x);
        cursor:url(PRIVATE), auto; --private:PRIVATE; color:var(--private);
        border-color:attr(data-private); mask:url(#private-id); fill:url(#private-id);
        width:expression(PRIVATE); margin:9377821px; padding:212-555-0164;
        background: #abc; position:fixed; z-index:99999999;
      }
      .PRIVATE_missing, :nth-PRIVATE, private {font-size:48px}
      footer::after { content:"PRIVATE" }
      @supports (display:grid){.card{gap:20px}}
    `;
    const { css, removed } = designCss(style, names);
    expect(removed).toBeGreaterThan(12);
    expect(css).toBe(".c1{display:flex;background:#abc}");
  });

  it.each([
    'background: u\\72l("https://private.invalid")',
    "background: U/**/RL(PRIVATE)",
    "background-image:linear-gradient(red,url(PRIVATE))",
    "fill:var(--PRIVATE)",
    "font:16px private-font",
    "color: rgb(123,0,0",
    "margin:123.45.67.89",
    "height:24secret",
    "background: </style><script>PRIVATE()</script>",
  ])("drops unknown or incomplete inline declarations: %s", (input) => {
    const result = designCss(input, names, true);
    expect(result.css).toBe("");
    expect(result.removed).toBeGreaterThan(0);
  });

  it("bounds oversized and deeply nested input without evaluating it", () => {
    expect(designCss("a".repeat(270000), names)).toEqual({
      css: "",
      removed: 1,
      losses: ["style size limit"],
    });
    const style = `@supports (display:grid){${"p{".repeat(2000)}color:red${"}".repeat(2001)}main{margin:auto}`;
    expect(designCss(style, names)).toEqual({
      css: "main{margin:auto}",
      removed: 1,
      losses: ["unsupported rule"],
    });
  });

  it("does not turn delimiters inside a discarded function into declarations", () => {
    const source =
      "main { color: blue; background:url(data:text/plain; width:73%; color:red;); padding:12px }";
    expect(designCss(source, names)).toEqual({
      css: "main{color:blue;padding:12px}",
      removed: 1,
      losses: ["background", "URL"],
    });
  });
});
