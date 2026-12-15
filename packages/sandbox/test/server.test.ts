import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { COMMENT_PAGE_SCRIPT, COMMENT_PAGE_SCRIPT_HASH } from "../src/comment-page.js";
import {
  ContentOriginError,
  contentOriginFor,
  createContentHandler,
  INTERACTIVE_ARTIFACT_CSP,
  parseContentHost,
  prepareArtifactHtml,
  RTC_SPEED_BUMP_SCRIPT,
  renderModeFor,
  SHIM_SCRIPT,
  SHIM_SCRIPT_HASH,
  STATIC_ARTIFACT_CSP,
  StaticSanitiseError,
  shimDocument,
  shimHeaders,
} from "../src/index.js";

describe("renderModeFor (C10)", () => {
  const table = [
    ["working", false, "interactive"],
    ["working", true, "interactive"],
    ["confidential", false, "static"],
    ["confidential", true, "interactive"],
    ["customer", false, "static"],
    ["customer", true, "static"],
  ] as const;
  for (const [dataClass, interactiveOptIn, mode] of table) {
    it(`${dataClass} opt-in=${interactiveOptIn} -> ${mode}`, () => {
      expect(renderModeFor({ dataClass, interactiveOptIn })).toBe(mode);
    });
  }
  it("fails closed on an unknown class", () => {
    expect(renderModeFor({ dataClass: "secret" as never, interactiveOptIn: true })).toBe("static");
  });
});

describe("content origins", () => {
  const T = "http://{label}.hubcontent.localhost:3000";
  it("derives one origin per item", () => {
    expect(contentOriginFor(T, "itm_01HXyz-9")).toBe("http://itm01hxyz9.hubcontent.localhost:3000");
    expect(contentOriginFor("https://{label}.content.example:443", "Abc")).toBe(
      "https://abc.content.example",
    );
  });
  it("rejects bad labels and templates", () => {
    expect(() => contentOriginFor(T, "9abc")).toThrow(ContentOriginError);
    expect(() => contentOriginFor(T, "---")).toThrow(ContentOriginError);
    expect(() => contentOriginFor(T, `a${"b".repeat(63)}`)).toThrow(ContentOriginError);
    expect(contentOriginFor(T, `a${"b".repeat(62)}`)).toContain(`a${"b".repeat(62)}.`);
    expect(() => contentOriginFor("http://hubcontent.localhost", "a")).toThrow(ContentOriginError);
    expect(() => contentOriginFor("http://{label}.x.test/path", "a")).toThrow(ContentOriginError);
    expect(() => contentOriginFor("ftp://{label}.x.test", "a")).toThrow(ContentOriginError);
  });
  it("parses content hosts back to labels", () => {
    expect(parseContentHost("abc.hubcontent.localhost:3000", T)).toBe("abc");
    expect(parseContentHost("ABC.hubcontent.localhost:3000", T)).toBe("abc");
    expect(parseContentHost("abc.hubcontent.localhost:3001", T)).toBeNull();
    expect(parseContentHost("abc.hubcontent.localhost", T)).toBeNull();
    expect(parseContentHost("a.b.hubcontent.localhost:3000", T)).toBeNull();
    expect(parseContentHost("hubcontent.localhost:3000", T)).toBeNull();
    expect(parseContentHost("abc.evilhubcontent.localhost:3000", T)).toBeNull();
    expect(parseContentHost("9a.hubcontent.localhost:3000", T)).toBeNull();
    expect(parseContentHost("abc.content.example", "https://{label}.content.example")).toBe("abc");
    expect(parseContentHost("abc.content.example:443", "https://{label}.content.example")).toBe("abc");
  });
});

describe("prepareArtifactHtml", () => {
  it("interactive: meta CSP, prefetch-control meta and the RTC speed bump, then the HTML", () => {
    const out = prepareArtifactHtml("<h1>x</h1><script>1</script>", { mode: "interactive" }).html;
    expect(out.indexOf("Content-Security-Policy")).toBeLessThan(out.indexOf("<h1>"));
    expect(out).toContain(INTERACTIVE_ARTIFACT_CSP.replace(/"/g, "&quot;"));
    expect(out).toContain('<meta http-equiv="x-dns-prefetch-control" content="off">');
    expect(out).toContain(RTC_SPEED_BUMP_SCRIPT);
    expect(out).toContain("<script>1</script>");
    expect(out).not.toMatch(/hub\.call|bridge/);
  });
  it("interactive policy matches the spike's artifact meta", () => {
    expect(INTERACTIVE_ARTIFACT_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; " +
        "style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data: blob:; " +
        "connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'",
    );
  });
  it("static: sanitised, strict CSP first in head, no external hosts", () => {
    const r = prepareArtifactHtml(`<script>1</script><link rel=preconnect href=http://e.test><h1>x</h1>`, {
      mode: "static",
    });
    expect(
      r.html.startsWith(
        '<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"',
      ),
    ).toBe(true);
    expect(r.html).toContain(STATIC_ARTIFACT_CSP);
    expect(STATIC_ARTIFACT_CSP).not.toMatch(/https?:/);
    expect(r.html).not.toContain("<script");
    expect(r.report.scripts).toBe(1);
    expect(r.report.links).toBe(1);
  });
  it("static: refuses a document that does not reach a fixed point", () => {
    expect(() => prepareArtifactHtml("<plaintext>x", { mode: "static" })).toThrow(StaticSanitiseError);
  });
  it("rejects an unknown mode", () => {
    expect(() => prepareArtifactHtml("x", { mode: "bogus" as never })).toThrow();
  });
});

describe("shim", () => {
  const APP = "http://app.hub.test:4410";
  it("static header hash is sha256 of the shim's own script", () => {
    const want = `sha256-${createHash("sha256").update(SHIM_SCRIPT, "utf8").digest("base64")}`;
    expect(SHIM_SCRIPT_HASH).toBe(want);
    expect(shimHeaders("static", APP)["content-security-policy"]).toContain(`script-src '${want}'`);
    expect(shimDocument("static", APP)).toContain(`<script>${SHIM_SCRIPT}</script>`);
  });
  it("static header policy", () => {
    expect(shimHeaders("static", APP)["content-security-policy"]).toBe(
      `default-src 'none'; script-src '${SHIM_SCRIPT_HASH}' '${COMMENT_PAGE_SCRIPT_HASH}'; style-src 'unsafe-inline'; img-src data:; font-src data:; ` +
        `connect-src 'none'; frame-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors ${APP}`,
    );
  });
  it("commentable static markup keeps fallback content and allows just the geometry helper", () => {
    const r = prepareArtifactHtml(
      '<noscript><p onclick="marker()">fallback</p><script>uploadedScript()</script></noscript>',
      { mode: "static", commentAnchors: true },
    );
    expect(r.html).toContain(`script-src '${COMMENT_PAGE_SCRIPT_HASH}'`);
    expect(r.html.match(/<script\b/g)).toHaveLength(1);
    expect(r.html).toContain(`<script>${COMMENT_PAGE_SCRIPT}</script>`);
    expect(r.html).toContain("<p>fallback</p>");
    expect(r.html).not.toContain("uploadedScript");
    expect(r.report.scripts).toBe(1);
    expect(r.report.eventHandlers).toBe(1);
  });
  it("interactive header policy matches the spike's", () => {
    expect(shimHeaders("interactive", APP)["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; " +
        "style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data: blob:; " +
        `connect-src 'none'; frame-src 'self'; form-action 'none'; base-uri 'none'; webrtc 'block'; frame-ancestors ${APP}`,
    );
  });
  it("bakes the mode's sandbox into the document and delivers frame-src twice", () => {
    expect(shimDocument("static", APP)).toContain('data-sandbox=""');
    expect(shimDocument("interactive", APP)).toContain('data-sandbox="allow-scripts"');
    for (const m of ["static", "interactive"] as const) {
      expect(shimDocument(m, APP)).toContain(
        `<meta http-equiv="Content-Security-Policy" content="frame-src 'self'">`,
      );
      expect(shimDocument(m, APP)).not.toContain('data-source-check="off"');
    }
  });
  it("other headers as in the spike, no cookies, no COOP/CORP", () => {
    const h = shimHeaders("static", APP);
    expect(h).toMatchObject({
      "permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-read=(), display-capture=()",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-dns-prefetch-control": "off",
      "cache-control": "no-store",
    });
    for (const k of Object.keys(h)) expect(k).not.toMatch(/set-cookie|cross-origin-(opener|resource)-policy/);
  });
});

describe("createContentHandler", () => {
  const handler = createContentHandler({
    appOrigin: "http://app.hub.test:4410",
    contentOriginTemplate: "http://{label}.hubcontent.test:4420",
  });
  const req = (url: string, init: RequestInit = {}) => handler(new Request(url, init));
  it("serves both shims on a content host", async () => {
    for (const m of ["static", "interactive"]) {
      const r = req(`http://abc.hubcontent.test:4420/__shim/${m}`);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain(`data-mode="${m}"`);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
  });
  it("HEAD has headers and no body", async () => {
    const r = req("http://abc.hubcontent.test:4420/__shim/static", { method: "HEAD" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors");
    expect(await r.text()).toBe("");
  });
  it("404s everything else with nosniff", () => {
    for (const [url, method] of [
      ["http://abc.hubcontent.test:4420/__shim", "GET"],
      ["http://abc.hubcontent.test:4420/__shim/static/", "GET"],
      ["http://abc.hubcontent.test:4420/artifact.html", "GET"],
      ["http://abc.hubcontent.test:4420/__shim/static", "POST"],
      ["http://app.hub.test:4420/__shim/static", "GET"],
      ["http://abc.hubcontent.test:9999/__shim/static", "GET"],
    ] as const) {
      const r = req(url, { method });
      expect(r.status, `${method} ${url}`).toBe(404);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("set-cookie")).toBeNull();
    }
  });
});
