import { parse } from "parse5";
import { describe, expect, it } from "vitest";
import { MAX_SANITISE_PASSES, StaticSanitiseError, sanitisePass, sanitiseStatic } from "../src/sanitise.js";

// Attacker URLs below are inert strings on reserved test names; nothing is fetched.
const EVIL = "http://evil.attacker.test:4430";
const clean = (html: string) => sanitiseStatic(html).html;

// No element that fetches, connects or resolves outside CSP's reach may survive, and no
// link may still hold an external URL.
// Checked on the parsed tree (scripting off, as in the frame), so markup that survives only
// as text (inside <xmp>, <textarea>, comments) is correctly treated as inert.
type El = {
  tagName: string;
  namespaceURI: string;
  attrs: { name: string; value: string }[];
  childNodes?: unknown[];
  content?: unknown;
};
function elementsIn(html: string): El[] {
  const out: El[] = [];
  const stack: unknown[] = [parse(html, { scriptingEnabled: false })];
  while (stack.length) {
    const n = stack.pop() as { tagName?: string; childNodes?: unknown[]; content?: unknown };
    if (n.tagName) out.push(n as El);
    if (n.childNodes) stack.push(...n.childNodes);
    if (n.content) stack.push(n.content);
  }
  return out;
}
const FORBIDDEN = new Set([
  "script",
  "link",
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "fencedframe",
]);
function assertInert(out: string) {
  for (const el of elementsIn(out)) {
    const tag = el.tagName.toLowerCase();
    expect(FORBIDDEN.has(tag), `live <${tag}> in ${out}`).toBe(false);
    for (const a of el.attrs) {
      const n = a.name.toLowerCase();
      expect(n === "http-equiv", `http-equiv on <${tag}>`).toBe(false);
      expect(n.startsWith("on"), `${n} on <${tag}>`).toBe(false);
      if (tag === "a" || tag === "area") expect(n, `ping on <${tag}>`).not.toBe("ping");
      const linkish = tag === "a" || tag === "area" || el.namespaceURI.endsWith("MathML");
      if (linkish && (n === "href" || n === "xlink:href"))
        expect(a.value.trim().startsWith("#"), `${n}=${a.value} on <${tag}>`).toBe(true);
    }
    if (tag === "meta")
      expect(el.attrs.find((a) => a.name === "name")?.value.toLowerCase()).not.toBe("referrer");
  }
}

const VECTORS: Record<string, string> = {
  script: `<script>alert(1)</script><script src="${EVIL}/s.js"></script>`,
  preconnect: `<link rel="preconnect" href="${EVIL}">`,
  dnsPrefetch: `<link rel="dns-prefetch" href="//dp.attacker-dns.test">`,
  allLinkRels: [
    "prefetch",
    "preload",
    "modulepreload",
    "prerender",
    "stylesheet",
    "icon",
    "manifest",
    "next",
    "alternate",
  ]
    .map((r) => `<link rel="${r}" href="${EVIL}/${r}">`)
    .join(""),
  caseAndWhitespace: `<LINK  REL = "PRECONNECT dns-prefetch"  HREF="${EVIL}"><META HTTP-EQUIV="REFRESH" CONTENT="0;url=${EVIL}">`,
  metaRefresh: `<meta http-equiv="refresh" content="0;url=${EVIL}/r">`,
  metaVariants: ["Content-Security-Policy", "x-dns-prefetch-control", "link", "set-cookie", "default-style"]
    .map((h) => `<meta http-equiv="${h}" content="x">`)
    .join(""),
  metaReferrer: `<meta name="referrer" content="unsafe-url">`,
  base: `<base href="${EVIL}/">`,
  frames: `<iframe src="${EVIL}/f"></iframe><iframe srcdoc="<link rel=preconnect href=${EVIL}>"></iframe><frameset><frame src="${EVIL}"></frameset>`,
  plugins: `<object data="${EVIL}/o"></object><embed src="${EVIL}/e"><applet code="x"></applet><portal src="${EVIL}"></portal><fencedframe></fencedframe>`,
  handlers: `<img src="data:," onerror="x()"><body onload="x()"><div ONCLICK="x()" onMouseOver="x()">t</div>`,
  ping: `<a href="#f" ping="${EVIL}/p">a</a><map><area href="#f" ping="${EVIL}/p2"></map>`,
  linkInBody: `<p>text</p><link rel="preconnect" href="${EVIL}">`,
  svg: `<svg><link rel="preconnect" href="${EVIL}"/><script>1</script><a href="${EVIL}">s</a><a xlink:href="${EVIL}">x</a></svg>`,
  svgAnimateHref: `<svg><a><set attributeName="href" to="${EVIL}"/><animate attributeName="xlink:href" values="${EVIL}"/>t</a></svg>`,
  math: `<math><mi href="${EVIL}">x</mi><link rel="preconnect" href="${EVIL}"/></math>`,
  template: `<template><link rel="preconnect" href="${EVIL}"><script>1</script><a href="${EVIL}">t</a></template>`,
  noscript: `<noscript><link rel="preconnect" href="${EVIL}"><meta http-equiv="refresh" content="0;url=${EVIL}"></noscript>`,
  fosterParenting: `<table><link rel="dns-prefetch" href="//t.attacker-dns.test"><script>1</script><tr><td>a</td></tr></table>`,
  afterHtml: `<p>x</p></body></html><link rel="preconnect" href="${EVIL}"><script>1</script>`,
  secondHead: `<head></head><head><link rel="preconnect" href="${EVIL}"></head><body>b</body>`,
  mxssSvgStyle: `<svg><style><img src=x onerror=1></style></svg>`,
  mxssMathTable: `<math><mtext><table><mglyph><style><img src=x onerror=1></style></table></mtext></math>`,
  mxssFormNesting: `<form><math><mtext></form><form><mglyph><style></math><img src onerror=1>`,
  mxssStyleAttr: `<svg></p><style><a id="</style><img src=1 onerror=1>">`,
  mxssNoscriptTitle: `<svg><title><noscript><link rel=preconnect href=${EVIL}></noscript></title></svg>`,
  mxssXmpTextarea: `<xmp><link rel=preconnect href=${EVIL}></xmp><textarea><link rel=preconnect href=${EVIL}></textarea>`,
  unterminatedTag: `<link rel="preconnect" href="${EVIL}"`,
  unterminatedComment: `<p>a</p><!-- <link rel=preconnect href=${EVIL}>`,
  conditionalComment: `<!--[if IE]><link rel="stylesheet" href="${EVIL}"><![endif]--><p>ok</p>`,
  svgCdata: `<svg><![CDATA[<link rel=preconnect href=${EVIL}>]]></svg>`,
  nullBytes: `<p>\u0000</p><scr\u0000ipt>1</script><li\u0000nk rel=preconnect href=${EVIL}>`,
  fragmentLink: `<a href="#top">top</a><a href="  #sp">sp</a>`,
};

describe("sanitiseStatic removal rules", () => {
  for (const [name, html] of Object.entries(VECTORS)) {
    it(`leaves nothing live: ${name}`, () => assertInert(clean(html)));
  }

  it("counts what it removed, by category", () => {
    const r = sanitiseStatic(
      `<script>1</script><script>2</script><link rel=preconnect href=${EVIL}><meta http-equiv=refresh content=0>` +
        `<base href=/><iframe></iframe><object></object><p onclick=x>t</p><a href=${EVIL} ping=${EVIL}>a</a>`,
    ).report;
    expect(r).toMatchObject({
      scripts: 2,
      links: 1,
      metaHttpEquiv: 1,
      base: 1,
      frames: 1,
      plugins: 1,
      eventHandlers: 1,
      pings: 1,
      neutralisedLinks: 1,
    });
  });

  it("keeps meta charset and name metas, drops name=referrer", () => {
    const out = clean(
      `<meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="referrer" content="unsafe-url">`,
    );
    expect(out).toContain('charset="utf-8"');
    expect(out).toContain('name="viewport"');
    expect(out).not.toContain("referrer");
  });

  it("moves an external href to data-ah-href and mirrors it into title", () => {
    const out = clean(`<a href="${EVIL}/x">go</a><a href="${EVIL}/y" title="keep">go</a>`);
    expect(out).toContain(`data-ah-href="${EVIL}/x" title="${EVIL}/x"`);
    expect(out).toContain(`title="keep" data-ah-href="${EVIL}/y"`);
  });

  it("neutralises SVG xlink:href on <a>", () => {
    const out = clean(`<svg><a xlink:href="${EVIL}/s"><text>t</text></a></svg>`);
    expect(out).not.toMatch(/xlink:href/);
    expect(out).toContain(`data-ah-href="${EVIL}/s"`);
  });

  it("parses with scripting disabled: <noscript> content is markup, and hints in it are removed", () => {
    const html = `<noscript><link rel="preconnect" href="${EVIL}"></noscript>`;
    // A scripting-enabled parse sees the link as text inside noscript; a sanitiser built on
    // that would keep it, and the frame (scripting off) would treat it as a live element.
    const scriptingOn = parse(html, { scriptingEnabled: true });
    expect(JSON.stringify(scriptingOn, (k, v) => (k === "parentNode" ? undefined : v))).not.toContain(
      '"tagName":"link"',
    );
    expect(sanitiseStatic(html).report.links).toBe(1);
    expect(clean(html)).not.toContain("<link");
  });

  it("refuses <plaintext>, whose serialisation never settles", () => {
    expect(() => sanitiseStatic("<plaintext><script>x</script>")).toThrow(StaticSanitiseError);
  });

  it("refuses when a pass is not idempotent (injected pass)", () => {
    let n = 0;
    const unstable = (h: string) => ({ html: `${h}<!--${n++}-->`, report: sanitisePass(h).report });
    expect(() => sanitiseStatic("<p>x</p>", {}, unstable)).toThrow(/not stable after/);
    expect(n).toBe(MAX_SANITISE_PASSES);
  });

  it("is a fixed point over every vector", () => {
    for (const [name, html] of Object.entries(VECTORS)) {
      const once = clean(html);
      expect(clean(once), name).toBe(once);
      const again = sanitisePass(once);
      expect(again.html, name).toBe(once);
      expect(
        Object.values(again.report).every((v) => v === 0),
        name,
      ).toBe(true);
    }
  });

  it("keeps legitimate content", () => {
    const html = `<h1>Report</h1><h2>Q3</h2><style>h1{color:#123}</style>
<table><thead><tr><th>A</th></tr></thead><tbody><tr><td style="color:red">1</td></tr></tbody></table>
<svg width="40" height="20" viewBox="0 0 40 20"><rect width="10" height="20" fill="#36c"/><use href="#r"/></svg>
<img alt="dot" src="data:image/png;base64,iVBORw0KGgo="><a href="#q3">jump</a>
<details><summary>more</summary><p>hidden</p></details>`;
    const out = clean(html);
    for (const s of [
      "<h1>Report</h1>",
      "<style>h1{color:#123}</style>",
      "<th>A</th>",
      'style="color:red"',
      "<rect",
      'href="#r"',
      'src="data:image/png;base64,iVBORw0KGgo="',
      'href="#q3"',
      "<details>",
      "<summary>more</summary>",
    ]) {
      expect(out).toContain(s);
    }
    expect(sanitiseStatic(html).report).toMatchObject({
      scripts: 0,
      links: 0,
      neutralisedLinks: 0,
      eventHandlers: 0,
    });
  });

  it("sanitises a 5 MiB document in reasonable time", () => {
    const chunk = `<div class="r"><h3>row</h3><p>text <a href="${EVIL}/x" onclick="x">l</a></p><link rel=preconnect href=${EVIL}></div>\n`;
    const big = chunk.repeat(Math.ceil((5 * 1024 * 1024) / chunk.length));
    const t0 = performance.now();
    const r = sanitiseStatic(big);
    const ms = performance.now() - t0;
    expect(r.report.links).toBeGreaterThan(10_000);
    expect(ms).toBeLessThan(20_000);
  });

  it("can leave links in place when told to (negative-control path only)", () => {
    expect(sanitiseStatic(`<a href="${EVIL}">x</a>`, { neutraliseLinks: false }).html).toContain(
      `href="${EVIL}"`,
    );
  });
});
