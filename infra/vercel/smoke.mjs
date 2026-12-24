// Run only against the fresh PostgreSQL container created by smoke.sh.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
const pg = process.env.DATABASE_URL;
const origin = "https://nhub-" + "a".repeat(24) + ".vercel.app";
assert.equal(new URL(pg).hostname, "127.0.0.1");
const build = resolve(process.argv[2]);
const dir = join(build, ".vercel/output/functions/hub.func");
const helper = join(build, "helper.cjs");
for (let i = 0; i < 2; i++) {
  const m = spawnSync(process.execPath, [helper, "migrate"], { env: { DATABASE_URL: pg }, encoding: "utf8" });
  assert.equal(m.status, 0, "expected successful, idempotent migration");
}
const random = () => randomBytes(32).toString("hex");
Object.assign(process.env, {
  VERCEL_ENV: "production",
  APP_VERSION: "0.0.0",
  APP_ORIGIN: origin,
  BLOB_READ_WRITE_TOKEN: random(),
  SESSION_SECRET: random(),
  OIDC_CLIENT_ID: "fixture",
  OIDC_CLIENT_SECRET: random(),
  ALLOWED_EMAIL_DOMAINS: "example.test",
  ADMIN_EMAILS: "owner@example.test",
  GITHUB_ALLOWED_EMAILS: "owner@example.test",
});
const { default: app } = await import(pathToFileURL(join(dir, "index.mjs")));
// A transient startup failure must fail closed without poisoning every future request.
delete process.env.SESSION_SECRET;
assert.equal((await app.fetch(new Request(origin + "/healthz"))).status, 503);
process.env.SESSION_SECRET = random();
const healthy = await app.fetch(new Request(origin + "/healthz"));
assert.equal(healthy.status, 200);
const health = await healthy.json();
assert.equal(health.version, "0.0.0-smoke");
assert.equal(health.git_sha, "1a2b3c4");
console.log("Same-instance recovery after missing session configuration passed");
const checks = [
  ["/healthz", 200],
  ["/api/me", 401],
  ["/auth/login", 302],
  ["/.well-known/nhub-renderer", 200],
  ["/", 200],
];
for (const [path, expect] of checks) {
  const response = await app.fetch(new Request(origin + path));
  console.log(path, response.status);
  assert.equal(response.status, expect);
  if (path === "/auth/login") {
    const redirect = new URL(response.headers.get("location"));
    assert.equal(redirect.host, "github.com");
    assert.equal(redirect.searchParams.get("redirect_uri"), origin + "/auth/callback");
  }
  if (path === "/.well-known/nhub-renderer") {
    assert.equal(response.headers.get("content-type"), "application/json");
    assert(!response.headers.has("set-cookie"));
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { origin, renderer: "u" + "a".repeat(24) + "i", protocol: 1 });
  }
  if (path === "/") {
    assert.match(
      response.headers.get("content-security-policy"),
      /frame-src 'self' https:\/\/\*\.avelyn\.app/,
    );
    const html = await response.text();
    const asset = html.match(/src="(\/assets\/[^"]+\.js)"/);
    assert(asset);
    assert.equal((await app.fetch(new Request(origin + asset[1]))).status, 200);
  }
}
for (const name of ["wrong.vercel.app", "preview.example.org", "example.org"]) {
  assert.equal((await app.fetch(new Request("https://" + name + "/.well-known/nhub-renderer"))).status, 421);
  assert.equal((await app.fetch(new Request(origin + "/", { headers: { host: name } }))).status, 421);
}
assert.equal(
  (
    await app.fetch(
      new Request(origin + "/api/publish", { method: "POST", headers: { "content-length": "5000000" } }),
    )
  ).status,
  413,
);
process.env.VERCEL_ENV = "preview";
assert.equal((await app.fetch(new Request(origin + "/healthz"))).status, 421);
for (const [name, payload] of [
  ["html-markdown-worker", { bytes: new TextEncoder().encode("<p>Test text</p>"), maxOutputBytes: 4096 }],
  ["render-html-worker", { html: "<p>Test render</p>", options: { mode: "static", nonce: "fixture" } }],
]) {
  const worker = new Worker(pathToFileURL(join(dir, name + ".mjs")), { workerData: payload, env: {} });
  try {
    const result = await new Promise((yes, no) => {
      worker.once("message", yes);
      worker.once("error", no);
    });
    if (name === "html-markdown-worker") assert.match(new TextDecoder().decode(result.bytes), /Test text/);
    else assert.equal(result.status, "ready");
  } finally {
    await worker.terminate();
  }
}
console.log("Prebuilt migration, routing, static assets, isolation, upload cap and worker checks passed");
// The production singleton keeps its connection pool alive between calls.
process.exit(0);
