// Content-origin request handler, Web-standard and framework-neutral: the hub mounts it for
// requests whose Host is a content host. It serves only the two static shim documents. It
// never sets a cookie and never serves artifact bytes; everything else is 404.

import type { RenderMode } from "./modes.js";
import { parseContentHost } from "./origins.js";
import { SHIM_PATHS, shimDocument, shimHeaders } from "./shim.js";
import type { UnsafeTestOverrides } from "./testOverrides.js";

export interface ContentHandlerOptions {
  /** The hub app's origin, the only allowed embedder and message sender. */
  appOrigin: string;
  /** e.g. `https://{label}.<content domain>`; see origins.ts. */
  contentOriginTemplate: string;
}

const notFound = () =>
  new Response("not found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });

export function createContentHandler(
  options: ContentHandlerOptions,
  unsafeTestOverrides: { static?: UnsafeTestOverrides; interactive?: UnsafeTestOverrides } = {},
): (request: Request) => Response {
  const appOrigin = new URL(options.appOrigin).origin;
  const docs = new Map<string, { mode: RenderMode; body: string; headers: Record<string, string> }>();
  for (const mode of ["static", "interactive"] as const) {
    docs.set(SHIM_PATHS[mode], {
      mode,
      body: shimDocument(mode, appOrigin, unsafeTestOverrides[mode]),
      headers: shimHeaders(mode, appOrigin, unsafeTestOverrides[mode]),
    });
  }
  return (request: Request) => {
    const url = new URL(request.url);
    const host = request.headers.get("host") ?? url.host;
    if (parseContentHost(host, options.contentOriginTemplate) === null) return notFound();
    if (request.method !== "GET" && request.method !== "HEAD") return notFound();
    const doc = docs.get(url.pathname);
    if (!doc) return notFound();
    return new Response(request.method === "HEAD" ? null : doc.body, { status: 200, headers: doc.headers });
  };
}
