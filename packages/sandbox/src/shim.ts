// The two shim documents served on an artifact's content origin. Each is static: the mode,
// the app origin and the inner sandbox flags are baked into the document and its headers,
// never taken from a message. The shim accepts exactly one `render` message, from the app
// origin, from its parent window, carrying the nonce in its URL fragment, and renders the
// HTML into a nested srcdoc frame.

import { createHash } from "node:crypto";
import { BRIDGE_MESSAGE_MAX_CHARS, BRIDGE_PROTOCOL_VERSION } from "./bridge-protocol.js";
import { COMMENT_PAGE_SCRIPT_HASH } from "./comment-page.js";
import { COMMENT_CHANNEL, MAX_COMMENT_EVENT_CHARS, MAX_COMMENT_REQUEST_CHARS } from "./comment-protocol.js";
import { interactiveShimCsp, staticShimCsp } from "./csp.js";
import type { RenderMode } from "./modes.js";
import type { UnsafeTestOverrides } from "./testOverrides.js";

// The injected helper opens its port before uploaded scripts run. The shim binds that
// first port to the mount and keeps it separate from the artifact's capabilities bridge.
const COMMENT_RELAY = `
  var commentFrame = null;
  var commentPort = null;
  function relayComment(e, m) {
    if (!commentFrame || m?.type !== "${COMMENT_CHANNEL}") return;
    if (!commentPort && e.source === commentFrame && e.origin === "null" && e.ports.length === 1) {
      commentPort = e.ports[0];
      commentPort.onmessage = function (message) {
        var data = message.data;
        if (typeof data === "string" && data.length <= ${MAX_COMMENT_EVENT_CHARS}) {
          window.parent.postMessage({ type: "${COMMENT_CHANNEL}", nonce: nonce, data: data }, APP);
        }
      };
      window.parent.postMessage({ type: "${COMMENT_CHANNEL}", nonce: nonce, data: '{"kind":"ready"}' }, APP);
    } else if (commentPort && e.source === window.parent && e.origin === APP && m.nonce === nonce &&
               typeof m.data === "string" && m.data.length <= ${MAX_COMMENT_REQUEST_CHARS}) {
      commentPort.postMessage(m.data);
    }
  }`;

// The shim's one inline script. Configuration comes from data- attributes on <html>, so this
// text is a constant and its CSP hash can be computed once, here.
export const SHIM_SCRIPT = `(function () {
  "use strict";
  var root = document.documentElement;
  var APP = root.getAttribute("data-app-origin");
  var SANDBOX = root.getAttribute("data-sandbox") || "";
  var SOURCE_CHECK = root.getAttribute("data-source-check") !== "off";
  var nonce = location.hash.slice(1);
  var rendered = false;
  if (!APP || !nonce || window.parent === window) return;
  ${COMMENT_RELAY}
  window.addEventListener("message", function (e) {
    if (rendered) { relayComment(e, e.data); return; }
    if (e.origin !== APP) return;
    if (SOURCE_CHECK && e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.type !== "render" || m.nonce !== nonce) return;
    rendered = true;
    var f = document.createElement("iframe");
    // The inherited CSP admits only the trusted layout script in this opaque frame.
    f.setAttribute("sandbox", m.commentAnchors === true && SANDBOX === "" ? "allow-scripts" : SANDBOX);
    f.setAttribute("referrerpolicy", "no-referrer");
    f.setAttribute("allow", "");
    f.id = "artifact-frame";
    f.setAttribute("srcdoc", typeof m.html === "string" ? m.html : "");
    document.body.appendChild(f);
    if (m.commentAnchors === true) commentFrame = f.contentWindow;
    try { window.parent.postMessage({ type: "rendered", nonce: nonce }, APP); } catch (_) {}
  });
  try { window.parent.postMessage({ type: "ready", nonce: nonce }, APP); } catch (_) {}
})();`;

export const SHIM_SCRIPT_HASH = `sha256-${createHash("sha256").update(SHIM_SCRIPT, "utf8").digest("base64")}`;

// The interactive shim's one inline script: the handshake of SHIM_SCRIPT and the bridge relay
// (docs/ARCHITECTURE.md, Milestone 6, "The wire"). Its policy allows 'unsafe-inline', so it needs no
// hash. In one run, in this order, it reads the
// nonce from the fragment, takes the fragment out of its address, registers its listener and
// posts `ready` with the protocol version: the app page sends `render` only in answer to
// `ready`, so the artifact never exists while the nonce is in the address. It makes one artifact
// frame, whose window is the mount's binding on the two inner hops, which carry no nonce. The
// relay parses nothing: it checks type, length, window, origin and, from the app page, the
// nonce, and passes the string on with the nonce put in front or taken off. The data-bridge-*
// attributes are test switches (UnsafeTestOverrides); the hub never sets them.
export const SHIM_INTERACTIVE_SCRIPT = `(function () {
  "use strict";
  var root = document.documentElement;
  var APP = root.getAttribute("data-app-origin");
  var SANDBOX = root.getAttribute("data-sandbox") || "";
  var SOURCE_CHECK = root.getAttribute("data-source-check") !== "off";
  var OFF = " " + (root.getAttribute("data-bridge-off") || "") + " ";
  var MAX = Number(root.getAttribute("data-bridge-max")) || ${BRIDGE_MESSAGE_MAX_CHARS};
  var READY = root.getAttribute("data-bridge-ready");
  var WRONG = root.getAttribute("data-bridge-wrong-nonce") === "on";
  var KEEP = root.getAttribute("data-bridge-keep-fragment") === "on";
  var on = function (check) { return OFF.indexOf(" " + check + " ") === -1; };
  var PARENT = window.parent;
  var nonce = location.hash.slice(1);
  var rendered = false;
  var art = null;
  if (!APP || !nonce || PARENT === window) return;
  ${COMMENT_RELAY}
  if (!KEEP) {
    try { history.replaceState(null, "", location.pathname + location.search); } catch (_) {}
    if (location.hash !== "") return;
  }
  var PREFIX = nonce + "\\n";
  var UP_PREFIX = WRONG ? nonce.split("").map(function (c) { return c === "f" ? "e" : "f"; }).join("") + "\\n" : PREFIX;

  function handshake(e, m) {
    if (e.origin !== APP) return;
    if (SOURCE_CHECK && e.source !== PARENT) return;
    if (!m || m.type !== "render" || m.nonce !== nonce) return;
    rendered = true;
    var f = document.createElement("iframe");
    f.setAttribute("sandbox", SANDBOX);
    f.setAttribute("referrerpolicy", "no-referrer");
    f.setAttribute("allow", "");
    f.id = "artifact-frame";
    f.setAttribute("srcdoc", typeof m.html === "string" ? m.html : "");
    document.body.appendChild(f);
    art = f.contentWindow;
    if (m.commentAnchors === true) commentFrame = art;
    try { PARENT.postMessage({ type: "rendered", nonce: nonce }, APP); } catch (_) {}
  }
  // artifact to shim: a string; at most the cap; from the artifact's window; origin "null".
  function up(e, d) {
    if (on("up-type") && typeof d !== "string") return;
    if (on("up-length") && d.length > MAX) return;
    if (on("up-source") && e.source !== art) return;
    if (on("up-origin") && e.origin !== "null") return;
    PARENT.postMessage(UP_PREFIX + d, APP);
  }
  // app page to shim: a string; at most the cap plus the prefix; origin the app's; from the
  // parent; the mount's nonce and a line feed in front.
  function down(e, d) {
    if (on("down-type") && typeof d !== "string") return;
    if (on("down-length") && d.length > MAX + PREFIX.length) return;
    if (on("down-origin") && e.origin !== APP) return;
    if (on("down-source") && e.source !== PARENT) return;
    if (on("down-nonce") && d.slice(0, PREFIX.length) !== PREFIX) return;
    art.postMessage(d.slice(PREFIX.length), "*");
  }
  window.addEventListener("message", function (e) {
    try {
      // The render and geometry messages use objects. The capabilities bridge uses strings.
      var d = e.data;
      if (!rendered) { if (typeof d !== "string") handshake(e, d); }
      else if (d?.type === "${COMMENT_CHANNEL}") relayComment(e, d);
      else if (typeof d === "string" || !on("up-type") || !on("down-type")) { up(e, d); down(e, d); }
    } catch (_) {}
  });
  var ready = { type: "ready", nonce: nonce, bridge: ${BRIDGE_PROTOCOL_VERSION} };
  if (READY === "none") delete ready.bridge;
  else if (READY) ready.bridge = Number(READY);
  try { PARENT.postMessage(ready, APP); } catch (_) {}
})();`;

export const SHIM_PATHS: Record<RenderMode, string> = {
  static: "/__shim/static",
  interactive: "/__shim/interactive",
};

export const INNER_SANDBOX: Record<RenderMode, string> = {
  static: "",
  interactive: "allow-scripts",
};

const attrEscape = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The interactive shim's test switches, as attributes of <html>; empty without any. */
function bridgeAttributes(t: UnsafeTestOverrides): string {
  const a: string[] = [];
  if (t.shimBridgeChecksOff?.length)
    a.push(`data-bridge-off="${attrEscape(t.shimBridgeChecksOff.join(" "))}"`);
  if (t.shimBridgeMaxChars !== undefined) a.push(`data-bridge-max="${Number(t.shimBridgeMaxChars)}"`);
  if (t.shimBridgeReady !== undefined) a.push(`data-bridge-ready="${attrEscape(String(t.shimBridgeReady))}"`);
  if (t.shimBridgeWrongNonce) a.push('data-bridge-wrong-nonce="on"');
  if (t.shimKeepFragment) a.push('data-bridge-keep-fragment="on"');
  return a.map((x) => ` ${x}`).join("");
}

export function shimDocument(mode: RenderMode, appOrigin: string, t: UnsafeTestOverrides = {}): string {
  const sandbox = t.innerSandbox ?? INNER_SANDBOX[mode];
  const meta = t.noMetaFrameSrc
    ? ""
    : `<meta http-equiv="Content-Security-Policy" content="frame-src 'self'">`;
  const script = mode === "static" ? SHIM_SCRIPT : SHIM_INTERACTIVE_SCRIPT;
  const bridge = mode === "static" ? "" : bridgeAttributes(t);
  return (
    `<!doctype html><html data-mode="${mode}" data-app-origin="${attrEscape(appOrigin)}" data-sandbox="${attrEscape(sandbox)}"` +
    `${t.noSourceCheck ? ' data-source-check="off"' : ""}${bridge}><head><meta charset="utf-8">${meta}` +
    `<meta http-equiv="x-dns-prefetch-control" content="off"><title>shim</title>` +
    "<style>html,body{margin:0;height:100%}#artifact-frame{display:block;border:0;width:100%;height:100%}</style>" +
    `</head><body><script>${script}</script></body></html>`
  );
}

export function shimHeaders(
  mode: RenderMode,
  appOrigin: string,
  t: UnsafeTestOverrides = {},
): Record<string, string> {
  const frameSrc = t.noHeaderFrameSrc ? "*" : "'self'";
  let csp =
    mode === "static"
      ? staticShimCsp(appOrigin, SHIM_SCRIPT_HASH, { frameSrc, commentScriptHash: COMMENT_PAGE_SCRIPT_HASH })
      : interactiveShimCsp(appOrigin, { frameSrc });
  if (t.permissiveShimCsp) csp = `default-src * 'unsafe-inline' data: blob:; frame-ancestors ${appOrigin}`;
  if (t.anyFrameAncestors) csp = csp.replace(/frame-ancestors [^;]+/, "frame-ancestors *");
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp,
    "permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-read=(), display-capture=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-dns-prefetch-control": "off",
    "cache-control": "no-store",
  };
}
