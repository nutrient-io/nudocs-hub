import { randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AccessIdP,
  APP_ORIGIN,
  AUD,
  accessEnv,
  devAgent,
  email,
  json,
  makeHub,
  session,
  startAccessIdP,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();
let idp: AccessIdP;
beforeAll(async () => {
  idp = await startAccessIdP();
});
afterAll(async () => {
  await idp.close();
});

const accessHub = (extra: Parameters<typeof makeHub>[2] = {}) => makeHub(t.db, accessEnv(idp), extra);
const me = (hub: ReturnType<typeof makeHub>, headers: Record<string, string>) =>
  hub.app.request(`${APP_ORIGIN}/api/me`, { headers });
const UNAUTH = { error: { code: "unauthenticated", message: "authentication required" } };
const MISDIRECTED = { error: { code: "misdirected_request", message: "host not allowed" } };

describe("host enforcement (fly.dev and unknown hosts)", () => {
  const direct = {
    NODE_ENV: "production",
    AUTH_MODE: "oidc",
    APP_ORIGIN: "https://example-app.fly.dev",
    ALLOW_DIRECT_FLY_ORIGIN: "1",
    OIDC_ISSUER: "https://login.example.test",
    OIDC_CLIENT_ID: "test",
    SESSION_SECRET: randomBytes(32).toString("hex"),
    BLOB_DRIVER: "fs",
  };

  it("direct Fly accepts only the configured host and still requires authentication", async () => {
    const { app } = makeHub(t.db, direct, { oidcSecrets: { sessionSecret: direct.SESSION_SECRET } });
    expect((await app.request(`${direct.APP_ORIGIN}/healthz`)).status).toBe(200);
    expect((await app.request(`${direct.APP_ORIGIN}/api/me`)).status).toBe(401);
    expect((await app.request("https://item.hubcontent.test/healthz")).status).toBe(404);
    for (const host of [
      "fly.dev",
      "other.fly.dev",
      "fc-other.fly.dev",
      "fd-other.example.test",
      "nested.example-app.fly.dev",
      "example-app.fly.dev.",
      "example-app.fly.dev:443",
      "example-app.fly.dev:8443",
      "example-app.fly.dev.example.test",
    ]) {
      const headers = { Host: host, "X-Forwarded-Host": "example-app.fly.dev" };
      for (const path of ["/healthz", "/api/me", "/auth/callback", "/mcp"]) {
        expect((await app.request(`${direct.APP_ORIGIN}${path}`, { headers })).status, host).toBe(421);
      }
    }
  });

  it("direct Fly rejects other modes, aliases, ports and same-site content", () => {
    for (const override of [
      { ALLOW_DIRECT_FLY_ORIGIN: undefined },
      { ALLOW_DIRECT_FLY_ORIGIN: "0" },
      { ALLOW_DIRECT_FLY_ORIGIN: "yes" },
      { NODE_ENV: "development" },
      { NODE_ENV: "test", AUTH_MODE: "dev" },
      { AUTH_MODE: "cloudflare-access", CF_ACCESS_ISSUER: "https://access.example.test", CF_ACCESS_AUD: AUD },
      { APP_ORIGIN },
      { APP_ORIGIN: "https://fly.dev" },
      { APP_ORIGIN: "https://nested.example-app.fly.dev" },
      { APP_ORIGIN: "https://-invalid.fly.dev" },
      { APP_ORIGIN: "https://example-app.fly.dev." },
      { APP_ORIGIN: "https://example-app.fly.dev:443" },
      { APP_ORIGIN: "https://example-app.fly.dev:8443" },
      { APP_ORIGIN: "http://example-app.fly.dev" },
      { CONTENT_ORIGIN_TEMPLATE: "https://{label}.other.fly.dev" },
    ]) {
      expect(() => makeHub(t.db, { ...direct, ...override })).toThrow(/ALLOW_DIRECT_FLY_ORIGIN|APP_ORIGIN/);
    }
  });

  it("rejects *.fly.dev on every route (including /healthz, /mcp, /api/cli/*, /api/public/*, /g/*) in both modes", async () => {
    const cliAud = "test-cli-fly-aud";
    const mcpAud = "test-mcp-fly-aud";
    for (const hub of [
      makeHub(t.db),
      makeHub(t.db, accessEnv(idp, { CLI_CF_ACCESS_AUD: cliAud, MCP_CF_ACCESS_AUD: mcpAud })),
    ]) {
      const jwt = await idp.sign({ email: email("fly") });
      const cliJwt = await idp.sign({ email: email("fly-cli"), aud: [cliAud] });
      const mcpJwt = await idp.sign({ email: email("fly-mcp"), aud: [mcpAud] });
      for (const [method, path, headers] of [
        ["GET", "/healthz", {}],
        ["HEAD", "/healthz", {}],
        ["GET", "/", { "Cf-Access-Jwt-Assertion": jwt }],
        ["GET", "/api/me", { "Cf-Access-Jwt-Assertion": jwt }],
        ["GET", "/api/config", { "Cf-Access-Jwt-Assertion": jwt }],
        ["GET", "/api/cli/me", { "Cf-Access-Jwt-Assertion": cliJwt }],
        ["POST", "/mcp", { "Cf-Access-Jwt-Assertion": mcpJwt, "Content-Type": "application/json" }],
        ["POST", "/api/public/upload", { Authorization: "Bearer ahu.test" }],
        ["GET", "/api/public/setup.md", {}],
        ["GET", "/g/some-guest-token", {}],
      ] as const) {
        const res = await hub.app.request(`https://example-app.fly.dev${path}`, {
          method,
          headers,
        });
        expect(res.status, `${method} ${path}`).toBe(421);
        if (method !== "HEAD") expect(await res.json()).toEqual(MISDIRECTED);
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
    }
  });

  it("in cloudflare-access mode rejects non-APP_ORIGIN hosts on all routes, while allowing internal non-proxied /healthz", async () => {
    const hub = accessHub();
    const jwt = await idp.sign({ email: email("host") });

    // Unknown external hosts fail closed on every path.
    for (const url of [
      "https://other.example.test/healthz",
      "https://fc-other.example.test/healthz",
      "https://fd-other.example.test/healthz",
      "https://[fc::1]/healthz",
      "https://other.example.test/api/me",
      "https://hub.example.test:8443/api/me",
    ]) {
      const res = await hub.app.request(url, { headers: { "Cf-Access-Jwt-Assertion": jwt } });
      expect(res.status, url).toBe(421);
    }

    // Internal Fly machine health checks (private IP, no proxy headers) pass /healthz only.
    expect((await hub.app.request("http://172.19.1.5:8080/healthz")).status).toBe(200);
    expect((await hub.app.request("http://[fdaa::1]:8080/healthz")).status).toBe(200);
    expect((await hub.app.request("http://127.0.0.1:8080/healthz")).status).toBe(200);
    // Proxied requests claiming a private IP host are still refused.
    expect(
      (await hub.app.request("http://172.19.1.5:8080/healthz", { headers: { "Fly-Client-IP": "1.2.3.4" } }))
        .status,
    ).toBe(421);
    // Private IP host cannot reach anything other than /healthz.
    expect(
      (await hub.app.request("http://127.0.0.1:8080/api/me", { headers: { "Cf-Access-Jwt-Assertion": jwt } }))
        .status,
    ).toBe(421);

    // APP_ORIGIN host works on /healthz and authenticated routes.
    expect((await hub.app.request(`${APP_ORIGIN}/healthz`)).status).toBe(200);
    expect((await me(hub, { "Cf-Access-Jwt-Assertion": jwt })).status).toBe(200);
  });
});

it("restricts CLI OAuth to its path, host and audience and uses the existing API permissions", async () => {
  const audience = "test-cli-oauth-aud";
  const hub = makeHub(t.db, accessEnv(idp, { CLI_CF_ACCESS_AUD: audience, MCP_CF_ACCESS_AUD: "mcp-aud" }));
  const person = email("cli-oauth");
  const jwt = await idp.sign({ email: person, aud: [audience] });
  const assertion = { "Cf-Access-Jwt-Assertion": jwt };
  const cli = (path: string, headers: Record<string, string> = assertion) =>
    hub.app.request(`${APP_ORIGIN}/api/cli${path}`, { headers });

  expect((await cli("/me", { "Cf-Access-Jwt-Assertion": await idp.sign({ email: person }) })).status).toBe(
    401,
  );
  expect((await hub.app.request("https://fly.example.test/api/cli/me", { headers: assertion })).status).toBe(
    421,
  );
  expect((await me(hub, assertion)).status).toBe(401);
  expect((await cli("/me", { ...assertion, Cookie: `CF_Authorization=${jwt}` })).status).toBe(401);
  expect((await cli("/me", { ...assertion, "Sec-Fetch-Site": "same-origin" })).status).toBe(401);
  expect((await cli("/me", { ...assertion, Authorization: "Bearer aht.legacy" })).status).toBe(401);

  const signedIn = await cli("/me", { ...assertion, Authorization: "Bearer oauth:example" });
  expect(signedIn.status).toBe(200);
  expect(await signedIn.json()).toMatchObject({
    type: "agent",
    scopes: ["read", "comment", "publish", "share"],
    acts_for: { email: person },
  });
  expect((await cli("/items")).status).toBe(200);
  const published = await hub.app.request(
    `${APP_ORIGIN}/api/cli/items`,
    json("POST", { kind: "html", title: "CLI OAuth", html: "<h1>hello</h1>" }, assertion),
  );
  expect(published.status).toBe(201);
  const { item } = (await published.json()) as { item: { id: string } };
  const shared = await hub.app.request(
    `${APP_ORIGIN}/api/cli/items/${item.id}/share`,
    json("POST", { people: [{ email: email("cli-share-viewer"), role: "viewer" }] }, assertion),
  );
  expect(shared.status).toBe(200);
  expect(
    (await hub.app.request(`${APP_ORIGIN}/api/cli/tokens`, json("POST", { name: "no" }, assertion))).status,
  ).toBe(404);
});

describe("Cloudflare Access sign-in", () => {
  it("a valid Access JWT assertion header creates the user on first sign-in and reuses it afterwards", async () => {
    const hub = accessHub();
    const addr = email("first");
    const token = await idp.sign({ email: addr });
    const a = await me(hub, { "Cf-Access-Jwt-Assertion": token });
    expect(a.status).toBe(200);
    const first = (await a.json()) as { type: string; user: { id: string; email: string } };
    expect(first).toMatchObject({ type: "user", user: { email: addr } });
    const b = await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: addr }) });
    expect(((await b.json()) as typeof first).user.id).toBe(first.user.id);
    const rows = await t.handle.sql`SELECT count(*)::int AS n FROM users WHERE email = ${addr}`;
    expect(rows[0]?.n).toBe(1);
    const created = await t.handle.sql`
      SELECT count(*)::int AS n FROM audit_events WHERE action = 'user.create' AND actor_user_id = ${first.user.id}`;
    expect(created[0]?.n).toBe(1);
  });

  it("does not fall back to the CF_Authorization cookie; requires Cf-Access-Jwt-Assertion header", async () => {
    const hub = accessHub();
    const token = await idp.sign({ email: email("cookie") });
    const res = await me(hub, { Cookie: `other=1; CF_Authorization=${token}` });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(UNAUTH);
  });

  it("wrong audience is rejected", async () => {
    const res = await me(accessHub(), {
      "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("aud"), aud: ["some-other-app"] }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(UNAUTH);
  });

  it("wrong issuer is rejected", async () => {
    const res = await me(accessHub(), {
      "Cf-Access-Jwt-Assertion": await idp.sign({
        email: email("iss"),
        iss: "https://evil.cloudflareaccess.com",
      }),
    });
    expect(res.status).toBe(401);
  });

  it("an expired token is rejected", async () => {
    const now = Math.floor(Date.now() / 1000);
    const res = await me(accessHub(), {
      "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("exp"), iat: now - 7200, exp: now - 60 }),
    });
    expect(res.status).toBe(401);
  });

  it("a token that is not yet valid (nbf in the future) is rejected", async () => {
    const now = Math.floor(Date.now() / 1000);
    const res = await me(accessHub(), {
      "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("nbf"), nbf: now + 600 }),
    });
    expect(res.status).toBe(401);
  });

  it("a signature from another key (claiming the published kid) is rejected", async () => {
    const other = await idp.addKey(false);
    const res = await me(accessHub(), {
      "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("forged") }, { kid: idp.kid, key: other.key }),
    });
    expect(res.status).toBe(401);
  });

  it("an HS256 token is rejected (only RS256 is accepted)", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ email: email("hs"), iss: idp.issuer, aud: [AUD], exp: now + 600 })
      .setProtectedHeader({ alg: "HS256", kid: idp.kid })
      .sign(new TextEncoder().encode("x".repeat(32)));
    expect((await me(accessHub(), { "Cf-Access-Jwt-Assertion": token })).status).toBe(401);
  });

  it("a token without an email (an Access service token) is rejected", async () => {
    const res = await me(accessHub(), {
      "Cf-Access-Jwt-Assertion": await idp.sign({ common_name: "svc.access", sub: "" }),
    });
    expect(res.status).toBe(401);
  });

  it("lookalike domains are rejected; an upper-case address is the same user", async () => {
    const hub = accessHub();
    for (const bad of ["mallory@evilnutrient.io", "mallory@nutrient.io.evil.com", "a@b@nutrient.io"]) {
      const res = await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: bad }) });
      expect(res.status, bad).toBe(401);
    }
    const lower = email("case");
    const a = (await (
      await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: lower.toUpperCase() }) })
    ).json()) as { user: { id: string; email: string } };
    expect(a.user.email).toBe(lower);
    const b = (await (
      await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: lower }) })
    ).json()) as {
      user: { id: string };
    };
    expect(b.user.id).toBe(a.user.id);
  });

  it("an unknown kid triggers exactly one JWKS refresh and then fails; a rotated-in key then works", async () => {
    const hub = accessHub({ jwksCooldownMs: 0 });
    const ok = await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("kid") }) });
    expect(ok.status).toBe(200);
    const afterFirst = idp.fetches;
    // Cached: a known kid does not refetch.
    await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("kid") }) });
    expect(idp.fetches).toBe(afterFirst);

    const unpublished = await idp.addKey(false);
    const bad = await me(hub, {
      "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("kid") }, { kid: unpublished.kid }),
    });
    expect(bad.status).toBe(401);
    expect(idp.fetches).toBe(afterFirst + 1);

    const rotated = await idp.addKey(true);
    const good = await me(hub, {
      "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("kid") }, { kid: rotated.kid }),
    });
    expect(good.status).toBe(200);
    expect(idp.fetches).toBe(afterFirst + 2);
  });

  it("with the default cooldown, a burst of unknown kids does not hammer the JWKS endpoint", async () => {
    const hub = accessHub();
    await me(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("burst") }) });
    const before = idp.fetches;
    const unpublished = await idp.addKey(false);
    for (let i = 0; i < 5; i++) {
      const res = await me(hub, {
        "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("burst") }, { kid: unpublished.kid }),
      });
      expect(res.status).toBe(401);
    }
    expect(idp.fetches - before).toBeLessThanOrEqual(1);
  });

  it("dev headers (X-Dev-User, X-Dev-Agent) are ignored in cloudflare-access mode", async () => {
    const hub = accessHub();
    expect((await me(hub, { "X-Dev-User": email("dev") })).status).toBe(401);
    expect(
      (await hub.app.request(`${APP_ORIGIN}/api/cli/me`, { headers: { "X-Dev-Agent": email("dev") } }))
        .status,
    ).toBe(401);
  });
});

describe("dev sign-in", () => {
  it("X-Dev-User signs in an allowed address and applies the same domain rule", async () => {
    const hub = makeHub(t.db);
    expect((await me(hub, { "X-Dev-User": email("dev") })).status).toBe(200);
    for (const bad of ["x@evilnutrient.io", "x@nutrient.io.evil.com", "nobody"]) {
      expect((await me(hub, { "X-Dev-User": bad })).status, bad).toBe(401);
    }
  });
});

describe("no credentials", () => {
  const DEV_PUBLIC = new Set([
    "GET /",
    "GET /i/:id",
    "GET /i/:id/",
    "GET /getting-started",
    "GET /getting-started/",
    "GET /welcome",
    "GET /welcome/",
    "GET /settings/features",
    "GET /settings/features/",
    "GET /assets/*",
    "GET /favicon.svg",
    "GET /favicon.ico",
    "GET /settings/tokens",
    "GET /settings/tokens/",
    "GET /device",
    "GET /device/",
    "GET /.well-known/oauth-protected-resource",
    "GET /.well-known/oauth-protected-resource/mcp",
    "GET /.well-known/oauth-protected-resource/api/cli",
    "GET /.well-known/oauth-protected-resource/api/cli/me",
    "GET /.well-known/oauth-authorization-server",
    "POST /oauth/register",
    "GET /oauth/authorize",
    "POST /oauth/authorize",
    "POST /oauth/token",
    "POST /api/device/start",
    "POST /api/device/poll",
    "POST /api/dev/session",
    "DELETE /api/dev/session",
  ]);
  const PUBLIC_GUEST_ROUTES = new Set([
    "GET /g/:token",
    "GET /api/guest/:token/item",
    "GET /api/guest/:token/render",
    "GET /api/guest/:token/content",
    "GET /api/guest/:token/preview",
    "GET /api/public/setup.md",
  ]);
  const WEB_ROUTES = [
    "GET /",
    "GET /i/:id",
    "GET /i/:id/",
    "GET /getting-started",
    "GET /getting-started/",
    "GET /welcome",
    "GET /welcome/",
    "GET /settings/features",
    "GET /settings/features/",
    "GET /assets/*",
    "GET /favicon.svg",
    "GET /favicon.ico",
  ];

  it("every route except GET /healthz answers 401 without credentials (iterating the route table)", async () => {
    for (const [mode, hub] of [
      ["dev", makeHub(t.db)],
      ["cloudflare-access", accessHub()],
    ] as const) {
      const routes = hub.app.routes.filter((r) => r.method !== "ALL");
      const api = routes.filter((r) => r.path.startsWith("/api/"));
      expect(api.length).toBeGreaterThanOrEqual(16);
      const expectedNonApi =
        mode === "cloudflare-access"
          ? ["GET /healthz", "POST /mcp", "GET /mcp", "DELETE /mcp", "GET /g/:token", ...WEB_ROUTES]
          : [
              "GET /healthz",
              "GET /.well-known/oauth-protected-resource",
              "GET /.well-known/oauth-protected-resource/mcp",
              "GET /.well-known/oauth-protected-resource/api/cli",
              "GET /.well-known/oauth-protected-resource/api/cli/me",
              "GET /.well-known/oauth-authorization-server",
              "POST /oauth/register",
              "GET /oauth/authorize",
              "POST /oauth/authorize",
              "POST /oauth/token",
              "POST /mcp",
              "GET /mcp",
              "DELETE /mcp",
              "GET /g/:token",
              ...WEB_ROUTES.slice(0, 9),
              "GET /settings/tokens",
              "GET /settings/tokens/",
              "GET /device",
              "GET /device/",
              ...WEB_ROUTES.slice(9),
            ];
      expect(routes.filter((r) => !r.path.startsWith("/api/")).map((r) => `${r.method} ${r.path}`)).toEqual(
        expectedNonApi,
      );
      // In cloudflare-access mode, built-in agent token and device login routes are never mounted.
      expect(
        api.some((r) => r.path.startsWith("/api/tokens")),
        mode,
      ).toBe(mode === "dev");
      expect(
        api.some((r) => r.path.startsWith("/api/device")),
        mode,
      ).toBe(mode === "dev");
      // The dev sign-in routes exist only in dev mode.
      expect(
        api.some((r) => r.path === "/api/dev/session"),
        mode,
      ).toBe(mode === "dev");
      for (const r of routes.filter((x) => x.path !== "/healthz")) {
        const key = `${r.method} ${r.path}`;
        if (PUBLIC_GUEST_ROUTES.has(key)) continue;
        if (mode === "dev" && DEV_PUBLIC.has(key)) continue;
        const path = r.path
          .replace(":id", "itm_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")
          .replace(":versionId", "ver_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")
          .replace("*", "x");
        const res = await hub.app.request(`${APP_ORIGIN}${path}`, {
          method: r.method,
          headers: { Origin: APP_ORIGIN },
        });
        expect(res.status, `${mode} ${key}`).toBe(401);
        expect(await res.json()).toEqual(UNAUTH);
      }
      // Unknown paths (and token/device paths in cloudflare-access) do not reveal anything either.
      const unauthPaths =
        mode === "cloudflare-access"
          ? ["/api/nope", "/api/tokens", "/api/device/start", "/settings/tokens", "/device"]
          : ["/api/nope", "/api/tokens"];
      for (const path of unauthPaths) {
        expect((await hub.app.request(`${APP_ORIGIN}${path}`)).status, `${mode} ${path}`).toBe(401);
      }
      expect((await hub.app.request(`${APP_ORIGIN}/healthz`)).status).toBe(200);
    }
  });

  it("in dev mode, exactly the pages, assets and dev sign-in routes answer without an identity", async () => {
    const hub = makeHub(t.db);
    const users = async () =>
      ((await t.handle.sql`SELECT count(*)::int AS n FROM users`)[0] as { n: number }).n;
    const before = await users();
    for (const path of ["/", "/i/01ARZ3NDEKTSV4RRFFQ69G5FAV", "/getting-started", "/welcome"]) {
      const res = await hub.app.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
    }
    // Unknown pages require auth (401 when unauthenticated).
    for (const removed of ["/settings"]) {
      expect((await hub.app.request(removed)).status, removed).toBe(401);
    }
    expect((await hub.app.request("/assets/app-3f9a1c.js")).status).toBe(200);
    expect((await hub.app.request("/favicon.svg")).status).toBe(200);
    // Without Origin and X-Hub-Request the dev sign-in routes refuse (403), not 401.
    expect((await hub.app.request("/api/dev/session", { method: "POST" })).status).toBe(403);
    expect((await hub.app.request("/api/dev/session", { method: "DELETE" })).status).toBe(403);
    // Other API routes still need an identity, and nothing above created a user.
    for (const path of ["/api/me", "/api/config", "/api/items"]) {
      expect((await hub.app.request(path)).status, path).toBe(401);
    }
    expect(await users()).toBe(before);
    // Unknown pages answer 404 when authenticated.
    for (const removed of ["/settings"]) {
      expect((await hub.app.request(removed, { headers: session(email("removed")) })).status, removed).toBe(
        404,
      );
    }
  });
});

describe("bearer auth removed", () => {
  it("refuses Authorization: Bearer and Basic headers everywhere, even alongside valid user headers", async () => {
    const devHub = makeHub(t.db);
    const accHub = accessHub();
    const owner = email("owner");
    const jwt = await idp.sign({ email: owner });

    for (const [hub, userHeaders] of [
      [devHub, { "X-Dev-User": owner }],
      [accHub, { "Cf-Access-Jwt-Assertion": jwt }],
    ] as const) {
      expect((await me(hub, { Authorization: "Bearer aht.garbage" })).status).toBe(401);
      expect((await me(hub, { Authorization: `Basic ${btoa("a:b")}` })).status).toBe(401);
      expect((await me(hub, { Authorization: "Bearer aht.garbage", ...userHeaders })).status).toBe(401);
    }
  });

  it("GET /api/cli/me describes an agent and the person it acts for", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const res = await hub.app.request("/api/cli/me", { headers: devAgent(owner, ["read", "publish"]) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "agent",
      agent: { kind: "delegated" },
      scopes: ["read", "publish"],
      acts_for: { email: owner },
    });
  });
});

describe("browser cross-site checks", () => {
  const body = { kind: "html", title: "x", html: "<p>x</p>" };

  it("a session state change without Origin, with a foreign Origin, or without X-Hub-Request is refused with 403", async () => {
    const hub = makeHub(t.db);
    const user = email("browser");
    const cases: Record<string, string>[] = [
      { "X-Dev-User": user, "X-Hub-Request": "1" },
      { "X-Dev-User": user, "X-Hub-Request": "1", Origin: "https://evil.example" },
      { "X-Dev-User": user, "X-Hub-Request": "1", Origin: `${APP_ORIGIN}.evil.example` },
      { "X-Dev-User": user, Origin: APP_ORIGIN },
      { "X-Dev-User": user, Origin: APP_ORIGIN, "X-Hub-Request": "0" },
    ];
    for (const headers of cases) {
      const res = await hub.app.request("/api/items", json("POST", body, headers));
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(await res.json()).toEqual({
        error: { code: "forbidden", message: "cross-site request refused" },
      });
    }
    const listed = (await (
      await hub.app.request("/api/items", { headers: { "X-Dev-User": user } })
    ).json()) as {
      items: unknown[];
    };
    expect(listed.items).toEqual([]);
    expect((await hub.app.request("/api/items", json("POST", body, session(user)))).status).toBe(201);
  });

  it("the same checks apply to an Access JWT assertion session", async () => {
    const hub = accessHub();
    const jwt = await idp.sign({ email: email("access-csrf") });
    const refused = await hub.app.request(
      `${APP_ORIGIN}/api/items`,
      json("POST", body, { "Cf-Access-Jwt-Assertion": jwt, "X-Hub-Request": "1" }),
    );
    expect(refused.status).toBe(403);
    const ok = await hub.app.request(
      `${APP_ORIGIN}/api/items`,
      json("POST", body, { "Cf-Access-Jwt-Assertion": jwt, Origin: APP_ORIGIN, "X-Hub-Request": "1" }),
    );
    expect(ok.status).toBe(201);
  });

  it("a CLI OAuth agent request with no Origin succeeds on /api/cli/items", async () => {
    const hub = makeHub(t.db);
    const res = await hub.app.request(
      "/api/cli/items",
      json("POST", body, devAgent(email("agentowner"), ["publish"])),
    );
    expect(res.status).toBe(201);
  });
});
