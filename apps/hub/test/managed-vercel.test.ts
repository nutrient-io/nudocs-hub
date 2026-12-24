import { randomBytes } from "node:crypto";
import { MemoryBlobStore } from "@artifact-hub/core";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { accountEmailAllowed } from "../src/auth.js";
import { itemContentOrigin, loadConfig, managedContentHostAllowed } from "../src/config.js";
import { useTestDatabase } from "./helpers.js";

const id = "0123456789abcdef01234567";
const origin = `https://nhub-${id}.vercel.app`;
const owner = "owner@example.test";
const t = useTestDatabase();
const env = {
  NODE_ENV: "production",
  APP_ORIGIN: origin,
  MANAGED_VERCEL_RENDERER: "1",
  CONTENT_ORIGIN_TEMPLATE: "https://{label}.avelyn.app",
  AUTH_MODE: "oidc",
  OIDC_PROVIDER: "github",
  OIDC_CLIENT_ID: "fixture",
  OIDC_CLIENT_SECRET: randomBytes(32).toString("hex"),
  SESSION_SECRET: randomBytes(32).toString("hex"),
  ALLOWED_EMAIL_DOMAINS: "example.test",
  GITHUB_ALLOWED_EMAILS: owner,
  ADMIN_EMAILS: owner,
  ORG_NAME: "NuDocs Hub",
  DATABASE_URL: "postgres://localhost/unused",
  BLOB_DRIVER: "vercel",
};

it("pins Vercel accounts and renderer namespace independently of Fly", () => {
  const config = loadConfig(env, { vercelRuntime: true });
  expect(accountEmailAllowed(owner, config)).toBe(true);
  expect(accountEmailAllowed("other@example.test", config)).toBe(false);
  const host = `u${id}i${"0".repeat(26)}.avelyn.app`;
  expect(itemContentOrigin(config, "0".repeat(26))).toBe(`https://${host}`);
  expect(managedContentHostAllowed(config, host)).toBe(true);
  expect(managedContentHostAllowed(config, host.replace(/^u/, "v"))).toBe(false);
  expect(managedContentHostAllowed(config, host.replace(/^u/, "y"))).toBe(false);
  expect(managedContentHostAllowed(config, host.replace(id, "f".repeat(24)))).toBe(false);
});

it("rejects previews, noncanonical URLs, mixed modes and implicit owner access", () => {
  for (const override of [
    { APP_ORIGIN: origin.replace(".vercel", "-preview.vercel") },
    { APP_ORIGIN: origin.replace(".vercel.app", ".fly.dev") },
    { APP_ORIGIN: `${origin}:443` },
    { APP_ORIGIN: `${origin}/` },
    { MANAGED_FLY_RENDERER: "1" },
    { ALLOW_DIRECT_FLY_ORIGIN: "1" },
    { BLOB_DRIVER: "fs", BLOB_ROOT: "/tmp" },
    { MANAGED_VERCEL_RENDERER: "0" },
    { GITHUB_ALLOWED_EMAILS: undefined },
    { ADMIN_EMAILS: "other@example.test" },
    { ALLOWED_EMAIL_DOMAINS: "*" },
  ]) {
    expect(() => loadConfig({ ...env, ...override }, { vercelRuntime: true })).toThrow();
  }
  expect(() => loadConfig(env)).toThrow();
});

it("publishes through GitHub sessions, isolates both renderer modes, denies same-domain bystanders", async () => {
  let email = owner;
  const config = loadConfig(env, { vercelRuntime: true });
  const app = createApp({
    config,
    db: t.db,
    blobs: new MemoryBlobStore(),
    oidcSecrets: { sessionSecret: env.SESSION_SECRET, clientSecret: env.OIDC_CLIENT_SECRET },
    oidcFetch: async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://github.com/login/oauth/access_token")
        return Response.json({ access_token: "fixture", token_type: "bearer" });
      if (url === "https://api.github.com/user") return Response.json({ id: 500, name: "Owner" });
      if (url === "https://api.github.com/user/emails")
        return Response.json([{ email, primary: true, verified: true }]);
      throw new Error("unexpected request");
    },
  });
  const login = async () => {
    const start = await app.request(`${origin}/auth/login`);
    const loc = new URL(start.headers.get("location") ?? "");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${origin}/auth/callback`);
    const tx = start.headers.getSetCookie().find((s) => s.startsWith("__Host-ah_oidc_tx="));
    const res = await app.request(
      `${origin}/auth/callback?code=test&state=${loc.searchParams.get("state")}`,
      {
        headers: { Cookie: tx?.split(";")[0] ?? "" },
      },
    );
    return res.headers
      .getSetCookie()
      .find((s) => s.startsWith("__Host-ah_session_v2="))
      ?.split(";")[0];
  };
  const headers = {
    Cookie: (await login()) ?? "",
    Origin: origin,
    "Content-Type": "application/json",
    "X-Hub-Request": "1",
  };
  expect((await app.request(`${origin}/api/me`, { headers })).status).toBe(200);
  for (const [data_class, mode] of [
    ["working", "interactive"],
    ["confidential", "static"],
  ]) {
    const publish = await app.request(`${origin}/api/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ data_class, kind: "html", title: "Test", html: "<p>Sample</p>" }),
    });
    expect(publish.status).toBe(201);
    const { item } = (await publish.json()) as { item: { id: string } };
    const render = await app.request(`${origin}/api/items/${item.id}/versions/current/render`, { headers });
    const host = `https://u${id}i${item.id.toLowerCase()}.avelyn.app`;
    expect(await render.json()).toMatchObject({ mode, content_origin: host });
    const frame = await app.request(`${host}/__shim/${mode}`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get("content-security-policy")).toContain(origin);
    expect(frame.headers.has("set-cookie")).toBe(false);
    expect((await app.request(`${host.replace("://u", "://v")}/__shim/${mode}`)).status).toBe(404);
  }
  email = "unlisted@example.test";
  await login();
  expect((await app.request(`${origin}/api/me`, { headers })).status).toBe(401);
});
