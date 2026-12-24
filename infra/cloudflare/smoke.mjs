// Local integration only. Route all outbound HTTP to a synthetic identity provider.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { connect, migrateDatabase } from "../../packages/core/src/db/client.ts";
import { nativeMcpHeaders, nativeMcpRequest } from "../../apps/hub/test/mcp-client.ts";

const req = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = req(join(process.env.TOOL_DIR, "miniflare"));
const url = process.env.TEST_DATABASE_URL;
assert.equal(new URL(url).hostname, "127.0.0.1");
const handle = connect(url, { max: 1 });
try {
  await migrateDatabase(handle.db);
} finally {
  await handle.close();
}
const out = process.argv[2];
const inventory = JSON.parse(readFileSync(join(out, "inventory.json")));
const types = {
  "application/javascript+module": "ESModule",
  "text/plain": "Text",
  "application/octet-stream": "Data",
};
const id = "0123456789abcdef01234567";
const origin = `https://nhub-${id}.a-b.workers.dev`;
const owner = "owner@example.test";
let email = owner;
let redirectToken = false;
let unexpectedRequests = 0;
const fixture = () => randomBytes(32).toString("hex");
const opts = {
  compatibilityDate: inventory.compatibility_date,
  compatibilityFlags: inventory.compatibility_flags,
  name: "hub",
  modulesRoot: out,
  // Miniflare rewrites Host and its control-plane proxy filters cross-origin requests.
  // Supply the simulated edge headers solely in this local test entry point.
  modules: [{
    type: "ESModule", path: join(out, "test.mjs"),
    contents: `import hub from "./index.mjs";
      export default { fetch(request, env, ctx) {
        const headers = new Headers(request.headers);
        headers.set("host", headers.get("x-fixture-host") ?? new URL(request.url).host);
        headers.delete("x-fixture-host");
        if (headers.has("x-fixture-origin")) headers.set("origin", headers.get("x-fixture-origin"));
        headers.delete("x-fixture-origin");
        return hub.fetch(new Request(request, { headers }), env, ctx);
      }};`,
  }, ...inventory.modules.map((m) => ({ type: types[m.mime], path: join(out, m.path) }))],
  r2Buckets: ["FILES"],
  hyperdrives: { DB: url },
  bindings: {
    APP_ORIGIN: origin, APP_VERSION: "0.0.0", OIDC_CLIENT_ID: "fixture",
    OIDC_CLIENT_SECRET: fixture(), SESSION_SECRET: fixture(),
    GITHUB_ALLOWED_EMAILS: owner, ADMIN_EMAILS: owner, ALLOWED_EMAIL_DOMAINS: "example.test",
  },
  outboundService: (request) => {
    if (request.url === "https://github.com/login/oauth/access_token") {
      if (redirectToken) return Response.redirect("https://unexpected.example.test/", 307);
      return Response.json({ access_token: fixture(), token_type: "bearer" });
    }
    if (request.url === "https://api.github.com/user") return Response.json({ id: 502, name: "Owner" });
    if (request.url === "https://api.github.com/user/emails")
      return Response.json([{ email, primary: true, verified: true }]);
    unexpectedRequests++;
    return new Response(null, { status: 403 });
  },
};
const mf = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", port: 0, cf: false, workers: [opts] }));
try {
  await mf.ready;
  const service = await mf.getWorker("hub");
  const request = async (path, status, init = {}) => {
    const r = await service.fetch(origin + path, {
      redirect: "manual", ...init, headers: { Host: new URL(origin).host, ...init.headers },
    });
    assert.equal(r.status, status, path.split("?")[0] + " returned " + r.status);
    return r;
  };
  assert.equal((await service.fetch("https://preview.example.test/healthz")).status, 421);
  await request("/healthz", 421, { headers: { "x-fixture-host": "localhost:8080" } });
  const proof = await request("/.well-known/nhub-renderer", 200);
  assert.equal(proof.headers.has("set-cookie"), false);
  assert.deepEqual(await proof.json(), { origin, renderer: "xa-b" + id + "i", protocol: 1 });
  await request("/.well-known/nhub-renderer?x=1", 404);
  await request("/.well-known/nhub-renderer", 404, { method: "POST" });
  console.log("Exact origin and cookie-free proof passed");
  const health = await (await request("/healthz", 200)).json();
  assert.equal(health.version, "0.0.0-smoke");
  assert.equal(health.git_sha, "1a2b3c4");
  await request("/api/me", 401);
  const start = await request("/auth/login", 302);
  const login = async (response, status) => {
    const loc = new URL(response.headers.get("location"));
    assert.equal(loc.searchParams.get("redirect_uri"), origin + "/auth/callback");
    const cookie = response.headers.getSetCookie().find((s) => s.startsWith("__Host-ah_oidc_tx="));
    assert.ok(cookie);
    const callback = await service.fetch(origin + "/auth/callback?code=test&state=" + loc.searchParams.get("state"), {
      redirect: "manual", headers: { Host: new URL(origin).host, Cookie: cookie.split(";")[0] },
    });
    console.log("GitHub callback", callback.status);
    assert.equal(callback.status, status);
    return callback.headers.getSetCookie().find((s) => s.startsWith("__Host-ah_session_v2="))?.split(";")[0];
  };
  redirectToken = true;
  assert.ok(!(await login(start, 502)));
  assert.equal(unexpectedRequests, 0);
  redirectToken = false;
  const cookie = await login(await request("/auth/login", 302), 302);
  assert.ok(cookie);
  const headers = { Cookie: cookie, "x-fixture-origin": origin, "Content-Type": "application/json", "X-Hub-Request": "1" };
  const post = (payload) => ({ method: "POST", headers, body: JSON.stringify(payload) });
  await request("/api/me", 200, { headers });
  const config = await (await request("/api/config", 200, { headers })).json();
  assert.equal(config.features.guest_links, false);
  assert.equal(config.features.presence, false);
  assert.equal(config.features.connectors, false);
  await request("/api/org/features", 403, { ...post({ flag: "guest_links", enabled: true }), method: "PUT" });
  await request("/g/test", 404);
  await request("/api/tokens", 403, {
    ...post({ name: "denied", scopes: ["read"] }),
    headers: { ...headers, "x-fixture-origin": "https://wrong.example.test" },
  });
  const html = await (await request("/", 200, { headers })).text();
  assert.ok(html.includes("ah-config"));
  for (const [, path] of html.matchAll(/"(\/assets\/[^"]+)"/g)) await request(path, 200, { headers });
  assert.match(html, /\/assets\/index-.*\.js/);
  console.log("PostgreSQL health, anonymous denial, GitHub session, UI and static assets passed");
  const token = await (await request("/api/tokens", 201, post({ name: "test", scopes: ["read"] }))).json();
  const agent = { Authorization: "Bearer " + token.token };
  const mcp = await request("/mcp", 200, {
    method: "POST", headers: { ...agent, ...nativeMcpHeaders("resources/list") },
    body: JSON.stringify(nativeMcpRequest("resources/list")),
  });
  assert.deepEqual((await mcp.json()).result.resources.map((r) => r.uri), ["skill://artifact-hub/SKILL.md"]);
  for (const file of ["SKILL.md", "references/cli.md", "references/mcp.md"]) {
    const uri = "skill://artifact-hub/" + file;
    const read = await request("/mcp", 200, {
      method: "POST", headers: { ...agent, ...nativeMcpHeaders("resources/read"), "Mcp-Name": uri },
      body: JSON.stringify(nativeMcpRequest("resources/read", { uri })),
    });
    const text = (await read.json()).result.contents[0].text;
    assert.equal(text, readFileSync(join(out, "skills/artifact-hub", file), "utf8"));
  }
  console.log("MCP catalog and all three resource contents passed");
  const sample = "<h1>Sample</h1><script>window.unwanted = true</script>";
  let renderPath;
  for (const [data_class, mode] of [["working", "interactive"], ["confidential", "static"]]) {
    const publish = await request("/api/items", 201, post({ data_class, kind: "html", title: "Test", html: sample }));
    const { item } = await publish.json();
    const path = "/api/items/" + item.id + "/versions/current/";
    renderPath = path + "render";
    const result = await (await request(renderPath, 200, { headers })).json();
    assert.equal(result.content_origin, "https://xa-b" + id + "i" + item.id.toLowerCase() + ".avelyn.app");
    assert.equal(result.mode, mode);
    assert.ok(result.html.includes("Content-Security-Policy"));
    assert.equal(result.html.includes("window.unwanted"), mode === "interactive");
    const { rendition } = await (await request("/api/cli" + path.slice(4) + "markdown", 200, { headers: agent })).json();
    assert.equal(rendition.status, "ready");
    assert.equal(rendition.markdown.trim(), "# Sample");
    console.log(mode, "R2 publish, display preparation, exact renderer and Markdown passed");
  }
  const bucket = await mf.getR2Bucket("FILES", "hub");
  const { objects } = await bucket.list();
  assert.equal(objects.length, 2);
  const original = objects.find((o) => o.size === sample.length);
  assert.equal(await (await bucket.get(original.key)).text(), sample);
  await request("/api/items", 413, post({ kind: "html", title: "Large", html: "a".repeat(262145) }));
  await bucket.put(original.key, "x".repeat(sample.length));
  const corrupt = await service.fetch(origin + renderPath, { headers, redirect: "manual" });
  assert.ok(corrupt.status >= 500 && !(await corrupt.text()).includes("x".repeat(sample.length)));
  console.log("Same-size R2 corruption refused without returning bytes");
  email = "unlisted@example.test";
  assert.ok(!(await login(await request("/auth/login", 302), 403)));
  assert.equal(unexpectedRequests, 0);
  await request("/api/me", 401, { headers });
  console.log("R2 deduplication, size limit and same-domain bystander rejection passed");
} finally {
  await mf.dispose();
}
