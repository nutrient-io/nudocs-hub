// Content-origin server: a thin node:http adapter around the package's real
// createContentHandler. It logs each request (for the "no cookies reach the content origin"
// check). HUB_CONTENT_SERVES_BYTES is a stub-hub negative control: it wrongly serves the
// artifact's bytes on a non-shim path.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createContentHandler, parseContentHost } from "../src/index.js";
import { ARTIFACTS } from "./artifacts.js";
import {
  APP_ORIGIN,
  CONTENT_PORT,
  CONTENT_TEMPLATE,
  HUB,
  INTERACTIVE_OVERRIDES,
  STATIC_OVERRIDES,
} from "./config.js";

export const contentLog: { host: string; url: string; cookie: string | undefined }[] = [];

const handler = createContentHandler(
  { appOrigin: APP_ORIGIN, contentOriginTemplate: CONTENT_TEMPLATE },
  { static: STATIC_OVERRIDES, interactive: INTERACTIVE_OVERRIDES },
);
// The relay's tests B2, B6 and B8 need a shim that differs from the real one in one thing. Each
// is served only on its own artifact's content origin; every other origin gets the real shim.
const variants = new Map(
  Object.entries(ARTIFACTS)
    .filter(([, a]) => a.shim)
    .map(([id, a]) => [
      id,
      createContentHandler(
        { appOrigin: APP_ORIGIN, contentOriginTemplate: CONTENT_TEMPLATE },
        { static: STATIC_OVERRIDES, interactive: { ...INTERACTIVE_OVERRIDES, ...a.shim } },
      ),
    ]),
);

async function handle(req: IncomingMessage, res: ServerResponse) {
  const host = req.headers.host || "";
  const url = req.url || "/";
  contentLog.push({ host, url, cookie: req.headers.cookie });
  if (url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  if (HUB.CONTENT_SERVES_BYTES && !url.startsWith("/__shim/")) {
    const label = parseContentHost(host, CONTENT_TEMPLATE);
    const art = label ? ARTIFACTS[label] : undefined;
    if (art) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(art.html);
      return;
    }
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const label = parseContentHost(host, CONTENT_TEMPLATE);
  const serve = (label && variants.get(label)) || handler;
  const response = serve(new Request(`http://${host}${url}`, { method: req.method, headers }));
  const out: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    out[k] = v;
  });
  res.writeHead(response.status, out);
  res.end(Buffer.from(await response.arrayBuffer()));
}

export function startContentServer() {
  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      res.writeHead(500);
      res.end(String(e));
    });
  });
  return new Promise<{ close: () => void }>((resolve) => {
    server.listen(CONTENT_PORT, "127.0.0.1", () => resolve({ close: () => server.close() }));
  });
}
