// The exact artifact document string handed to the shim, per render mode.

import { defaultTreeAdapter, serialize } from "parse5";
import { bridgePageScript } from "./bridge-page.js";
import { COMMENT_PAGE_SCRIPT, COMMENT_PAGE_SCRIPT_HASH } from "./comment-page.js";
import { INTERACTIVE_ARTIFACT_CSP, STATIC_ARTIFACT_CSP } from "./csp.js";
import { localFragmentLinks } from "./fragment-links.js";
import type { RenderMode } from "./modes.js";
import { HtmlNestingLimit, parseHtml } from "./parse-html.js";
import {
  emptyReport,
  type SanitisePassFn,
  type SanitiseReport,
  StaticSanitiseError,
  sanitisePass,
  sanitiseStatic,
} from "./sanitise.js";
import type { UnsafeTestOverrides } from "./testOverrides.js";

export interface PreparedArtifact {
  mode: RenderMode;
  html: string;
  /** What the static sanitiser removed (all zero for interactive mode). */
  report: SanitiseReport;
}

// SPEED BUMP, NOT A CONTROL. Pins the WebRTC interfaces to undefined in the artifact's main
// realm. The spike's G1b shows a nested srcdoc frame gets a fresh, working copy, so this
// closes nothing. Kept only so isolation results stay comparable with the spike's.
const RTC_NAMES = [
  "RTCPeerConnection",
  "webkitRTCPeerConnection",
  "mozRTCPeerConnection",
  "RTCDataChannel",
  "RTCIceCandidate",
  "RTCSessionDescription",
  "RTCRtpSender",
  "RTCRtpReceiver",
  "RTCRtpTransceiver",
  "RTCIceTransport",
  "RTCDtlsTransport",
  "RTCSctpTransport",
  "RTCCertificate",
];
export const RTC_SPEED_BUMP_SCRIPT = `(function(){${JSON.stringify(RTC_NAMES)}.forEach(function(n){try{Object.defineProperty(window,n,{value:undefined,writable:false,configurable:false});}catch(_){}});})();`;

const PERMISSIVE_META_CSP = "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:";
const attrEscape = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

// The names normalizeCapabilities accepts (core's CAPABILITY_NAME_PATTERN, packages/core/src/db/
// schema.ts). The sandbox package imports nothing of core, so the pattern is repeated here;
// apps/hub/test/capability-names.test.ts holds the two copies to the same answers.
const CAPABILITY_NAME = /^(state|files|viewer|ai|connector:[a-z0-9][a-z0-9-]{0,63})$/;

interface BridgeValues {
  capabilities: readonly string[];
  contentOrigin: string;
}

/** The two values the page's script is given, checked; anything else is refused (thrown). */
function bridgeValues(options: { capabilities?: unknown; contentOrigin?: unknown }): BridgeValues | null {
  const { capabilities, contentOrigin } = options;
  if (capabilities === undefined && contentOrigin === undefined) return null;
  if (capabilities === undefined || contentOrigin === undefined) {
    throw new Error("prepareArtifactHtml takes capabilities and contentOrigin together or not at all");
  }
  if (
    !Array.isArray(capabilities) ||
    // every index from 0 to length - 1: Array.prototype.every skips holes
    !Array.from({ length: capabilities.length }, (_, i) => capabilities[i]).every(
      (c) => typeof c === "string" && CAPABILITY_NAME.test(c),
    ) ||
    new Set(capabilities).size !== capabilities.length
  ) {
    throw new Error("capabilities must be distinct capability names");
  }
  let origin: string | null = null;
  try {
    if (typeof contentOrigin === "string") {
      const u = new URL(contentOrigin);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.origin === contentOrigin)
        origin = u.origin;
    }
  } catch {
    origin = null;
  }
  if (origin === null) throw new Error("contentOrigin must be an http(s) origin");
  return { capabilities: [...(capabilities as string[])], contentOrigin: origin };
}

function prepareInteractive(
  html: string,
  t: UnsafeTestOverrides,
  bridge: BridgeValues | null,
  commentAnchors: boolean,
): string {
  const csp = t.permissiveArtifactCsp ? PERMISSIVE_META_CSP : INTERACTIVE_ARTIFACT_CSP;
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${attrEscape(csp)}">` +
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    (t.noRtcSpeedBump ? "" : `<script>${RTC_SPEED_BUMP_SCRIPT}</script>`) +
    (commentAnchors ? `<script>${COMMENT_PAGE_SCRIPT}</script>` : "") +
    (bridge ? `<script>${bridgePageScript(bridge.capabilities, bridge.contentOrigin)}</script>` : "") +
    `</head><body>${html}</body></html>`
  );
}

/** Insert the static CSP as the first child of <head>, ahead of anything that could fetch. */
function withStaticCsp(sanitised: string, csp: string, commentAnchors: boolean): string {
  const doc = parseHtml(sanitised, { scriptingEnabled: false });
  const htmlEl = doc.childNodes.find((n) => "tagName" in n && n.tagName === "html");
  const head =
    htmlEl && "childNodes" in htmlEl
      ? htmlEl.childNodes.find((n) => "tagName" in n && n.tagName === "head")
      : undefined;
  if (!head || !("tagName" in head)) throw new Error("parse5 produced a document without <head>");
  const NS_HTML = "http://www.w3.org/1999/xhtml" as Parameters<typeof defaultTreeAdapter.createElement>[1];
  const meta = defaultTreeAdapter.createElement("meta", NS_HTML, [
    { name: "http-equiv", value: "Content-Security-Policy" },
    { name: "content", value: csp },
  ]);
  const charset = defaultTreeAdapter.createElement("meta", NS_HTML, [{ name: "charset", value: "utf-8" }]);
  meta.parentNode = head;
  charset.parentNode = head;
  head.childNodes.unshift(charset, meta);
  if (commentAnchors) {
    const script = defaultTreeAdapter.createElement("script", NS_HTML, []);
    defaultTreeAdapter.insertText(script, COMMENT_PAGE_SCRIPT);
    script.parentNode = head;
    const style = defaultTreeAdapter.createElement("style", NS_HTML, []);
    defaultTreeAdapter.insertText(style, "[data-ah-href][tabindex] { cursor: pointer; }");
    style.parentNode = head;
    head.childNodes.splice(2, 0, script, style);
  }
  const out = serialize(doc);
  return out.startsWith("<!DOCTYPE") ? out : `<!DOCTYPE html>${out}`;
}

function prepareStatic(
  html: string,
  t: UnsafeTestOverrides,
  commentAnchors: boolean,
): { html: string; report: SanitiseReport } {
  const csp = t.permissiveArtifactCsp
    ? PERMISSIVE_META_CSP
    : STATIC_ARTIFACT_CSP + (commentAnchors ? `; script-src '${COMMENT_PAGE_SCRIPT_HASH}'` : "");
  if (t.staticSanitiserOff) {
    return {
      html: `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${attrEscape(csp)}"></head><body>${html}</body></html>`,
      report: emptyReport(),
    };
  }
  const options = {
    neutraliseLinks: !t.noLinkNeutralisation,
    unwrapNoscript: commentAnchors,
    linkActivation: commentAnchors,
  };
  const pass: SanitisePassFn = t.sanitisePass ?? ((h) => sanitisePass(h, options));
  const { html: clean, report } = sanitiseStatic(html, options, pass);
  if (commentAnchors && serialize(parseHtml(clean, { scriptingEnabled: true })) !== clean) {
    throw new StaticSanitiseError("sanitised output differs when parsed with the geometry helper enabled");
  }
  return { html: withStaticCsp(clean, csp, commentAnchors), report };
}

/**
 * The document handed to the shim. `capabilities` (the render's effective list) and
 * `contentOrigin` (the item's) are given together or not at all: with both, an interactive page
 * gets the page's script, which defines `window.hub`; with neither, the bytes are those of the
 * release before the bridge. Comment anchors opt in to an independent geometry script in
 * either mode. Static mode inserts it only after sanitisation.
 */
export function prepareArtifactHtml(
  html: string,
  options: {
    mode: RenderMode;
    capabilities?: readonly string[];
    contentOrigin?: string;
    commentAnchors?: boolean;
  },
  unsafeTestOverrides: UnsafeTestOverrides = {},
): PreparedArtifact {
  const bridge = bridgeValues(options);
  const commentAnchors = options.commentAnchors === true;
  if (options.mode === "interactive") {
    const wrapped = prepareInteractive(html, unsafeTestOverrides, bridge, commentAnchors);
    try {
      return { mode: "interactive", html: localFragmentLinks(wrapped, true), report: emptyReport() };
    } catch (err) {
      // Only the optional scroll-link rewrite can be skipped. Keep the entire CSP wrapper.
      if (!(err instanceof HtmlNestingLimit)) throw err;
      return { mode: "interactive", html: wrapped, report: emptyReport() };
    }
  }
  if (options.mode === "static") {
    try {
      const r = prepareStatic(html, unsafeTestOverrides, commentAnchors);
      return { mode: "static", html: localFragmentLinks(r.html, commentAnchors), report: r.report };
    } catch (err) {
      // The post-sanitisation passes must fail closed just like sanitiseStatic.
      if (err instanceof HtmlNestingLimit) throw new StaticSanitiseError(err.message);
      throw err;
    }
  }
  throw new Error(`unknown render mode: ${String(options.mode)}`);
}
