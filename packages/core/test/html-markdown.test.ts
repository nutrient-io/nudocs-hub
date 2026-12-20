// The local HTML-to-Markdown producer (renditions/html-markdown.ts): no vendor, every data class.
// Pure conversions first, then one read through the rendition store.
import { describe, expect, it } from "vitest";
import {
  getOrBuildRendition,
  HTML_MARKDOWN_PRODUCER,
  HtmlMarkdownProducer,
  htmlToMarkdown,
  pickRenditionRoute,
  publishItem,
  type RenditionProducer,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const md = (html: string) => htmlToMarkdown(html);

describe("htmlToMarkdown", () => {
  it("writes headings, paragraphs, emphasis, links, lists, code, quotes and tables", () => {
    const html = `<!doctype html><html><head><title>Ignored title</title></head><body>
      <h1>Quarterly &amp; report</h1>
      <p>Intro with <a href="https://example.test/a b">a link</a> and <strong>bold</strong>, <em>soft</em>.
      <p>Second<br>line
      <ul><li>one<li>two<ul><li>nested</ul></ul>
      <ol start="3"><li>three</li><li>four</li></ol>
      <pre><code class="language-ts">const a = 1;
  if (a) {}</code></pre>
      <p>Inline <code>x \`y\`</code></p>
      <blockquote><p>quoted</p><p>again</p></blockquote>
      <table><tr><th>A</th><th>B</th></tr><tr><td>1|2</td><td>3</td></tr></table>
      <hr>
      <p>&lt;tag&gt; &#169; &#x2192; &nbsp;end</p>
    </body></html>`;
    expect(md(html)).toBe(
      [
        "# Quarterly & report",
        "",
        "Intro with [a link](https://example.test/a%20b) and **bold**, *soft*.",
        "",
        "Second",
        "line",
        "",
        "- one",
        "- two",
        "  - nested",
        "",
        "3. three",
        "4. four",
        "",
        "```ts",
        "const a = 1;",
        "  if (a) {}",
        "```",
        "",
        "Inline `` x `y` ``",
        "",
        "> quoted",
        ">",
        "> again",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1\\|2 | 3 |",
        "",
        "---",
        "",
        "\\<tag\\> © → end",
        "",
      ].join("\n"),
    );
  });

  it("never writes the text of scripts, styles, templates, comments, the head or hidden elements", () => {
    const secrets = [
      "SCRIPT-SECRET",
      "STYLE-SECRET",
      "TEMPLATE-SECRET",
      "COMMENT-SECRET",
      "HEAD-SECRET",
      "HIDDEN-ATTR-SECRET",
      "ARIA-SECRET",
      "DISPLAY-SECRET",
      "VISIBILITY-SECRET",
      "SVG-SECRET",
      "IFRAME-SECRET",
      "INPUT-SECRET",
    ];
    const html = `<html><head><meta name="x" content="HEAD-SECRET"><title>HEAD-SECRET</title></head><body>
      <p>visible</p>
      <script>document.write("SCRIPT-SECRET</p>")</script>
      <script type="module">const s = "</scr" + "ipt>SCRIPT-SECRET";</script>
      <style>p::after{content:"STYLE-SECRET"}</style>
      <template><p>TEMPLATE-SECRET</p></template>
      <!-- COMMENT-SECRET -->
      <div hidden><p>HIDDEN-ATTR-SECRET</p></div>
      <span aria-hidden="true">ARIA-SECRET</span>
      <p style="color: red; display : none !important">DISPLAY-SECRET</p>
      <p style="visibility:hidden">VISIBILITY-SECRET</p>
      <svg><text>SVG-SECRET</text></svg>
      <iframe srcdoc="IFRAME-SECRET">IFRAME-SECRET</iframe>
      <input type="hidden" value="INPUT-SECRET">
      <p>also visible</p>
    </body></html>`;
    const out = md(html);
    for (const s of secrets) expect(out, s).not.toContain(s);
    expect(out).toBe("visible\n\nalso visible\n");
  });

  it("keeps a link's text but not its target when the scheme is not http(s), mailto or relative", () => {
    const out = md(
      `<p><a href="javascript:alert(1)">run</a> <a href=" JaVa&#x09;script:alert(1)">run2</a>
       <a href="data:text/html,x">data</a> <a href="mailto:a@example.test">mail</a> <a href="/rel?q=1">rel</a>
       <img src="data:image/png;base64,AAAA" alt="inline pic"> <img src="https://example.test/p.png" alt="pic"></p>`,
    );
    expect(out).toBe(
      "run run2 data [mail](mailto:a@example.test) [rel](/rel?q=1) inline pic ![pic](https://example.test/p.png)\n",
    );
    expect(out).not.toContain("javascript");
    expect(out).not.toContain("data:");
  });

  it("escapes text that would otherwise be read as Markdown or HTML", () => {
    expect(md("<p># not a heading</p><p>*not emphasis* [not](a link) <b>&lt;img src=x&gt;</b></p>")).toBe(
      "\\# not a heading\n\n\\*not emphasis\\* \\[not\\](a link) **\\<img src=x\\>**\n",
    );
  });

  it("keeps literal backslashes before table pipes in text and code without shifting the next cell", () => {
    const value = String.raw`a\|b`;
    const out = md(`<table><tr><th>Text</th><th>Code</th><th>Next</th></tr>
      <tr><td>${value}</td><td><code>${value}</code></td><td>intact</td></tr></table>`);
    // Preserve the literal text, even in readers that split cells before parsing backticks.
    const escaped = `a${"\\".repeat(3)}|b`;
    expect(out).toBe(`| Text | Code | Next |\n| --- | --- | --- |\n| ${escaped} | ${escaped} | intact |\n`);
  });

  it("keeps preformatted table pipes inside the cell, even when code is nested", () => {
    for (const tag of ["pre", "pre-code"]) {
      for (let n = 0; n <= 5; n++) {
        const value = `a${"\\".repeat(n)}|b`;
        const pre = tag === "pre" ? `<pre>${value}</pre>` : `<pre><code>${value}</code></pre>`;
        const result = md(`<table><tr><td>${pre}</td><td>intact</td></tr></table>`);
        const cell = n % 2 ? `a${"\\".repeat(2 * n + 1)}|b` : `\`\`\` a${"\\".repeat(n + 1)}|b \`\`\``;
        expect(result).toContain(`| ${cell} | intact |`);
        expect(md(pre)).toBe(`\`\`\`\n${value}\n\`\`\`\n`);
      }
    }
  });

  it("uses escaped text only for ambiguous inline code in a table", () => {
    for (const tag of ["code", "kbd", "samp", "tt"]) {
      for (let n = 0; n <= 5; n++) {
        const value = `a${"\\".repeat(n)}|b`;
        const inline = `<${tag}>${value}</${tag}>`;
        expect(md(inline)).toBe(`\`${value}\`\n`);
        const out = md(`<table><tr><td><b>${inline}</b></td><td>intact</td></tr></table>`);
        const cell = n % 2 ? `a${"\\".repeat(2 * n + 1)}|b` : `\`a${"\\".repeat(n + 1)}|b\``;
        expect(out).toContain(`| **${cell}** | intact |`);
      }
    }
  });

  it("writes a table inside a table cell as the inner cells' text", () => {
    const out = md(
      `<table><thead><tr><th>Name</th><th>Detail</th></tr></thead><tbody>
       <tr><td>outer</td><td><table><tr><td>in</td><td>ner</td></tr></table></td></tr>
       <tr><td colspan="2">wide</td></tr></tbody></table>`,
    );
    expect(out).toBe("| Name | Detail |\n| --- | --- |\n| outer | in ner |\n| wide |  |\n");
  });

  it("reads unclosed and misnested markup without losing text", () => {
    expect(md("<p>one<p>two<div>three</span></div><li>loose")).toBe("one\n\ntwo\n\nthree\n\nloose\n");
  });

  it("survives deep nesting and an unterminated script", () => {
    const deep = `${"<div>".repeat(5000)}deep${"</div>".repeat(5000)}`;
    expect(md(deep)).toBe("deep\n");
    // Beyond the depth cap, hidden and dropped elements still keep their text out.
    const hiddenDeep = `${"<div>".repeat(300)}<span hidden>DEEP-SECRET</span><script>DEEP-SCRIPT</script><b>shown</b>${"</div>".repeat(300)}`;
    expect(md(hiddenDeep)).toBe("shown\n");
    expect(md("<p>before</p><script>SCRIPT-SECRET never closed")).toBe("before\n");
  });
});

describe("htmlToMarkdown, review round 1", () => {
  it("keeps a row-spanned cell's column, so later cells stay under their headers", () => {
    const out = md(
      "<table><tr><th>Owner</th><th>Amount</th></tr><tr><td rowspan=2>Alice</td><td>100</td></tr><tr><td>200</td></tr></table>",
    );
    expect(out).toBe("| Owner | Amount |\n| --- | --- |\n| Alice | 100 |\n|  | 200 |\n");
  });

  it("bounds a table's width and padding, whatever its spans", () => {
    const wide = `<tr>${'<td colspan="50">w</td>'.repeat(10_000)}</tr>`;
    const tall = "<tr><td>t</td></tr>".repeat(400);
    const started = Date.now();
    const out = md(`<table>${wide}${tall}</table>`);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(out.length).toBeLessThan(200_000);
    const header = out.split("\n")[0] as string;
    expect(header.split(" | ").length).toBeLessThanOrEqual(64);
  });

  it("bounds the prefix of deeply nested quotes and lists", () => {
    const lines = "line<br>".repeat(10_000);
    const out = md(`${"<blockquote>".repeat(150)}${lines}${"</blockquote>".repeat(150)}`);
    expect(out.length).toBeLessThan(400_000);
    expect(out.split("\n")[0]).toBe(`${"> ".repeat(10)}line`);
  });

  it("writes code with many backtick runs", () => {
    const ticks = "`x".repeat(150_000);
    expect(md(`<pre>${ticks}</pre>`)).toContain("`x`x");
    expect(md(`<p><code>${ticks}</code></p>`)).toContain("`x`x");
  });

  it("keeps the text of scripts, templates, hidden captions and hidden spans out in the corner cases", () => {
    const out = md(
      `<p>a</p><script>var s = "</scripture>SCRIPT-SECRET";</script>
       <p>b<template><div>TEMPLATE-SECRET</div></template></p>
       <table><caption hidden>CAPTION-SECRET</caption><tr><td>c</td></tr></table>
       <p>d<span hidden><div>SPAN-SECRET</div></span></p>`,
    );
    for (const secret of ["SCRIPT-SECRET", "TEMPLATE-SECRET", "CAPTION-SECRET", "SPAN-SECRET"]) {
      expect(out, secret).not.toContain(secret);
    }
    expect(out).toContain("| c |");
  });

  it("finds a script's end where it is when earlier text grows under Unicode lowercasing", () => {
    // "İ" (U+0130) lowercases to two code units, so offsets in a lowercased copy run ahead of the
    // original; ten of them once moved the script's end past the hidden div's opening tag.
    const out = md(
      `<h1>${"İ".repeat(10)}STANBUL</h1><script>var x = 1;</script><div hidden>DRAFT-SECRET</div><p>after</p>`,
    );
    expect(out).not.toContain("DRAFT-SECRET");
    expect(out).toBe(`# ${"İ".repeat(10)}STANBUL\n\nafter\n`);
    // End tags are matched ASCII case-insensitively, as browsers do.
    expect(md("<p>a</p><SCRIPT>SCRIPT-SECRET</ScRiPt><p>b</p>")).toBe("a\n\nb\n");
  });

  it("escapes an ampersand that Markdown would read as an entity, in link targets and in text", () => {
    const out = md('<p><a href="ftp&amp;#58;//example.test/x">x</a> &amp;copy; &amp; plain</p>');
    expect(out).toBe("[x](ftp\\&#58;//example.test/x) \\&copy; & plain\n");
  });
});

describe("htmlToMarkdown, documents a browser would show (fix-renditions, position 4)", () => {
  it("converts a long flat document (150 000 paragraphs) without a RangeError", () => {
    const html = `<body>${"<p>x</p>".repeat(150_000)}</body>`;
    const out = md(html);
    expect(out.startsWith("x\n\nx\n\n")).toBe(true);
    expect(out.split("\n\n")).toHaveLength(150_000);
  });

  it("ends the head at a body start tag, so an omitted </head> keeps the body", () => {
    expect(md("<html><head><title>Example</title><body><h1>Visible report</h1><p>Text</p>")).toBe(
      "# Visible report\n\nText\n",
    );
    // A head left open by content that belongs in the body ends there too.
    expect(md("<head><meta charset=utf-8><h2>Shown</h2>")).toBe("## Shown\n");
  });

  it("keeps a hidden or display:none nested table hidden", () => {
    for (const attr of ["hidden", 'style="display: none"', 'aria-hidden="true"']) {
      const out = md(
        `<table><tr><td>visible <table ${attr}><tr><td>NESTED-SECRET</td></tr></table></td></tr></table>`,
      );
      expect(out, attr).not.toContain("NESTED-SECRET");
      expect(out, attr).toContain("visible");
    }
  });

  it("decodes the common named entities from an own-property table and leaves unknown ones as written", () => {
    expect(md("<p>Jos&eacute; &Uuml;ber &szlig; &hearts; &frac12; &lsquo;q&rsquo; &amp;</p>")).toBe(
      "José Über ß ♥ ½ ‘q’ &\n",
    );
    expect(md("<p>&constructor; &toString; &hasOwnProperty; &__proto__; &nosuch;</p>")).toBe(
      // Left as written, with the ampersand escaped so a Markdown reader does not decode it either.
      "\\&constructor; \\&toString; \\&hasOwnProperty; &\\_\\_proto\\_\\_; \\&nosuch;\n",
    );
  });

  it("writes no control characters other than newline and tab, in text, code and attributes", () => {
    const out = md(
      '<p>bell\u0007 esc\u001b[31m del\u007f c1\u009b nul&#0; &#27;</p><pre>code\u001b]0;x\u0007\tend</pre><img alt="a\u001bb" src="/i.png">',
    );
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(out).toContain("\tend");
    expect(out).toContain("bell");
  });
});

describe("htmlToMarkdown, review round 1 of fix-renditions", () => {
  it("removes control characters before links are checked and fences chosen", () => {
    // A C1 control inside the scheme would otherwise be checked as a relative URL, then removed.
    const link = md('<p><a href="ft\u0085p://example.test/x">x</a></p>');
    expect(link).not.toContain("ftp://");
    expect(link, "the target is refused, its text kept").toBe("x\n");
    // A control between backticks would otherwise join them into a closing fence after the fence was chosen.
    const code = md("<pre>a ``\u0007` b</pre><p>after</p>");
    expect(code).toBe("````\na ``` b\n````\n\nafter\n");
    // A CR-only line ending in preformatted text keeps its line break.
    expect(md("<pre>one\rtwo</pre>")).toBe("```\none\ntwo\n```\n");
  });

  it("keeps a semicolonless reference in an attribute when an equals sign or a letter follows, as a browser does", () => {
    expect(md('<p><a href="/report?a=1&prod=2026&copy=1">r</a> &amp;prod &copy 2026</p>')).toBe(
      "[r](/report?a=1&prod=2026&copy=1) &prod © 2026\n",
    );
  });

  it("ends the head at visible text too, but not at markup inside a head noscript", () => {
    expect(md("<head><title>t</title>Label<p>Para</p>")).toBe("Label\n\nPara\n");
    expect(md("<head><noscript><p>FALLBACK</p></noscript></head><body><p>Body</p>")).toBe("Body\n");
  });

  it("says the output was cut when the table cell budget left rows out", async () => {
    const row = `<tr>${"<td>c</td>".repeat(64)}</tr>`;
    const out = await new HtmlMarkdownProducer().produce({
      bytes: bytes(`<table>${row.repeat(1_600)}</table>`),
      mediaType: "text/html",
      itemKind: "html",
      kind: "markdown",
    });
    expect(text(out.bytes)).toContain("[The rest of this table is not shown");
    expect(out.truncated).toBe(true);
  });
});

describe("htmlToMarkdown, review round 2 of fix-renditions", () => {
  it("keeps a form feed as the whitespace between a tag name and its hidden attribute", () => {
    const out = md("<p>shown</p><p\fhidden>FF-SECRET</p><p>also\fshown</p>");
    expect(out).not.toContain("FF-SECRET");
    expect(out).toBe("shown\n\nalso shown\n");
  });

  it("reads a head noscript as raw text, so a tag-like fallback does not swallow the body", () => {
    expect(md("<head><noscript><style>x{}</noscript></head><body><p>Report</p>")).toBe("Report\n");
  });
});

describe("HtmlMarkdownProducer", () => {
  it("makes Markdown from html items only", () => {
    const p = new HtmlMarkdownProducer();
    expect(p.supports("html", "markdown")).toBe(true);
    for (const k of ["pdf", "docx", "xlsx"] as const) expect(p.supports(k, "markdown")).toBe(false);
    expect(p.supports("html", "text")).toBe(false);
  });

  it("cuts a long rendering at a line, within the cap, and says so", async () => {
    const p = new HtmlMarkdownProducer({ maxOutputBytes: 1024 });
    const html = Array.from({ length: 200 }, (_, i) => `<p>paragraph ${i} é</p>`).join("");
    const out = await p.produce({
      bytes: bytes(html),
      mediaType: "text/html",
      itemKind: "html",
      kind: "markdown",
    });
    expect(out.mediaType).toBe("text/markdown; charset=utf-8");
    expect(out.truncated, "the producer says it cut the output").toBe(true);
    expect(out.bytes.byteLength).toBeLessThanOrEqual(1024);
    const s = text(out.bytes);
    expect(s).toMatch(
      /paragraph \d+ é\n\n\[The rest of this page is not shown: its Markdown is longer than 1024 bytes\.\]\n$/,
    );
    expect(s.startsWith("paragraph 0 é\n\nparagraph 1 é")).toBe(true);
  });

  it("is served first for html by the route list, and a vendor's route only for the other kinds", () => {
    const local = new HtmlMarkdownProducer();
    const vendor: RenditionProducer = {
      producer: "vendor",
      producerVersion: "1",
      supports: () => true,
      produce: async () => ({ bytes: bytes("x"), mediaType: "text/markdown" }),
    };
    const routes = [
      { producer: local, dataClasses: ["working", "confidential", "customer"] as const },
      { producer: vendor, dataClasses: ["working"] as const },
    ];
    expect(pickRenditionRoute(routes, "html", "markdown")?.producer).toBe(local);
    expect(pickRenditionRoute(routes, "pdf", "markdown")?.producer).toBe(vendor);
    expect(pickRenditionRoute([routes[0] as (typeof routes)[number]], "pdf", "markdown")).toBeNull();
  });

  it("builds and stores an html item's rendition through the store, without the page's script", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Local rendition source",
      bytes: bytes("<h2>Status</h2><p>All <em>green</em>.</p><script>fetch('/x?SCRIPT-SECRET')</script>"),
      mediaType: "text/html",
    });
    const r = await getOrBuildRendition(deps, w.alice, item.id, null, {
      producer: new HtmlMarkdownProducer(),
      dataClasses: ["working", "confidential"],
      waitMs: 0,
      log: () => {},
    });
    if (r.status !== "ready") throw new Error(`expected ready, got ${r.status}`);
    expect(r.producer).toBe(HTML_MARKDOWN_PRODUCER);
    expect(r.mediaType).toBe("text/markdown; charset=utf-8");
    expect(text(r.bytes)).toBe("## Status\n\nAll *green*.\n");
  });
});
