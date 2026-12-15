import { describe, expect, it } from "vitest";
import { localFragmentLinks } from "../src/fragment-links.js";
import { prepareArtifactHtml } from "../src/prepare.js";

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
