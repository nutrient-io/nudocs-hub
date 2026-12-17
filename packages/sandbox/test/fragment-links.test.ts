import { describe, expect, it } from "vitest";
import { localFragmentLinks } from "../src/fragment-links.js";
import { prepareArtifactHtml } from "../src/prepare.js";
import { StaticSanitiseError } from "../src/sanitise.js";

describe("srcdoc fragment links", () => {
  it("rewrites parsed hyperlinks while preserving the surrounding source", () => {
    expect(
      localFragmentLinks(
        `<a HREF='  #one'>One</a><area href=#two><a href="#">Top</a>` +
          `<svg><a xlink:href="#three">Three</a><use href="#shape"/></svg>`,
        true,
      ),
    ).toBe(
      `<a href="about:srcdoc#one">One</a><area href="about:srcdoc#two"><a href="about:srcdoc#">Top</a>` +
        `<svg><a xlink:href="about:srcdoc#three">Three</a><use href="#shape"/></svg>`,
    );
  });

  it("leaves scripts, text, resource references and non-fragment URLs intact", () => {
    const html =
      `<script>const text = '<a href="#fake">';</script>` +
      `<textarea><a href="#fake"></textarea><!-- <a href="#fake"> -->` +
      `<a href="https://example.test/#other">External</a><a href="other.html#other">Relative</a>` +
      `<svg><use href="#shape"/></svg><img src="#image">`;
    expect(localFragmentLinks(html, true)).toBe(html);
  });

  it("escapes decoded attribute values before writing them back", () => {
    expect(localFragmentLinks(`<a href='#a&quot;&amp;&lt;b'>Link</a>`, true)).toBe(
      `<a href="about:srcdoc#a&quot;&amp;&lt;b">Link</a>`,
    );
  });

  it("patches each source attribute once when the parser reconstructs a formatting element", () => {
    const input = '<p><a href="#one">a</p><p>b<a href="#two">c</a></p>';
    const expected = '<p><a href="about:srcdoc#one">a</p><p>b<a href="about:srcdoc#two">c</a></p>';
    for (const scripting of [false, true]) expect(localFragmentLinks(input, scripting)).toBe(expected);
  });

  it("keeps a wide document's links in source order without using siblings as call arguments", () => {
    const lines = "Line<br>".repeat(66_000);
    const wide = `<p>${lines}<a href="#end">End</a></p>`;
    expect(localFragmentLinks(wide, true)).toBe(`<p>${lines}<a href="about:srcdoc#end">End</a></p>`);
  });

  it("rewrites a long generated index without copying the document for every link", () => {
    const input = Array.from({ length: 30_000 }, (_, i) => `<a href="#chapter-${i}">Chapter ${i}</a>`).join(
      "\n",
    );
    // Measure CPU, not elapsed time spent waiting for other test processes.
    const start = process.cpuUsage();
    const prepared = prepareArtifactHtml(input, { mode: "interactive" });
    const { user, system } = process.cpuUsage(start);
    expect(user + system).toBeLessThan(2_000_000);
    expect(prepared.html.includes(input.replaceAll('href="#', 'href="about:srcdoc#'))).toBe(true);
  });

  it("refuses excessive nesting in static mode and keeps the interactive wrapper intact", () => {
    const nested = `<a href="#contents">Contents</a>${"<section>".repeat(1_025)}Text`;
    for (const commentAnchors of [false, true]) {
      expect(() => prepareArtifactHtml(nested, { mode: "static", commentAnchors })).toThrow(
        StaticSanitiseError,
      );
      const prepared = prepareArtifactHtml(nested, { mode: "interactive", commentAnchors });
      expect(prepared.html).toContain('http-equiv="Content-Security-Policy"');
      expect(prepared.html).toContain(`<body>${nested}</body>`);
    }
  });

  it("limits simultaneous nesting rather than the total number of elements", () => {
    const section = `${"<section>".repeat(512)}<a href="#top">Top</a>${"</section>".repeat(512)}`;
    const { html } = prepareArtifactHtml(section.repeat(3), { mode: "static", commentAnchors: true });
    expect(html.match(/about:srcdoc#top/g)).toHaveLength(3);
  });

  for (const mode of ["interactive", "static"] as const) {
    for (const commentAnchors of [false, true]) {
      it(`${mode}, comment anchors ${commentAnchors}: prepares TOC links without relaxing the policy`, () => {
        const { html } = prepareArtifactHtml(
          `<a href="#section">TOC</a><h2 id="section">Section</h2>` +
            `<a href="https://example.test/outbound">External</a><script>uploaded()</script>`,
          { mode, commentAnchors },
        );
        expect(html).toContain('href="about:srcdoc#section"');
        expect(html).toContain("base-uri 'none'");
        expect(html).not.toContain("<base");
        if (mode === "static") {
          expect(html).not.toContain("uploaded()");
          expect(html).not.toMatch(/\shref="https:/);
          if (!commentAnchors) expect(html).not.toContain("<script");
        }
      });
    }
  }
});
