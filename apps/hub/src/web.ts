// Serving the built web app (apps/web, built by Vite into WEB_DIST): the page routes return
// index.html with the front end's configuration in a <meta> tag, and /assets/* serves files
// under WEB_DIST/assets only. Nothing here decides who may load a page; app.ts does.

import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { type Config, DEFAULT_DWS_DOCUMENT_ENGINE_CSP_SOURCES } from "./config.js";

/**
 * Headers on every page response (index.html, and the "not built" page). With the PDF viewer
 * wired in (`pdfViewer`), the policy also lets the page fetch from the configured Document
 * Engine origins and show the page images the SDK draws as blob: URLs; nothing else is widened.
 * No WebSocket source, PDF markup's edit mode included: Instant tries a WebSocket, is refused,
 * and syncs without it (live check, 2026-11-23). See ARCHITECTURE.md for the evidence
 * behind each addition.
 */
export function pageHeaders(
  config: Pick<Config, "contentFrameSrc" | "dwsDocumentEngineOrigins">,
  opts: { pdfViewer?: boolean } = {},
): Record<string, string> {
  const engines = opts.pdfViewer
    ? config.dwsDocumentEngineOrigins.length > 0
      ? config.dwsDocumentEngineOrigins
      : DEFAULT_DWS_DOCUMENT_ENGINE_CSP_SOURCES
    : [];
  const connect = ["'self'", ...engines].join(" ");
  const frameSrc = config.contentFrameSrc;
  return {
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      opts.pdfViewer ? "img-src 'self' data: blob:" : "img-src 'self' data:",
      "font-src 'self' data:",
      `connect-src ${connect}`,
      `frame-src 'self' ${frameSrc}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; "),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), display-capture=()",
    // no-transform: Cloudflare, in front of APP_ORIGIN, does not inject its Web Analytics
    // beacon into a response that carries it (Cloudflare's documentation; not seen live yet).
    // The beacon is refused by script-src 'self' anyway; this keeps the page as the hub sent it.
    "Cache-Control": "no-store, no-transform",
  };
}

const attrEscape = (v: string) =>
  v
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** Always static. No item lookup or sign-in is needed to diagnose a broken address. */
export function unavailablePage(brandName: string, target: string | null): string {
  const brand = attrEscape(brandName);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link unavailable · ${brand}</title>
<style>
  :root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}
  body{display:grid;place-items:center;min-height:100svh;margin:0}
  main{max-width:28rem;overflow-wrap:anywhere;padding:1.5rem}
  h1{margin:1rem 0;font-size:clamp(1.6rem,5vw,2.2rem);line-height:1.15;letter-spacing:-.03em}
  nav{display:flex;align-items:center;flex-wrap:wrap;gap:1rem;margin-top:1.5rem}
  a{color:inherit;padding:.75rem 0;font-weight:600}
  .open{background:CanvasText;color:Canvas;border-radius:.5rem;padding:.75rem 1rem;text-decoration:none}
</style></head><body><main data-testid="link-unavailable">
<strong>${brand}</strong>
<h1>${target ? "This link contains extra text" : "This page isn’t available"}</h1>
<p>${target ? "The same artifact address appears twice. Open the clean link to continue with your existing access." : "Check the address or ask the sender for a new link."}</p>
<nav>${target ? `<a class="open" href="${attrEscape(target)}">Open artifact</a>` : ""}<a href="/">Back to the library</a></nav>
</main></body></html>`;
}

/** What the front end reads from `<meta name="ah-config">` before its first API call. */
export function pageConfig(config: Pick<Config, "authMode" | "appOrigin"> & { brandName?: string }) {
  return {
    authMode: config.authMode,
    appOrigin: config.appOrigin,
    ...(config.brandName ? { brandName: config.brandName } : {}),
  };
}

/**
 * index.html with the config meta inserted as the first child of <head>. Returns null when
 * the document has no <head> start tag (not a page this hub can configure).
 */
export function injectConfig(
  indexHtml: string,
  config: Pick<Config, "authMode" | "appOrigin"> & { brandName?: string },
): string | null {
  const head = /<head(\s[^>]*)?>/i.exec(indexHtml);
  if (!head) return null;
  const meta = `<meta name="ah-config" content="${attrEscape(JSON.stringify(pageConfig(config)))}">`;
  const at = head.index + head[0].length;
  return indexHtml.slice(0, at) + meta + indexHtml.slice(at);
}

export type PageResult = { status: 200; html: string } | { status: 503 | 500; text: string };

export const WEB_NOT_BUILT = "web app not built\n\nBuild apps/web (or set WEB_DIST) and reload.\n";

/** Reads index.html on every request, so a rebuild needs no restart. */
export async function loadPage(
  config: Pick<Config, "webDist" | "authMode" | "appOrigin"> & { brandName?: string },
): Promise<PageResult> {
  let raw: string;
  try {
    raw = await readFile(join(config.webDist, "index.html"), "utf8");
  } catch {
    return { status: 503, text: WEB_NOT_BUILT };
  }
  const html = injectConfig(raw, config);
  if (html === null) return { status: 500, text: "web app index.html has no <head>\n" };
  return { status: 200, html };
}

export interface WebEditionCapabilities {
  /** False for the OSS web application, which does not include the Viewer SDK. */
  nutrientViewers: boolean;
}

/**
 * Reads the build-time web edition manifest (`viewer-edition.json`).
 * Fails closed (`{ nutrientViewers: false }`) when absent, unreadable, or malformed so an
 * OSS bundle (or older bundle without a manifest) never advertises or issues Nutrient viewer
 * sessions or grants.
 */
export async function loadWebEdition(webDist: string): Promise<WebEditionCapabilities> {
  try {
    const raw = await readFile(join(webDist, "viewer-edition.json"), "utf8");
    const parsed = JSON.parse(raw) as { nutrientViewers?: unknown };
    return {
      nutrientViewers: parsed !== null && typeof parsed === "object" && parsed.nutrientViewers === true,
    };
  } catch {
    return { nutrientViewers: false };
  }
}

/** The asset types served, by extension. Anything else is 404. */
export const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

// One path segment of an asset name as Vite writes it: no dot first (no dotfiles, no `..`),
// nothing that needs percent-encoding, no separators of any kind.
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * Resolves a request path under `root`, or null. `rawPath` is the still-encoded URL path
 * after the mount point (e.g. `index-abc.js` or `fonts/x.woff2`). Refuses anything encoded,
 * dot segments, dotfiles, empty segments, unknown extensions, non-files, and anything whose
 * real path (after symlinks) is outside `root`.
 */
export async function resolveStaticFile(
  root: string,
  rawPath: string,
  extraTypes?: Record<string, string>,
): Promise<{ path: string; type: string; size: number } | null> {
  const segments = rawPath.split("/");
  if (segments.length === 0 || segments.length > 8) return null;
  if (!segments.every((s) => s.length <= 255 && SEGMENT.test(s))) return null;
  const ext = extname(segments[segments.length - 1] as string).toLowerCase();
  const type = ASSET_TYPES[ext] ?? extraTypes?.[ext];
  if (!type) return null;
  try {
    const realRoot = await realpath(root);
    const real = await realpath(join(realRoot, ...segments));
    if (!real.startsWith(realRoot + sep)) return null;
    const info = await stat(real);
    if (!info.isFile()) return null;
    return { path: real, type, size: info.size };
  } catch {
    return null;
  }
}

export const ASSET_CACHE = "public, max-age=31536000, immutable";
