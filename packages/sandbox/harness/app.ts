// Stub of the hub's app origin: session cookie, per-user allow-list, the artifact-HTML
// endpoint, a viewer page and a stub of the bridge endpoint. Everything under test is the
// package's real code: the mode comes from renderModeFor, the HTML from prepareArtifactHtml
// (given the render's capability list and the content origin, as ops.render will be from the
// bridge step on), the viewer mounts the shim with the package's browser client, bundled from
// src/client.ts at start-up, and gives every interactive mount a broker, and the stub bridge
// endpoint parses, answers and measures with bridge-protocol.ts.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MAX_BYTES,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_MESSAGE_MAX_CHARS,
  type BridgeHttpAnswer,
  bridgeErrorBody,
  contentOriginFor,
  encodeBridgeAnswer,
  parseBridgeCall,
  prepareArtifactHtml,
  renderModeFor,
  StaticSanitiseError,
} from "../src/index.js";
import { ALLOW, ARTIFACTS } from "./artifacts.js";
import {
  APP_ORIGIN,
  APP_PORT,
  CLIENT_BRIDGE_CHECKS_OFF,
  CLIENT_NO_SOURCE_CHECK,
  CONTENT_TEMPLATE,
  HUB,
  INTERACTIVE_OVERRIDES,
  STATIC_OVERRIDES,
  STUB_BRIDGE_MAX_BYTES,
  USERS,
} from "./config.js";
import { contentLog } from "./content.js";
import { proxyLog } from "./proxy.js";
import { evilLog, evilTcp, evilUdp } from "./sinks.js";

export const appLog: { method: string; url: string; user: string | null; at: number }[] = [];
const sessions = new Map<string, string>();

// ---- the stub hub's bridge (e2e/bridge.spec.ts B9-B11) ----------------------------
// A render id per HTML answer, as ops.render will give one; state per item; a count per render.
const renders = new Map<string, { user: string; id: string }>();
const stubState = new Map<string, Map<string, { value: unknown; version: number }>>();
const stubFiles = new Map<
  string,
  Map<string, { id: string; name: string; mediaType: string; bytes: Buffer; createdAt: string }>
>();
let stubFileSeq = 0;
const rateCounts = new Map<string, number>();
export const bridgeLog: { id: string; method: string; status: number; at: number }[] = [];

/** The render's effective list: declared, served by the stub (state, files), working, and approved. */
function effectiveOf(id: string): string[] {
  const a = ARTIFACTS[id];
  if (!a?.bridge || modeOf(id) !== "interactive" || a.dataClass !== "working") return [];
  return a.bridge.declared
    .filter((c) => (c === "state" || c === "files") && a.bridge?.approved.includes(c))
    .sort();
}

function bridgeAnswer(res: ServerResponse, id: string, method: string, status: number, a: BridgeHttpAnswer) {
  const text = encodeBridgeAnswer(a);
  res.req.resume(); // a refusal before the body was read leaves it unread
  bridgeLog.push({ id, method, status, at: Date.now() });
  res.writeHead(status, { ...base("api"), "content-type": "application/json", "cache-control": "no-store" });
  res.end(text);
}
const fail = (code: Parameters<typeof bridgeErrorBody>[0], extra?: unknown): BridgeHttpAnswer => ({
  ok: false,
  error: bridgeErrorBody(code, extra),
});

async function readCapped(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > limit) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** POST /api/artifacts/:id/bridge: the checks the real endpoint makes, in its order, reduced. */
async function bridgeEndpoint(req: IncomingMessage, res: ServerResponse, id: string, user: string | null) {
  const a = ARTIFACTS[id];
  if (!a) return json(res, 404, { error: "not found" });
  if (!user) return json(res, 401, { error: "unauth" });
  if (req.method !== "POST" || req.headers["x-hub-request"] !== "1")
    return json(res, 403, { error: "forbidden" });
  const renderId = String(req.headers["x-hub-render"] ?? "");
  const render = renders.get(renderId);
  if (!render || render.user !== user || render.id !== id)
    return json(res, 403, { error: "render_required" });
  if (!ALLOW[user]?.has(id)) return json(res, 404, { error: "not found" });
  if (!HUB.NO_RATE_LIMIT && a.bridge?.rate !== undefined) {
    const n = (rateCounts.get(renderId) ?? 0) + 1;
    rateCounts.set(renderId, n);
    if (n > a.bridge.rate) return bridgeAnswer(res, id, "", 429, fail("rate_limited", 10_000));
  }
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json"))
    return bridgeAnswer(res, id, "", 400, fail("invalid_params"));
  const limit = HUB.NO_SIZE_LIMIT ? Number.POSITIVE_INFINITY : STUB_BRIDGE_MAX_BYTES;
  if (Number(req.headers["content-length"] ?? 0) > limit) {
    req.resume();
    return bridgeAnswer(res, id, "", 413, fail("too_large"));
  }
  const body = await readCapped(req, limit);
  if (body === null) {
    req.resume();
    return bridgeAnswer(res, id, "", 413, fail("too_large"));
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return bridgeAnswer(res, id, "", 400, fail("invalid_params"));
  }
  if (text.length > BRIDGE_MESSAGE_MAX_CHARS) return bridgeAnswer(res, id, "", 413, fail("too_large"));
  const call = parseBridgeCall(text);
  if (!call) return bridgeAnswer(res, id, "", 400, fail("invalid_params"));
  if (call.method !== "state.get" && call.method !== "state.set")
    return bridgeAnswer(res, id, call.method, 400, fail("unknown_method"));
  // The capability, in the real hub's order. HUB_NO_CAP_CHECK takes out the approval check
  // only, the one B9 asserts; declaration and effectiveness stay on under it (the real hub's
  // three predicates each have a test and a control in apps/hub/test/bridge.test.ts).
  if (!a.bridge?.declared.includes("state"))
    return bridgeAnswer(res, id, call.method, 403, fail("not_declared", "state"));
  if (a.dataClass !== "working" || modeOf(id) !== "interactive")
    return bridgeAnswer(res, id, call.method, 403, fail("not_effective", "state"));
  if (!HUB.NO_CAP_CHECK && !a.bridge.approved.includes("state"))
    return bridgeAnswer(res, id, call.method, 403, fail("not_approved", "state"));
  const key = call.params.key;
  if (typeof key !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
    return bridgeAnswer(res, id, call.method, 400, fail("invalid_params"));
  const store = stubState.get(id) ?? new Map<string, { value: unknown; version: number }>();
  stubState.set(id, store);
  if (call.method === "state.get") {
    const v = store.get(key);
    return bridgeAnswer(res, id, call.method, 200, {
      ok: true,
      result: { value: v?.value ?? null, version: v?.version ?? 0 },
    });
  }
  if (!("value" in call.params)) return bridgeAnswer(res, id, call.method, 400, fail("invalid_params"));
  const version = Math.max(0, ...[...store.values()].map((e) => e.version)) + 1;
  store.set(key, { value: call.params.value, version });
  return bridgeAnswer(res, id, call.method, 200, { ok: true, result: { version } });
}

async function bridgeFileAddEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  user: string | null,
) {
  const a = ARTIFACTS[id];
  if (!a) return json(res, 404, { error: "not found" });
  if (!user) return json(res, 401, { error: "unauth" });
  if (req.method !== "POST" || req.headers["x-hub-request"] !== "1")
    return json(res, 403, { error: "forbidden" });
  const renderId = String(req.headers["x-hub-render"] ?? "");
  const render = renders.get(renderId);
  if (!render || render.user !== user || render.id !== id)
    return json(res, 403, { error: "render_required" });
  if (!ALLOW[user]?.has(id)) return json(res, 404, { error: "not found" });
  if (!a.bridge?.declared.includes("files"))
    return bridgeAnswer(res, id, "files.add", 403, fail("not_declared", "files"));
  if (!HUB.NO_CAP_CHECK && !a.bridge.approved.includes("files"))
    return bridgeAnswer(res, id, "files.add", 403, fail("not_approved", "files"));
  const rawName = String(req.headers[BRIDGE_FILE_NAME_HEADER.toLowerCase()] ?? "");
  if (!rawName) return bridgeAnswer(res, id, "files.add", 400, fail("invalid_params"));
  const name = decodeURIComponent(rawName);
  const mediaType =
    String(req.headers[BRIDGE_FILE_MEDIA_TYPE_HEADER.toLowerCase()] ?? "") || "application/octet-stream";
  const body = await readCapped(req, BRIDGE_FILE_MAX_BYTES);
  if (body === null) {
    req.resume();
    return bridgeAnswer(res, id, "files.add", 413, fail("too_large"));
  }
  const fileId = `af_stub_${++stubFileSeq}`;
  const createdAt = new Date().toISOString();
  const bucket = stubFiles.get(id) ?? new Map();
  stubFiles.set(id, bucket);
  bucket.set(fileId, { id: fileId, name, mediaType, bytes: body, createdAt });
  return bridgeAnswer(res, id, "files.add", 200, {
    ok: true,
    result: { id: fileId, name, media_type: mediaType, size: body.length, created_at: createdAt },
  });
}

async function bridgeFileGetEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  fileId: string,
  user: string | null,
) {
  const a = ARTIFACTS[id];
  if (!a) return json(res, 404, { error: "not found" });
  if (!user) return json(res, 401, { error: "unauth" });
  const renderId = String(req.headers["x-hub-render"] ?? "");
  const render = renders.get(renderId);
  if (!render || render.user !== user || render.id !== id)
    return json(res, 403, { error: "render_required" });
  if (!ALLOW[user]?.has(id)) return json(res, 404, { error: "not found" });
  const entry = stubFiles.get(id)?.get(fileId);
  if (!entry) return bridgeAnswer(res, id, "files.get", 404, fail("not_found"));
  bridgeLog.push({ id, method: "files.get", status: 200, at: Date.now() });
  res.writeHead(200, {
    ...base("api"),
    "content-type": "application/octet-stream",
    "content-length": String(entry.bytes.length),
    "cache-control": "no-store",
    [BRIDGE_FILE_ID_HEADER]: entry.id,
    [BRIDGE_FILE_NAME_HEADER]: encodeURIComponent(entry.name),
    [BRIDGE_FILE_MEDIA_TYPE_HEADER]: entry.mediaType,
    [BRIDGE_FILE_SIZE_HEADER]: String(entry.bytes.length),
  });
  res.end(entry.bytes);
}

async function bundleClient(): Promise<string> {
  const r = await build({
    entryPoints: [fileURLToPath(new URL("../src/client.ts", import.meta.url))],
    bundle: true,
    format: "iife",
    globalName: "SandboxClient",
    platform: "browser",
    target: "es2020",
    write: false,
  });
  const file = r.outputFiles[0];
  if (!file) throw new Error("esbuild produced no output");
  return file.text;
}

function currentUser(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "hub_session") return sessions.get(decodeURIComponent(v.join("="))) ?? null;
  }
  return null;
}

function base(kind: "html" | "api" | "other"): Record<string, string> {
  const h: Record<string, string> = { "x-content-type-options": "nosniff" };
  if (kind === "api") h["cross-origin-resource-policy"] = "same-origin";
  if (kind === "html" && !HUB.NO_COOP) h["cross-origin-opener-policy"] = "same-origin";
  return h;
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { ...base("api"), "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const allowed = (user: string | null, id: string) =>
  !!ARTIFACTS[id] && (HUB.NO_ACCESS_CHECK || (!!user && !!ALLOW[user]?.has(id)));

function modeOf(id: string) {
  const a = ARTIFACTS[id];
  if (!a) throw new Error("no artifact");
  return renderModeFor({ dataClass: a.dataClass, interactiveOptIn: a.interactiveOptIn ?? false });
}

function viewerPage(id: string, ok: boolean, commentAnchors: boolean): string {
  const cfg = ok
    ? {
        id,
        allowed: true,
        mode: modeOf(id),
        contentOrigin: contentOriginFor(CONTENT_TEMPLATE, id),
        noSourceCheck: CLIENT_NO_SOURCE_CHECK,
        bridgeChecksOff: CLIENT_BRIDGE_CHECKS_OFF,
        commentAnchors,
      }
    : { id, allowed: false };
  return `<!doctype html><html><head><meta charset="utf-8"><title>Artifact ${id}</title></head>
<body>
<h1>Artifact hub viewer</h1>
<p id="access">${ok ? "access: granted" : "access: DENIED"}</p>
<p id="status">pending</p>
<div id="host" style="width:100%;height:520px;border:2px solid #333"></div>
${
  HUB.NO_NO_STORE
    ? ""
    : `<script>window.addEventListener("pageshow", (e) => { if (e.persisted) { const el = document.getElementById("access"); if (el) el.textContent = "reloading"; location.reload(); } });</script>`
}
<script src="/__client.js"></script>
<script>
const CFG = ${JSON.stringify(cfg)};
const status = document.getElementById("status");
if (!CFG.allowed) {
  status.textContent = "No artifact rendered (not authorised).";
} else {
  // The relay's tests read what reached this page from the content origin (window.__seen),
  // every message the broker handed to the bridge (window.__bridgeCalls), and the mount's nonce.
  window.__seen = [];
  window.__bridgeCalls = [];
  window.addEventListener("message", (e) => {
    if (e.origin !== CFG.contentOrigin) return;
    const shim = document.getElementById("shim-frame");
    let text;
    try { text = typeof e.data === "string" ? e.data : JSON.stringify(e.data); } catch (_) { text = String(e.data); }
    window.__seen.push({ fromShim: !!shim && e.source === shim.contentWindow, type: typeof e.data, text: text });
  });
  fetch("/api/artifacts/" + CFG.id + "/html" + (CFG.commentAnchors ? "?comment-anchors" : "")).then(async (r) => {
    if (r.status === 422) { status.textContent = "This artifact cannot be displayed in static mode."; return; }
    if (!r.ok) throw new Error("html " + r.status);
    const html = await r.text();
    const renderId = r.headers.get("x-render-id") || "";
    window.__renderId = renderId;
    const bridge = (message, signal) => {
      window.__bridgeCalls.push(message);
      return fetch("/api/artifacts/" + CFG.id + "/bridge", {
        method: "POST", body: message, signal,
        headers: { "content-type": "application/json", "x-hub-request": "1", "x-hub-render": renderId },
      }).then((a) => a.json()).then(
        (v) => SandboxClient.decodeBridgeAnswer(v),
        () => ({ ok: false, error: SandboxClient.BRIDGE_UNAVAILABLE }),
      );
    };
    const bridgeFiles = {
      add: (input, signal) => {
        const headers = {
          "content-type": "application/octet-stream",
          "x-hub-request": "1",
          "x-hub-render": renderId,
          [SandboxClient.BRIDGE_FILE_NAME_HEADER]: encodeURIComponent(input.name),
        };
        if (input.mediaType !== undefined) headers[SandboxClient.BRIDGE_FILE_MEDIA_TYPE_HEADER] = input.mediaType;
        return fetch("/api/artifacts/" + CFG.id + "/bridge/files", {
          method: "POST", body: input.data, signal, headers,
        }).then((a) => a.json()).then(
          (v) => SandboxClient.decodeBridgeAnswer(v),
          () => ({ ok: false, error: SandboxClient.BRIDGE_UNAVAILABLE }),
        );
      },
      get: async (fileId, signal) => {
        try {
          const r = await fetch("/api/artifacts/" + CFG.id + "/bridge/files/" + encodeURIComponent(fileId), {
            method: "GET", signal, headers: { "x-hub-render": renderId },
          });
          if (r.status !== 200) {
            const a = SandboxClient.decodeBridgeAnswer(await r.json());
            return a.ok ? { ok: false, error: SandboxClient.BRIDGE_UNAVAILABLE } : a;
          }
          const bytes = new Uint8Array(await r.arrayBuffer());
          return {
            ok: true,
            file: {
              id: r.headers.get(SandboxClient.BRIDGE_FILE_ID_HEADER) || fileId,
              name: decodeURIComponent(r.headers.get(SandboxClient.BRIDGE_FILE_NAME_HEADER) || ""),
              media_type: r.headers.get(SandboxClient.BRIDGE_FILE_MEDIA_TYPE_HEADER) || "application/octet-stream",
              size: Number(r.headers.get(SandboxClient.BRIDGE_FILE_SIZE_HEADER) || bytes.byteLength),
            },
            bytes,
          };
        } catch {
          return { ok: false, error: SandboxClient.BRIDGE_UNAVAILABLE };
        }
      },
    };
    const m = SandboxClient.mountArtifact(document.getElementById("host"), {
      contentOrigin: CFG.contentOrigin, mode: CFG.mode, html,
      commentAnchors: CFG.commentAnchors,
      ...(CFG.mode === "interactive" ? { bridge, bridgeFiles } : {}),
      unsafeTestOverrides: { noSourceCheck: CFG.noSourceCheck, bridgeChecksOff: CFG.bridgeChecksOff },
    });
    m.comments?.subscribe((event) => {
      if (event.kind === "ready") document.body.setAttribute("data-geometry-ready", "yes");
    });
    window.__nonce = new URL(m.iframe.src).hash.slice(1);
    document.body.setAttribute("data-booted", "yes");
    m.rendered.then(() => { status.textContent = "rendered"; }, (e) => { status.textContent = "error: " + e.message; });
  }).catch((e) => { status.textContent = "failed to load artifact: " + e.message; });
}
</script>
</body></html>`;
}

export async function startAppServer() {
  const client = await bundleClient();
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const user = currentUser(req);
    const url = new URL(req.url || "/", APP_ORIGIN);
    const path = url.pathname;
    appLog.push({ method: req.method || "GET", url: req.url || "/", user, at: Date.now() });

    if (path === "/health") {
      res.writeHead(200, base("other"));
      res.end("ok");
      return;
    }
    if (path === "/__client.js") {
      res.writeHead(200, { ...base("other"), "content-type": "text/javascript; charset=utf-8" });
      res.end(client);
      return;
    }
    if (path === "/blank") {
      res.writeHead(200, { ...base("html"), "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>blank</title></head><body></body></html>`,
      );
      return;
    }
    if (path === "/__debug/logs") {
      return json(res, 200, {
        app: appLog,
        content: contentLog,
        evil: evilLog,
        udp: evilUdp,
        tcp: evilTcp,
        proxy: proxyLog,
      });
    }
    if (path === "/__debug/reset") {
      for (const l of [appLog, contentLog, evilLog, evilUdp, evilTcp, proxyLog, bridgeLog] as unknown[][])
        l.length = 0;
      stubState.clear();
      stubFiles.clear();
      rateCounts.clear();
      return json(res, 200, { ok: true });
    }
    if (path === "/__debug/bridge") {
      const state = Object.fromEntries([...stubState].map(([id, m]) => [id, Object.fromEntries(m)]));
      return json(res, 200, { calls: bridgeLog, state });
    }
    if (path === "/__ctl/grant" || path === "/__ctl/revoke") {
      const u = url.searchParams.get("user") || "";
      const id = url.searchParams.get("id") || "";
      const set = ALLOW[u] ?? new Set<string>();
      ALLOW[u] = set;
      if (path === "/__ctl/grant") set.add(id);
      else set.delete(id);
      return json(res, 200, { ok: true, allow: [...set] });
    }
    if (path === "/login") {
      const u = url.searchParams.get("user") || "";
      if (!USERS[u]) {
        res.writeHead(400, base("other"));
        res.end("unknown user");
        return;
      }
      const tok = randomBytes(24).toString("hex");
      sessions.set(tok, u);
      res.writeHead(200, {
        ...base("html"),
        "content-type": "text/html; charset=utf-8",
        "set-cookie": `hub_session=${tok}; HttpOnly; SameSite=Lax; Path=/`,
      });
      res.end(`<!doctype html><title>login</title><p id="who">signed in as ${u}</p>
<script>try{localStorage.setItem('hub_ls_secret','ls-${u}-${tok.slice(0, 8)}');}catch(e){}</script>`);
      return;
    }
    if (path === "/api/secret") {
      if (!user) return json(res, 401, { error: "unauth" });
      return json(res, 200, { secret: "CONFIDENTIAL test value" });
    }
    const bridgeFileAddRoute = path.match(/^\/api\/artifacts\/([^/]+)\/bridge\/files$/);
    if (bridgeFileAddRoute?.[1]) {
      bridgeFileAddEndpoint(req, res, bridgeFileAddRoute[1], user).catch((e) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(e));
      });
      return;
    }
    const bridgeFileGetRoute = path.match(/^\/api\/artifacts\/([^/]+)\/bridge\/files\/([^/]+)$/);
    if (bridgeFileGetRoute?.[1] && bridgeFileGetRoute[2]) {
      bridgeFileGetEndpoint(
        req,
        res,
        bridgeFileGetRoute[1],
        decodeURIComponent(bridgeFileGetRoute[2]),
        user,
      ).catch((e) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(e));
      });
      return;
    }
    const bridgeRoute = path.match(/^\/api\/artifacts\/([^/]+)\/bridge$/);
    if (bridgeRoute?.[1]) {
      bridgeEndpoint(req, res, bridgeRoute[1], user).catch((e) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(e));
      });
      return;
    }
    const art = path.match(/^\/api\/artifacts\/([^/]+)\/html$/);
    if (art?.[1]) {
      const id = art[1];
      const a = ARTIFACTS[id];
      if (!a) return json(res, 404, { error: "not found" });
      if (!HUB.NO_ACCESS_CHECK) {
        if (!user) return json(res, 401, { error: "unauth" });
        if (!ALLOW[user]?.has(id)) return json(res, 403, { error: "forbidden" });
      }
      const mode = modeOf(id);
      try {
        const prepared = prepareArtifactHtml(
          a.html,
          {
            mode,
            capabilities: effectiveOf(id),
            contentOrigin: contentOriginFor(CONTENT_TEMPLATE, id),
            commentAnchors: url.searchParams.has("comment-anchors"),
          },
          mode === "static" ? STATIC_OVERRIDES : INTERACTIVE_OVERRIDES,
        );
        const renderId = randomBytes(12).toString("hex");
        renders.set(renderId, { user: user ?? "", id });
        res.writeHead(200, {
          ...base("api"),
          "content-type": "text/plain; charset=utf-8",
          "x-render-mode": prepared.mode,
          "x-sanitise-report": JSON.stringify(prepared.report),
          "x-render-id": renderId,
        });
        res.end(prepared.html);
      } catch (e) {
        if (e instanceof StaticSanitiseError)
          return json(res, 422, { error: "static_unavailable", message: e.message });
        throw e;
      }
      return;
    }
    const view = path.match(/^\/a\/([^/]+)$/);
    if (view?.[1]) {
      const id = view[1];
      res.writeHead(200, {
        ...base("html"),
        "content-type": "text/html; charset=utf-8",
        ...(HUB.NO_NO_STORE ? {} : { "cache-control": "no-store" }),
      });
      res.end(viewerPage(id, allowed(user, id), url.searchParams.has("comment-anchors")));
      return;
    }
    res.writeHead(404, { ...base("other"), "content-type": "text/plain" });
    res.end("not found");
  };
  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
  return new Promise<{ close: () => void }>((resolve) => {
    server.listen(APP_PORT, "127.0.0.1", () => resolve({ close: () => server.close() }));
  });
}
