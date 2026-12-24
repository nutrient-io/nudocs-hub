import { randomBytes } from "node:crypto";
import { createAgentToken } from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { baseEnv, makeHub, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();
const install = "0123456789abcdef01234567";
const origin = `https://nhub-${install}.fly.dev`;
const owner = "owner@example.test";
const reviewer = "reviewer@example.test";
const managed = {
  NODE_ENV: "production",
  APP_ORIGIN: origin,
  ALLOW_DIRECT_FLY_ORIGIN: "1",
  MANAGED_FLY_RENDERER: "1",
  CONTENT_ORIGIN_TEMPLATE: "https://{label}.avelyn.app",
  AUTH_MODE: "oidc",
  OIDC_PROVIDER: "github",
  OIDC_CLIENT_ID: "app",
  OIDC_CLIENT_SECRET: randomBytes(32).toString("hex"),
  SESSION_SECRET: randomBytes(32).toString("hex"),
  ALLOWED_EMAIL_DOMAINS: "example.test",
  GITHUB_ALLOWED_EMAILS: `${owner}, ${reviewer.toUpperCase()}`,
  ADMIN_EMAILS: owner,
  BLOB_DRIVER: "fs",
};

function cookie(res: Response, name: string) {
  const value = res.headers.getSetCookie().find((v) => v.startsWith(`${name}=`));
  if (!value) throw new Error(`missing ${name}`);
  return value.split(";")[0] as string;
}

function rig() {
  const profile = { email: reviewer, verified: true, primary: true };
  const org = baseEnv().ORG_NAME;
  const open = (emails = managed.GITHUB_ALLOWED_EMAILS) =>
    makeHub(
      t.db,
      { ...managed, ORG_NAME: org, GITHUB_ALLOWED_EMAILS: emails },
      {
        oidcSecrets: { sessionSecret: managed.SESSION_SECRET, clientSecret: managed.OIDC_CLIENT_SECRET },
        oidcFetch: async (input) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === "https://github.com/login/oauth/access_token")
            return Response.json({ access_token: "fixture", token_type: "bearer" });
          if (url === "https://api.github.com/user") return Response.json({ id: 420, name: "Reviewer" });
          if (url === "https://api.github.com/user/emails") return Response.json([profile]);
          throw new Error("unexpected request");
        },
      },
    ).app;
  const app = open();
  async function login() {
    const start = await app.request(`${origin}/auth/login`);
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get("location") as string).searchParams.get("state");
    return app.request(`${origin}/auth/callback?code=test&state=${state}`, {
      headers: { Cookie: cookie(start, "__Host-ah_oidc_tx") },
    });
  }
  return { app, open, profile, login };
}

describe("managed Fly", () => {
  it("requires the exact install URL, managed renderer and explicit GitHub accounts", () => {
    expect(loadConfig(baseEnv(managed)).appOrigin).toBe(origin);
    for (const override of [
      { APP_ORIGIN: origin.toUpperCase() },
      { APP_ORIGIN: origin.replace("nhub-", "hub-") },
      { APP_ORIGIN: origin.replace(install, "a".repeat(23)) },
      { APP_ORIGIN: origin.replace(install, "z".repeat(24)) },
      { ALLOW_DIRECT_FLY_ORIGIN: "0" },
      { CONTENT_ORIGIN_TEMPLATE: "https://{label}.another.test" },
      { CONTENT_ORIGIN_TEMPLATE: `${managed.CONTENT_ORIGIN_TEMPLATE} ` },
      { OIDC_PROVIDER: "oidc", OIDC_ISSUER: "https://issuer.example.test" },
      { ADMIN_EMAILS: "" },
      { ADMIN_EMAILS: `${owner},unlisted@example.test` },
      { GITHUB_ALLOWED_EMAILS: undefined },
      { GITHUB_ALLOWED_EMAILS: "" },
      { GITHUB_ALLOWED_EMAILS: `${owner},*@example.test` },
      { GITHUB_ALLOWED_EMAILS: `${owner},*` },
      { GITHUB_ALLOWED_EMAILS: `${owner},malformed` },
      { GITHUB_ALLOWED_EMAILS: `${owner},reviewer@other.test` },
      { ALLOWED_EMAIL_DOMAINS: "*" },
      { MANAGED_FLY_RENDERER: "0" },
    ]) {
      expect(() => loadConfig(baseEnv({ ...managed, ...override }))).toThrow();
    }
  });

  it.each(["unlisted", "unverified"])(
    "rejects %s primary and invalidates previous credentials",
    async (reason) => {
      const { app, profile, open, login } = rig();
      const session = cookie(await login(), "__Host-ah_session_v2");
      const who = (target = app) => target.request(`${origin}/api/me`, { headers: { Cookie: session } });
      const me = await who();
      expect(me.status).toBe(200);
      const { user } = (await me.json()) as { user: { id: string } };
      const token = await createAgentToken(
        t.db,
        { kind: "user", userId: user.id },
        {
          name: "fixture",
          kind: "delegated",
          scopes: ["read"],
          resource: "cli",
        },
      );
      const cli = (target = app) =>
        target.request(`${origin}/api/cli/me`, {
          headers: { Authorization: `Bearer ${token.rawToken}` },
        });
      expect((await cli()).status).toBe(200);
      const mcpToken = await createAgentToken(
        t.db,
        { kind: "user", userId: user.id },
        { name: "fixture-mcp", kind: "delegated", scopes: ["read"], resource: "mcp" },
      );
      const mcp = (target = app) =>
        target.request(`${origin}/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${mcpToken.rawToken}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
      expect((await mcp()).status).toBe(200);
      const narrowed = open(owner);
      expect((await who(narrowed)).status).toBe(401);
      expect((await cli(narrowed)).status).toBe(401);
      expect((await mcp(narrowed)).status).toBe(401);
      if (reason === "unlisted") profile.email = "another@example.test";
      else profile.verified = false;
      expect((await login()).status).toBe(403);
      expect((await who()).status).toBe(401);
      expect((await cli()).status).toBe(401);
      expect((await mcp()).status).toBe(401);
    },
  );

  it("isolates each member preview by installation and item and denies foreign shims", async () => {
    const { app, login } = rig();
    const headers = {
      Cookie: cookie(await login(), "__Host-ah_session_v2"),
      Origin: origin,
      "X-Hub-Request": "1",
      "Content-Type": "application/json",
    };
    const publicSettings = await app.request(`${origin}/api/config`, { headers });
    expect(publicSettings.status).toBe(200);
    const text = await publicSettings.text();
    expect(text).not.toContain(owner);
    expect(text).not.toContain(reviewer);
    for (const [data_class, mode] of [
      ["working", "interactive"],
      ["confidential", "static"],
    ] as const) {
      const publish = await app.request(`${origin}/api/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "html", title: "Example", html: "<p>Fixture</p>", data_class }),
      });
      expect(publish.status).toBe(201);
      const { item } = (await publish.json()) as { item: { id: string } };
      const email = "outside@example.test";
      for (const [path, body] of [
        ["share", { people: [{ email, role: "viewer" }] }],
        ["approvals", { email }],
      ] as const) {
        const denied = await app.request(`${origin}/api/items/${item.id}/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        expect(denied.status).toBe(400);
        expect(await denied.text()).toContain("allowed GitHub accounts");
      }
      const res = await app.request(`${origin}/api/items/${item.id}/versions/current/render`, { headers });
      expect(res.status).toBe(200);
      const label = `i${item.id.toLowerCase()}`;
      const site = `https://y${install}${label}.avelyn.app`;
      expect(await res.json()).toMatchObject({ mode, content_origin: site });
      const shim = await app.request(`${site}/__shim/${mode}`);
      expect(shim.status).toBe(200);
      expect(shim.headers.get("content-security-policy")).toContain(origin);
      expect(shim.headers.has("set-cookie")).toBe(false);
      expect((await app.request(`${site}/api/me`, { headers })).status).toBe(404);
      for (const wrong of [
        label,
        `z${install}${label}`,
        `y${"f".repeat(24)}${label}`,
        `y${install}iinvalid`,
      ]) {
        expect((await app.request(`https://${wrong}.avelyn.app/__shim/${mode}`)).status).toBe(404);
      }
    }
  });
});
