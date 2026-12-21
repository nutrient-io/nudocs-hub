import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  addVersion,
  blobKey,
  consumeOidcTransaction,
  createAgentToken,
  createOidcTransaction,
  createUser,
  ensureOrg,
  ForbiddenError,
  isValidOidcSubject,
  MemoryBlobStore,
  NotFoundError,
  OidcLoginOverloadedError,
  pollDeviceCode,
  publishItem,
  recordOidcSubjectDisallowed,
  recordOidcSubjectDisallowedResult,
  resolveAgentToken,
  StaleOidcCallbackError,
  sampleDbClockTimestamp,
  setCapabilityApprovals,
  setHtmlInteractive,
  signInOidcUser,
  signInUser,
  startDeviceLogin,
  updateSharing,
} from "@artifact-hub/core";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { ConfigError, loadConfig } from "../src/config.js";
import {
  sanitizeNextPath,
  sessionCookieName,
  signHmacPayload,
  signSessionCookie,
  verifyHmacPayload,
  verifySessionCookie,
} from "../src/oidc.js";
import { APP_ORIGIN, baseEnv, useTestDatabase } from "./helpers.js";

const OIDC_ISSUER = "https://idp.example.test";
const OIDC_CLIENT_ID = "nudocs-test-client";
const SESSION_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function oidcEnv(overrides: Record<string, string | undefined> = {}) {
  return baseEnv({
    AUTH_MODE: "oidc",
    OIDC_ISSUER,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET: "top-secret-client-value",
    SESSION_SECRET,
    ALLOWED_EMAIL_DOMAINS: "example.test",
    ...overrides,
  });
}

function cookiePair(res: Response, name: string): string | null {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const sc of setCookies) {
    const m = new RegExp(`^${name}=([^;]+)`).exec(sc.trim());
    if (m?.[1]) return `${name}=${m[1]}`;
  }
  return null;
}

function applySetCookies(jar: Map<string, string>, res: Response): void {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const sc of setCookies) {
    const trimmed = sc.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(";").map((p) => p.trim());
    const eqIdx = (parts[0] ?? "").indexOf("=");
    if (eqIdx <= 0) continue;
    const name = (parts[0] ?? "").slice(0, eqIdx);
    const val = (parts[0] ?? "").slice(eqIdx + 1);
    const isDelete =
      val === "" || parts.some((p) => /^max-age=0$/i.test(p) || /^expires=thu, 01 jan 1970/i.test(p));
    if (isDelete) {
      jar.delete(name);
    } else {
      jar.set(name, val);
    }
  }
}

function jarHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe("AUTH_MODE=oidc configuration validation", () => {
  it("accepts valid OIDC configuration and keeps secrets off Config", () => {
    const cfg = loadConfig(oidcEnv());
    expect(cfg.authMode).toBe("oidc");
    expect(cfg.oidc).toEqual({
      provider: "oidc",
      issuer: OIDC_ISSUER,
      clientId: OIDC_CLIENT_ID,
      scopes: "openid email profile",
      clientSecretConfigured: true,
      tokenAuthMethod: "auto",
    });
    expect(cfg.sessionSecretConfigured).toBe(true);
    expect(cfg.features.agent_tokens).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain(SESSION_SECRET);
    expect(JSON.stringify(cfg)).not.toContain("top-secret-client-value");
  });

  it("allows ALLOWED_EMAIL_DOMAINS=* in oidc mode, refuses it in cloudflare-access and dev", () => {
    const cfg = loadConfig(oidcEnv({ ALLOWED_EMAIL_DOMAINS: "*" }));
    expect(cfg.allowedEmailDomains).toEqual(["*"]);

    expect(() => loadConfig(baseEnv({ AUTH_MODE: "dev", ALLOWED_EMAIL_DOMAINS: "*" }))).toThrow(ConfigError);

    expect(() =>
      loadConfig(
        baseEnv({
          AUTH_MODE: "cloudflare-access",
          CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
          CF_ACCESS_AUD: "aud-123",
          ALLOWED_EMAIL_DOMAINS: "*",
        }),
      ),
    ).toThrow(ConfigError);
  });

  it("requires OIDC_ISSUER, OIDC_CLIENT_ID, and high-entropy 32+ char SESSION_SECRET (rejecting placeholders)", () => {
    expect(() => loadConfig(oidcEnv({ OIDC_ISSUER: undefined }))).toThrow(ConfigError);
    expect(() => loadConfig(oidcEnv({ OIDC_CLIENT_ID: undefined }))).toThrow(ConfigError);
    expect(() => loadConfig(oidcEnv({ SESSION_SECRET: "too-short" }))).toThrow(ConfigError);
    expect(() =>
      loadConfig(
        oidcEnv({
          NODE_ENV: "production",
          BLOB_DRIVER: "fs",
          SESSION_SECRET: "replace-with-at-least-32-random-characters-from-openssl",
        }),
      ),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(
        oidcEnv({
          NODE_ENV: "production",
          BLOB_DRIVER: "fs",
          ADMIN_EMAILS: "*",
        }),
      ),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(oidcEnv({ OIDC_PROVIDER: "github", OIDC_ISSUER: undefined, OIDC_CLIENT_SECRET: undefined })),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(
        oidcEnv({ NODE_ENV: "production", BLOB_DRIVER: "fs", OIDC_ISSUER: "http://idp.example.test" }),
      ),
    ).toThrow(ConfigError);
    expect(sanitizeNextPath("/\t/evil.example", APP_ORIGIN)).toBe("/");
    expect(sanitizeNextPath("/getting-started?tab=cli#top", APP_ORIGIN)).toBe("/getting-started?tab=cli#top");
  });
});

describe("AUTH_MODE=oidc, OAuth 2.1 PKCE broker, agent tokens & device login", () => {
  const t = useTestDatabase();

  async function buildOidcApp(envOverrides: Record<string, string | undefined> = {}) {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "oidc-k1";
    jwk.alg = "RS256";
    const jwks = createLocalJWKSet({ keys: [jwk] });

    let nextEmail = "alice@example.test";
    let lastNonce = "";
    let lastCodeChallenge = "";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${OIDC_ISSUER}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify({
            issuer: OIDC_ISSUER,
            authorization_endpoint: `${OIDC_ISSUER}/authorize`,
            token_endpoint: `${OIDC_ISSUER}/token`,
            jwks_uri: `${OIDC_ISSUER}/jwks`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${OIDC_ISSUER}/token`) {
        const body = new URLSearchParams(String(init?.body ?? ""));
        const verifier = body.get("code_verifier") ?? "";
        const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
        if (computed !== lastCodeChallenge) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        }
        const idToken = await new SignJWT({
          email: nextEmail,
          email_verified: true,
          name: "Alice Example",
          nonce: lastNonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "oidc-k1" })
          .setIssuer(OIDC_ISSUER)
          .setAudience(OIDC_CLIENT_ID)
          .setSubject("sub-alice")
          .setExpirationTime("5m")
          .sign(privateKey);
        return new Response(
          JSON.stringify({ id_token: idToken, access_token: "idp-at", token_type: "Bearer" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch to ${url}`);
    };

    const config = loadConfig(oidcEnv(envOverrides));
    const app = createApp({
      config,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "top-secret-client-value" },
      oidcFetch: fakeFetch,
      oidcKeys: jwks,
      log: { warn: () => {}, error: () => {} },
    });

    async function browserSignIn(email = "alice@example.test", next = "/getting-started") {
      nextEmail = email;
      const loginRes = await app.request(`${APP_ORIGIN}/auth/login?next=${encodeURIComponent(next)}`);
      expect(loginRes.status).toBe(302);
      const location = new URL(loginRes.headers.get("location") as string);
      expect(location.origin).toBe(OIDC_ISSUER);
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      const state = location.searchParams.get("state") as string;
      lastNonce = location.searchParams.get("nonce") as string;
      lastCodeChallenge = location.searchParams.get("code_challenge") as string;
      const txCookie = cookiePair(loginRes, "__Host-ah_oidc_tx");
      expect(txCookie).toBeTruthy();

      const cbRes = await app.request(
        `${APP_ORIGIN}/auth/callback?code=idp-code-1&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: txCookie as string } },
      );
      return cbRes;
    }

    return { app, browserSignIn };
  }

  it("opens a trailing-slash item through OIDC and recovers malformed document links before login", async () => {
    const { app, browserSignIn } = await buildOidcApp();
    const path = "/i/01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const query = "?v=01ARZ3NDEKTSV4RRFFQ69G5FAW&panel=comments&diagnostics=1";
    const headers = { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
    const slash = await app.request(`${APP_ORIGIN}${path}/${query}&ignore=extra`, { headers });
    expect(slash.status).toBe(308);
    expect(slash.headers.get("location")).toBe(path + query);
    const shell = await app.request(APP_ORIGIN + path + query, { headers });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain("&quot;authMode&quot;:&quot;oidc&quot;");
    const duplicate = `${APP_ORIGIN}${path}%20${"x".repeat(559)}%20${APP_ORIGIN}${path}`;
    const recovery = await app.request(duplicate, { headers });
    expect(recovery.status).toBe(404);
    expect(await recovery.text()).toContain(`href="${path}"`);
    expect((await app.request(duplicate)).status).toBe(401);
    expect((await app.request(`${APP_ORIGIN}/api/items/${path.slice(3)}`, { headers })).status).toBe(401);
    const callback = await browserSignIn("reader@example.test", path + query);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(path + query);
    const cookie = cookiePair(callback, "__Host-ah_session_v2");
    expect(cookie).toBeTruthy();
    expect(
      (await app.request(APP_ORIGIN + path + query, { headers: { ...headers, Cookie: cookie as string } }))
        .status,
    ).toBe(200);
  });

  it("completes OIDC login with PKCE, sets host-only signed cookie, rejects disallowed domains, and logs out", async () => {
    const { app, browserSignIn } = await buildOidcApp();

    // Disallowed domain is rejected with 403 and no session cookie
    const denied = await browserSignIn("mallory@evil.test");
    expect(denied.status).toBe(403);
    expect(cookiePair(denied, "__Host-ah_session_v2")).toBeNull();

    // Allowed domain succeeds and redirects to `next`
    const ok = await browserSignIn("alice@example.test", "/getting-started");
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/getting-started");
    const session = cookiePair(ok, "__Host-ah_session_v2");
    expect(session).toBeTruthy();

    // Authenticated API calls work with signed session cookie
    const me = await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: session as string } });
    expect(me.status).toBe(200);
    const meJson = (await me.json()) as { type: string; user: { email: string } };
    expect(meJson.type).toBe("user");
    expect(meJson.user.email).toBe("alice@example.test");

    // Tampered session cookie is rejected
    const bad = await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: `${session}tampered` } });
    expect(bad.status).toBe(401);

    // POST /auth/logout enforces CSRF and clears cookie
    const noCsrf = await app.request(`${APP_ORIGIN}/auth/logout`, {
      method: "POST",
      headers: { Cookie: session as string },
    });
    expect(noCsrf.status).toBe(403);

    const logout = await app.request(`${APP_ORIGIN}/auth/logout`, {
      method: "POST",
      headers: { Cookie: session as string, Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("__Host-ah_session_v2=;");
    expect(logout.headers.get("set-cookie")).toContain("__Host-ah_session=;");
  });

  it("runs the full OAuth 2.1 + PKCE broker flow and authenticates MCP & CLI with the minted aht.* token", async () => {
    const { app, browserSignIn } = await buildOidcApp();
    const ok = await browserSignIn("alice@example.test");
    const session = cookiePair(ok, "__Host-ah_session_v2") as string;

    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
    const unauthMcp = await app.request(`${APP_ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get("www-authenticate")).toContain(
      `${APP_ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );

    // 2. Discovery metadata (RFC 9728 & RFC 8414)
    const prm = await app.request(`${APP_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(prm.status).toBe(200);
    expect(await prm.json()).toMatchObject({
      resource: `${APP_ORIGIN}/mcp`,
      authorization_servers: [APP_ORIGIN],
    });

    const asMeta = await app.request(`${APP_ORIGIN}/.well-known/oauth-authorization-server`);
    expect(asMeta.status).toBe(200);
    expect(await asMeta.json()).toMatchObject({
      issuer: APP_ORIGIN,
      authorization_endpoint: `${APP_ORIGIN}/oauth/authorize`,
      token_endpoint: `${APP_ORIGIN}/oauth/token`,
      registration_endpoint: `${APP_ORIGIN}/oauth/register`,
    });

    // 3. Dynamic Client Registration (RFC 7591) — rejects non-loopback http://
    const badReg = await app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Evil", redirect_uris: ["http://evil.example/cb"] }),
    });
    expect(badReg.status).toBe(400);

    const redirectUri = "http://127.0.0.1:43210/callback";
    const regRes = await app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test CLI", redirect_uris: [redirectUri] }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // 4. Consent page -> approve -> single-use code
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    const authzUrl =
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&resource=${encodeURIComponent(`${APP_ORIGIN}/api/cli`)}` +
      `&response_type=code&state=st123&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;

    // Unauthenticated user is redirected to /auth/login
    const anonAuthz = await app.request(authzUrl);
    expect(anonAuthz.status).toBe(302);
    expect(anonAuthz.headers.get("location")).toMatch(/^\/auth\/login\?next=/);

    // The broker accepts a small set of local identifiers, including clients' trailing slashes.
    const target = new URL(authzUrl);
    for (const suffix of ["/mcp/", "/api/cli/", "/api/cli/me//"]) {
      target.searchParams.set("resource", APP_ORIGIN + suffix);
      expect((await app.request(target.toString())).status).toBe(302);
    }
    // Bound the original field before trimming. Unrelated state and redirect lengths are independent.
    target.searchParams.set("resource", `${APP_ORIGIN}/mcp`.padEnd(2049));
    const overlong = await app.request(target.toString());
    expect(overlong.status).toBe(400);
    expect(await overlong.json()).toMatchObject({ error: "invalid_target" });

    const consentRes = await app.request(authzUrl, { headers: { Cookie: session } });
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get("content-security-policy")).toContain(
      `form-action 'self' ${new URL(redirectUri).origin}`,
    );
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain('<meta name="referrer" content="same-origin">');
    const csrfMatch = /name="csrf_token" value="([^"]+)"/.exec(consentHtml);
    expect(csrfMatch?.[1]).toBeTruthy();

    const approveRes = await app.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: session,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: csrfMatch?.[1] as string, decision: "approve" }).toString(),
    });
    expect(approveRes.status).toBe(302);
    const cbUrl = new URL(approveRes.headers.get("location") as string);
    expect(cbUrl.origin).toBe("http://127.0.0.1:43210");
    expect(cbUrl.searchParams.get("state")).toBe("st123");
    const authCode = cbUrl.searchParams.get("code") as string;
    expect(authCode).toMatch(/^ahcode\./);

    // 5. Wrong PKCE verifier is rejected
    const badVerifier = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        code_verifier: "wrong-verifier-value",
        client_id: clientId,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(badVerifier.status).toBe(400);

    // 6. Valid PKCE exchange mints a delegated aht.* token
    const tokenRes = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as { access_token: string; token_type: string };
    expect(tokenBody.token_type).toBe("Bearer");
    expect(tokenBody.access_token).toMatch(/^aht\./);

    // Replaying the same code is rejected
    const replay = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(replay.status).toBe(400);

    // 7. Minted aht.* token works on /api/cli/me, rejects browser cookies, and cannot touch /api/tokens
    const cliMe = await app.request(`${APP_ORIGIN}/api/cli/me`, {
      headers: { Authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(cliMe.status).toBe(200);
    const cliMeJson = (await cliMe.json()) as { type: string; acts_for: { email: string } };
    expect(cliMeJson.type).toBe("agent");
    expect(cliMeJson.acts_for.email).toBe("alice@example.test");

    const cliWithCookie = await app.request(`${APP_ORIGIN}/api/cli/me`, {
      headers: { Authorization: `Bearer ${tokenBody.access_token}`, Cookie: session },
    });
    expect(cliWithCookie.status).toBe(401);

    const agentOnBrowserRoute = await app.request(`${APP_ORIGIN}/api/tokens`, {
      headers: { Authorization: `Bearer ${tokenBody.access_token}` },
    });
    expect(agentOnBrowserRoute.status).toBe(401);
  });

  it("supports direct /api/tokens management and CLI device-code login end-to-end", async () => {
    const { app, browserSignIn } = await buildOidcApp();
    const ok = await browserSignIn("alice@example.test");
    const session = cookiePair(ok, "__Host-ah_session_v2") as string;

    // Start device login from CLI (unauthenticated)
    const startRes = await app.request(`${APP_ORIGIN}/api/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "laptop-cli", scopes: ["read", "publish"] }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
    };
    expect(started.verification_uri).toBe(`${APP_ORIGIN}/device`);

    // Poll before approval -> pending
    const poll1 = await app.request(`${APP_ORIGIN}/api/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    expect(await poll1.json()).toMatchObject({ status: "pending" });

    // Human looks up & approves in browser
    const lookup = await app.request(
      `${APP_ORIGIN}/api/device/lookup?code=${encodeURIComponent(started.user_code)}`,
      { headers: { Cookie: session } },
    );
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toMatchObject({ status: "pending", name: "laptop-cli" });

    const approve = await app.request(`${APP_ORIGIN}/api/device/resolve`, {
      method: "POST",
      headers: {
        Cookie: session,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_code: started.user_code, decision: "approve" }),
    });
    expect(approve.status).toBe(200);

    // Poll after approval -> returns minted aht.* token once
    const poll2 = await app.request(`${APP_ORIGIN}/api/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    const approved = (await poll2.json()) as { status: string; token: string; token_id: string };
    expect(approved.status).toBe("approved");
    expect(approved.token).toMatch(/^aht\./);

    // Token works on /api/cli/me
    const meOk = await app.request(`${APP_ORIGIN}/api/cli/me`, {
      headers: { Authorization: `Bearer ${approved.token}` },
    });
    expect(meOk.status).toBe(200);

    // Human lists & revokes the token via /api/tokens
    const listRes = await app.request(`${APP_ORIGIN}/api/tokens`, { headers: { Cookie: session } });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { tokens: Array<{ id: string; name: string }> };
    expect(listed.tokens.some((tok) => tok.id === approved.token_id && tok.name === "laptop-cli")).toBe(true);

    const revokeRes = await app.request(`${APP_ORIGIN}/api/tokens/${approved.token_id}`, {
      method: "DELETE",
      headers: { Cookie: session, Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    });
    expect(revokeRes.status).toBe(200);

    // Revoked token is immediately rejected
    const meRevoked = await app.request(`${APP_ORIGIN}/api/cli/me`, {
      headers: { Authorization: `Bearer ${approved.token}` },
    });
    expect(meRevoked.status).toBe(401);
  });

  it("enforces durable multi-replica code consumption, resource audience binding, invalid_scope, and runtime agent_tokens disable with owner revocation", async () => {
    const replicaA = await buildOidcApp({ ADMIN_EMAILS: "alice@example.test" });
    const replicaB = await buildOidcApp({ ADMIN_EMAILS: "alice@example.test" });
    const ok = await replicaA.browserSignIn("alice@example.test");
    const session = cookiePair(ok, "__Host-ah_session_v2") as string;

    const redirectUri = "http://127.0.0.1:43211/callback";
    const regRes = await replicaA.app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "MCP Client", redirect_uris: [redirectUri] }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");

    // Explicit unknown scope must return 400 invalid_scope (never broaden to defaults).
    const badScope = await replicaA.app.request(
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code&scope=bogus_scope&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { headers: { Cookie: session } },
    );
    expect(badScope.status).toBe(400);
    expect(((await badScope.json()) as { error: string }).error).toBe("invalid_scope");

    // Authorize specifically for the `/mcp` protected resource.
    const authzUrl =
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code&resource=${encodeURIComponent(`${APP_ORIGIN}/mcp`)}` +
      `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;
    const consentHtml = await (await replicaA.app.request(authzUrl, { headers: { Cookie: session } })).text();
    expect(consentHtml).toContain("http://127.0.0.1:43211");
    const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(consentHtml)?.[1] as string;

    const approveRes = await replicaA.app.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: session,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: csrfToken, decision: "approve" }).toString(),
    });
    expect(approveRes.status).toBe(302);
    const code = new URL(approveRes.headers.get("location") as string).searchParams.get("code") as string;

    // Exchange on replica A succeeds.
    const tokA = await replicaA.app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(tokA.status).toBe(200);
    const { access_token: mcpToken } = (await tokA.json()) as { access_token: string };

    // Replaying the same code on replica B (distinct process/instance, same Postgres) is rejected!
    const tokB = await replicaB.app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(tokB.status).toBe(400);

    // MCP-bound token is refused on `/api/cli/me` (audience binding, P1-6).
    const wrongAudience = await replicaA.app.request(`${APP_ORIGIN}/api/cli/me`, {
      headers: { Authorization: `Bearer ${mcpToken}` },
    });
    expect(wrongAudience.status).toBe(401);

    // Loop 32 P2 #3: Prepare a 5-minute upload ticket BEFORE the admin disables `agent_tokens`,
    // then verify the ticket CANNOT publish its file once `agent_tokens` is toggled off!
    const preToggleBytes = new TextEncoder().encode("<html><body>blocked-after-disable</body></html>");
    const preToggleSha = createHash("sha256").update(preToggleBytes).digest("hex");
    const prepBeforeDisableRes = await replicaA.app.request(`${APP_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "prepare_file_publish",
          arguments: {
            kind: "html",
            title: "Should Not Publish After Disable",
            size: preToggleBytes.byteLength,
            sha256: preToggleSha,
          },
        },
      }),
    });
    expect(prepBeforeDisableRes.status).toBe(200);
    const prepRaw = await prepBeforeDisableRes.text();
    const prepJsonLine = prepRaw.startsWith("event:")
      ? (prepRaw
          .split("\n")
          .find((l) => l.startsWith("data:"))
          ?.slice(5)
          .trim() ?? "{}")
      : prepRaw;
    const prepRpc = JSON.parse(prepJsonLine) as {
      result?: { content?: Array<{ text?: string }>; structuredContent?: { upload_token?: string } };
    };
    const preToggleUploadToken =
      prepRpc.result?.structuredContent?.upload_token ??
      (JSON.parse(prepRpc.result?.content?.[0]?.text ?? "{}") as { upload_token?: string }).upload_token;
    expect(preToggleUploadToken).toBeTruthy();

    // Admin disables `agent_tokens` at runtime: OAuth registration refuses, existing bearer refuses,
    // pre-prepared upload ticket refuses (zero items created), yet owner can STILL list and revoke existing tokens (P1-4).
    const disableRes = await replicaA.app.request(`${APP_ORIGIN}/api/org/features`, {
      method: "PUT",
      headers: {
        Cookie: session,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ flag: "agent_tokens", enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const uploadFormWhileOff = new FormData();
    uploadFormWhileOff.append("file", new Blob([preToggleBytes], { type: "text/html" }), "blocked.html");
    const uploadWhileOff = await replicaA.app.request(`${APP_ORIGIN}/api/public/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${preToggleUploadToken}` },
      body: uploadFormWhileOff,
    });
    expect(uploadWhileOff.status).toBe(401);
    const blockedItems = await t.handle.sql`
      SELECT id FROM items WHERE title = 'Should Not Publish After Disable'
    `;
    expect(blockedItems).toHaveLength(0);

    const regWhileOff = await replicaA.app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Blocked", redirect_uris: [redirectUri] }),
    });
    expect(regWhileOff.status).toBe(403);

    const mcpWhileOff = await replicaA.app.request(`${APP_ORIGIN}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mcpToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(mcpWhileOff.status).toBe(401);

    const listWhileOff = await replicaA.app.request(`${APP_ORIGIN}/api/tokens`, {
      headers: { Cookie: session },
    });
    expect(listWhileOff.status).toBe(200);
    const listedTokens = ((await listWhileOff.json()) as { tokens: Array<{ id: string }> }).tokens;
    expect(listedTokens.length).toBeGreaterThan(0);

    const revokeWhileOff = await replicaA.app.request(`${APP_ORIGIN}/api/tokens/${listedTokens[0]?.id}`, {
      method: "DELETE",
      headers: { Cookie: session, Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    });
    expect(revokeWhileOff.status).toBe(200);
  });

  it("enforces canonical base64url codes, exchange-time resource binding, blank scope rejection, and slash-terminated OIDC issuers", async () => {
    const slashIssuer = "https://idp.example.test/";
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "slash-k1";
    jwk.alg = "RS256";
    const jwks = createLocalJWKSet({ keys: [jwk] });

    let nextEmail = "alice@example.test";
    let nextSub = "sub-alice";
    let lastNonce = "";
    let lastChallenge = "";

    const slashFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://idp.example.test/.well-known/openid-configuration") {
        return new Response(
          JSON.stringify({
            issuer: slashIssuer,
            authorization_endpoint: "https://idp.example.test/authorize",
            token_endpoint: "https://idp.example.test/token",
            jwks_uri: "https://idp.example.test/jwks",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://idp.example.test/token") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        const computed = createHash("sha256")
          .update(body.get("code_verifier") ?? "", "ascii")
          .digest("base64url");
        if (computed !== lastChallenge) return new Response("{}", { status: 400 });
        const idToken = await new SignJWT({
          email: nextEmail,
          email_verified: true,
          name: "Alice Slash",
          nonce: lastNonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "slash-k1" })
          .setIssuer(slashIssuer)
          .setAudience(OIDC_CLIENT_ID)
          .setSubject(nextSub)
          .setExpirationTime("5m")
          .sign(privateKey);
        return new Response(JSON.stringify({ id_token: idToken, access_token: "at", token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const cfg = loadConfig(oidcEnv({ OIDC_ISSUER: slashIssuer }));
    expect(cfg.oidc?.issuer).toBe(slashIssuer);
    const app = createApp({
      config: cfg,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "top-secret-client-value" },
      oidcFetch: slashFetch,
      oidcKeys: jwks,
      log: { warn: () => {}, error: () => {} },
    });

    async function signInAs(email: string, sub: string) {
      nextEmail = email;
      nextSub = sub;
      const loginRes = await app.request(`${APP_ORIGIN}/auth/login`);
      expect(loginRes.status).toBe(302);
      const loc = new URL(loginRes.headers.get("location") as string);
      lastNonce = loc.searchParams.get("nonce") as string;
      lastChallenge = loc.searchParams.get("code_challenge") as string;
      const txCookie = cookiePair(loginRes, "__Host-ah_oidc_tx") as string;
      return app.request(
        `${APP_ORIGIN}/auth/callback?code=c1&state=${encodeURIComponent(loc.searchParams.get("state") as string)}`,
        { headers: { Cookie: txCookie } },
      );
    }

    // 1. Slash-terminated issuer signs in cleanly
    const res1 = await signInAs("alice@example.test", "sub-alice-1");
    expect(res1.status).toBe(302);
    const session1 = cookiePair(res1, "__Host-ah_session_v2") as string;
    const me1 = (await (
      await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: session1 } })
    ).json()) as {
      user: { id: string; email: string };
    };

    // 2. Same (issuer, sub) changing email keeps the SAME stable Hub user ID
    const res2 = await signInAs("alice.renamed@example.test", "sub-alice-1");
    expect(res2.status).toBe(302);
    let session2 = cookiePair(res2, "__Host-ah_session_v2") as string;
    const me2 = (await (
      await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: session2 } })
    ).json()) as {
      user: { id: string; email: string };
    };
    expect(me2.user.id).toBe(me1.user.id);
    expect(me2.user.email).toBe("alice.renamed@example.test");

    // 3. Different subject with recycled email is refused with 403 AND persists a denied user.sign_in audit row
    const recycled = await signInAs("alice.renamed@example.test", "sub-new-person");
    expect(recycled.status).toBe(403);
    expect(cookiePair(recycled, "__Host-ah_session_v2")).toBeNull();

    const mismatchAudits = await t.handle
      .sql`SELECT action, outcome, reason FROM audit_events WHERE action = 'user.sign_in' AND outcome = 'denied' AND reason = 'oidc_subject_mismatch'`;
    expect(mismatchAudits.length).toBeGreaterThanOrEqual(1);

    // 3b. Previously signed-in unbound account (pre-0037) AND provisioned/legacy null-timestamp
    // account without invitation provenance are BOTH NOT auto-claimed by email; ONLY genuine
    // unsigned invitations (invitedByUserId IS NOT NULL && signedInAt IS NULL) link once.
    const org = await ensureOrg(t.db, { name: cfg.orgName });
    const legacySignIn = await signInUser(t.db, { orgId: org.id, email: "legacy.signedin@example.test" });

    // Alice publishes a private item and shares it with legacy.signedin@example.test BEFORE recovery.
    const pubRes = await app.request(`${APP_ORIGIN}/api/items`, {
      method: "POST",
      headers: {
        Cookie: session2,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Legacy Grant Verification",
        kind: "html",
        html: "<!doctype html><p>grant intact</p>",
      }),
    });
    expect(pubRes.status).toBe(201);
    const { item: sharedItem } = (await pubRes.json()) as { item: { id: string } };
    const shareRes = await app.request(`${APP_ORIGIN}/api/items/${sharedItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: session2,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ email: "legacy.signedin@example.test", role: "viewer" }] }),
    });
    expect(shareRes.status).toBe(200);

    const legacyAttempt = await signInAs("legacy.signedin@example.test", "sub-claiming-legacy");
    expect(legacyAttempt.status).toBe(403);
    const legacyAudits = await t.handle
      .sql`SELECT reason FROM audit_events WHERE action = 'user.sign_in' AND outcome = 'denied' AND reason = 'oidc_unbound_existing_account'`;
    expect(legacyAudits.length).toBeGreaterThanOrEqual(1);

    // Ambiguous null-signed_in_at row created by createUser (no invited_by_user_id) MUST NOT auto-link,
    // and MUST appear alongside previously signed-in rows in Step 1's inventory query!
    const provisioned = await createUser(t.db, {
      orgId: org.id,
      email: "provisioned.null@example.test",
      displayName: "Provisioned User",
    });
    const provShare = await app.request(`${APP_ORIGIN}/api/items/${sharedItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: session2,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ email: provisioned.email, role: "viewer" }] }),
    });
    expect(provShare.status).toBe(200);
    const provisionedAttempt = await signInAs(provisioned.email, "sub-hijack-provisioned");
    expect(provisionedAttempt.status).toBe(403);

    // Extract Step 1 (inventory SELECT) and Step 3 (DO $$ ... END $$; block) directly from
    // docs/SELF-HOSTING.md so the test executes the published runbook SQL verbatim!
    const selfHostingMd = readFileSync(resolve(import.meta.dirname, "../../../docs/SELF-HOSTING.md"), "utf8");
    const sqlBlocks = [...selfHostingMd.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => (m[1] ?? "").trim());
    const inventorySql = sqlBlocks.find((b) => b.includes("FROM users") && b.includes("invited_by_user_id"));
    const recoveryBlock = sqlBlocks.find((b) => b.includes("DO $$") && b.includes("user.oidc_link"));
    expect(inventorySql).toBeTruthy();
    expect(recoveryBlock).toBeTruthy();
    const doBlockMatch = /DO \$\$[\s\S]*?END \$\$;/.exec(recoveryBlock as string);
    expect(doBlockMatch?.[0]).toBeTruthy();
    const publishedDoBlock = doBlockMatch?.[0] as string;

    // Run Step 1's exact published inventory query: must include BOTH legacy signed-in AND provisioned rows!
    const inventoryRows = (await t.handle.sql.unsafe(inventorySql as string)) as unknown as Array<{
      id: string;
      org_id: string;
      email: string;
    }>;
    expect(inventoryRows.some((r) => r.email === "legacy.signedin@example.test")).toBe(true);
    expect(inventoryRows.some((r) => r.email === "provisioned.null@example.test")).toBe(true);

    const [legacyPgRow] = (await t.handle
      .sql`SELECT id::text AS id, org_id::text AS org_id FROM users WHERE email = 'legacy.signedin@example.test'`) as unknown as Array<{
      id: string;
      org_id: string;
    }>;
    const [operatorPgRow] = (await t.handle
      .sql`SELECT id::text AS id FROM users WHERE email = 'alice.renamed@example.test'`) as unknown as Array<{
      id: string;
    }>;
    expect(legacyPgRow?.id).toBeTruthy();
    expect(operatorPgRow?.id).toBeTruthy();

    // Use a punctuation-bearing valid ASCII subject (with apostrophe, double quote, dollar, backslash)
    // and exercise BOTH the published shell invocation (via a recording psql stub) AND the published DO block!
    const trickyLegacySub = `sub-o'brien"$1\\legacy`;
    expect(isValidOidcSubject(trickyLegacySub)).toBe(true);

    const shBlocks = [...selfHostingMd.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => (m[1] ?? "").trim());
    const recoverySh = shBlocks.find((b) => b.includes("psql") && b.includes("oidc-recovery.sql"));
    expect(recoverySh).toBeTruthy();
    const stubDir = mkdtempSync(join(tmpdir(), "oidc-recovery-sh-"));
    const staleIssuer = "https://stale-old-idp.example.test";
    let shellExpectedForStale = "";
    let shellIssuerForStale = "";
    try {
      const recordPath = join(stubDir, "args.json");
      const psqlStub = join(stubDir, "psql");
      writeFileSync(
        psqlStub,
        `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)));\n`,
      );
      chmodSync(psqlStub, 0o755);
      // Even with a stale inherited EXPECTED_ISSUER in the environment, the published shell command
      // MUST derive expected_issuer from OIDC_PROVIDER + OIDC_ISSUER and ignore EXPECTED_ISSUER!
      const shRes = spawnSync("/bin/sh", ["-eu", "-c", recoverySh as string], {
        input: `${slashIssuer}\n${trickyLegacySub}\nops-admin@example.test\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH ?? ""}`,
          DATABASE_URL: "postgres://stub/db",
          ORG_UUID: legacyPgRow?.org_id as string,
          USER_UUID: legacyPgRow?.id as string,
          ADMIN_USER_UUID: operatorPgRow?.id as string,
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: slashIssuer,
          EXPECTED_ISSUER: staleIssuer,
        },
      });
      expect(shRes.status, shRes.stderr).toBe(0);
      const recordedArgs = JSON.parse(readFileSync(recordPath, "utf8")) as string[];
      expect(recordedArgs).toContain(`sub=${trickyLegacySub}`);
      expect(recordedArgs).toContain(`issuer=${slashIssuer}`);
      expect(recordedArgs).toContain(`expected_issuer=${slashIssuer}`);
      expect(recordedArgs).not.toContain(`expected_issuer=${staleIssuer}`);
      expect(recordedArgs).toContain("operator_ref=ops-admin@example.test");

      // When stdin supplies the stale issuer (matching stale EXPECTED_ISSUER, NOT active OIDC_ISSUER),
      // capture the exact psql variables so we can assert the SQL transaction rejects it with zero writes.
      rmSync(recordPath, { force: true });
      const staleInputRes = spawnSync("/bin/sh", ["-c", recoverySh as string], {
        input: `${staleIssuer}\n${trickyLegacySub}\nops-admin@example.test\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH ?? ""}`,
          DATABASE_URL: "postgres://stub/db",
          ORG_UUID: legacyPgRow?.org_id as string,
          USER_UUID: legacyPgRow?.id as string,
          ADMIN_USER_UUID: operatorPgRow?.id as string,
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: slashIssuer,
          EXPECTED_ISSUER: staleIssuer,
        },
      });
      expect(staleInputRes.status, staleInputRes.stderr).toBe(0);
      const staleRecorded = JSON.parse(readFileSync(recordPath, "utf8")) as string[];
      shellExpectedForStale =
        staleRecorded.find((a) => a.startsWith("expected_issuer="))?.slice("expected_issuer=".length) ?? "";
      shellIssuerForStale = staleRecorded.find((a) => a.startsWith("issuer="))?.slice("issuer=".length) ?? "";
      expect(shellExpectedForStale).toBe(slashIssuer);
      expect(shellIssuerForStale).toBe(staleIssuer);

      // GitHub OAuth mode MUST derive https://github.com even without OIDC_ISSUER and with stale EXPECTED_ISSUER.
      rmSync(recordPath, { force: true });
      const githubEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH ?? ""}`,
        DATABASE_URL: "postgres://stub/db",
        ORG_UUID: legacyPgRow?.org_id as string,
        USER_UUID: legacyPgRow?.id as string,
        ADMIN_USER_UUID: operatorPgRow?.id as string,
        OIDC_PROVIDER: "github",
        EXPECTED_ISSUER: staleIssuer,
      };
      delete githubEnv.OIDC_ISSUER;
      const ghRes = spawnSync("/bin/sh", ["-c", recoverySh as string], {
        input: `https://github.com\n123456\nops-admin@example.test\n`,
        encoding: "utf8",
        env: githubEnv,
      });
      expect(ghRes.status, ghRes.stderr).toBe(0);
      const ghArgs = JSON.parse(readFileSync(recordPath, "utf8")) as string[];
      expect(ghArgs).toContain("expected_issuer=https://github.com");

      // Missing OIDC_ISSUER under OIDC_PROVIDER=oidc MUST fail BEFORE invoking psql!
      rmSync(recordPath, { force: true });
      const missingIssuerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH ?? ""}`,
        DATABASE_URL: "postgres://stub/db",
        ORG_UUID: legacyPgRow?.org_id as string,
        USER_UUID: legacyPgRow?.id as string,
        ADMIN_USER_UUID: operatorPgRow?.id as string,
        OIDC_PROVIDER: "oidc",
        EXPECTED_ISSUER: staleIssuer,
      };
      delete missingIssuerEnv.OIDC_ISSUER;
      const missingIssuerRes = spawnSync("/bin/sh", ["-c", recoverySh as string], {
        input: `${slashIssuer}\n${trickyLegacySub}\nops-admin@example.test\n`,
        encoding: "utf8",
        env: missingIssuerEnv,
      });
      expect(missingIssuerRes.status).not.toBe(0);
      expect(existsSync(recordPath)).toBe(false);

      // EOF after issuer under plain `/bin/sh` (without `-e`) MUST abort before invoking psql!
      rmSync(recordPath, { force: true });
      const eofRes = spawnSync("/bin/sh", ["-c", recoverySh as string], {
        input: `${slashIssuer}\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH ?? ""}`,
          DATABASE_URL: "postgres://stub/db",
          ORG_UUID: legacyPgRow?.org_id as string,
          USER_UUID: legacyPgRow?.id as string,
          ADMIN_USER_UUID: operatorPgRow?.id as string,
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: slashIssuer,
        },
      });
      expect(eofRes.status).not.toBe(0);
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }

    // Blank subject, malformed host issuer (space), mismatched/stale expected_issuer, tab-only
    // operator_ref, and nonexistent or cross-org operator_user_id reaching the published SQL DO block
    // MUST ALL raise, leave the user unbound, and write ZERO audit rows!
    const runRecoveryWith = async (
      issuerVal: string,
      subVal: string,
      expectedIssuerVal = slashIssuer,
      operatorRefVal = "ops-admin@example.test",
      operatorUserIdVal: string = operatorPgRow?.id as string,
    ) => {
      await t.handle.sql.begin(async (tx) => {
        await tx`SELECT
          set_config('nudocs.org_id',           ${legacyPgRow?.org_id as string},   true),
          set_config('nudocs.target_user_id',   ${legacyPgRow?.id as string},       true),
          set_config('nudocs.operator_user_id', ${operatorUserIdVal},               true),
          set_config('nudocs.operator_ref',     ${operatorRefVal},                  true),
          set_config('nudocs.expected_issuer',  ${expectedIssuerVal},               true),
          set_config('nudocs.issuer',           ${issuerVal},                       true),
          set_config('nudocs.sub',              ${subVal},                          true)`;
        await tx.unsafe(publishedDoBlock);
      });
    };
    const otherOrg = await ensureOrg(t.db, { name: "Other Org Recovery Check" });
    const otherOrgUser = await signInUser(t.db, { orgId: otherOrg.id, email: "other-admin@example.test" });
    const [otherOrgUserPg] = (await t.handle
      .sql`SELECT id::text AS id FROM users WHERE email = 'other-admin@example.test'`) as unknown as Array<{
      id: string;
    }>;
    expect(otherOrgUser.user.id).toBeTruthy();

    await expect(runRecoveryWith(slashIssuer, "")).rejects.toThrow(/invalid OIDC subject/);
    await expect(
      runRecoveryWith("https://idp example.test", trickyLegacySub, "https://idp example.test"),
    ).rejects.toThrow(/invalid OIDC issuer/);
    await expect(
      runRecoveryWith(shellIssuerForStale, trickyLegacySub, shellExpectedForStale),
    ).rejects.toThrow(/does not match installation expected_issuer/);
    await expect(runRecoveryWith(slashIssuer, trickyLegacySub, slashIssuer, "\t\t")).rejects.toThrow(
      /operator_ref is required/,
    );
    await expect(
      runRecoveryWith(
        slashIssuer,
        trickyLegacySub,
        slashIssuer,
        "ops-admin@example.test",
        "00000000-0000-4000-8000-000000000099",
      ),
    ).rejects.toThrow(/does not exist in target org/);
    await expect(
      runRecoveryWith(
        slashIssuer,
        trickyLegacySub,
        slashIssuer,
        "ops-admin@example.test",
        otherOrgUserPg?.id as string,
      ),
    ).rejects.toThrow(/does not exist in target org/);
    const [stillUnbound] = (await t.handle
      .sql`SELECT oidc_issuer, oidc_sub FROM users WHERE id = ${legacyPgRow?.id as string}::uuid`) as unknown as Array<{
      oidc_issuer: string | null;
      oidc_sub: string | null;
    }>;
    expect(stillUnbound?.oidc_issuer).toBeNull();
    expect(stillUnbound?.oidc_sub).toBeNull();
    expect(await t.handle.sql`SELECT id FROM audit_events WHERE action = 'user.oidc_link'`).toHaveLength(0);

    const runRecoveryVerbatim = () => runRecoveryWith(slashIssuer, trickyLegacySub);
    await runRecoveryVerbatim();

    // Recovered user signs in with the punctuation-bearing subject, retains stable user ID AND
    // existing item grant, and audit attributes operator separately.
    const recoveredSignIn = await signInAs("legacy.signedin@example.test", trickyLegacySub);
    expect(recoveredSignIn.status).toBe(302);
    const recoveredSession = cookiePair(recoveredSignIn, "__Host-ah_session_v2") as string;
    const recoveredMe = (await (
      await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: recoveredSession } })
    ).json()) as { user: { id: string } };
    expect(recoveredMe.user.id).toBe(legacySignIn.user.id);
    const recoveredItemRes = await app.request(`${APP_ORIGIN}/api/items/${sharedItem.id}`, {
      headers: { Cookie: recoveredSession },
    });
    expect(recoveredItemRes.status).toBe(200);

    const recoveryAudits = (await t.handle
      .sql`SELECT actor_user_id::text AS actor_user_id, action, outcome, detail FROM audit_events WHERE action = 'user.oidc_link'`) as unknown as Array<{
      actor_user_id: string;
      action: string;
      outcome: string;
      detail: { targetUserId: string; operator: string; via: string };
    }>;
    expect(recoveryAudits).toHaveLength(1);
    expect(recoveryAudits[0]?.actor_user_id).toBe(operatorPgRow?.id);
    expect(recoveryAudits[0]?.actor_user_id).not.toBe(legacyPgRow?.id);
    expect(recoveryAudits[0]?.detail.targetUserId).toBe(legacyPgRow?.id);

    // Repeating the recovery transaction MUST fail & roll back with zero duplicate audit rows.
    await expect(runRecoveryVerbatim()).rejects.toThrow(/expected 1 unbound user row/);
    const afterRepeatAudits = await t.handle.sql`SELECT id FROM audit_events WHERE action = 'user.oidc_link'`;
    expect(afterRepeatAudits).toHaveLength(1);

    // Genuine invitation created via sharing (invited_by_user_id IS NOT NULL, signed_in_at IS NULL) DOES auto-link once!
    const inviteShare = await app.request(`${APP_ORIGIN}/api/items/${sharedItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: session2,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ email: "invited.user@example.test", role: "viewer" }] }),
    });
    expect(inviteShare.status).toBe(200);
    const [invitedRow] = (await t.handle
      .sql`SELECT id::text AS id, invited_by_user_id::text AS invited_by_user_id FROM users WHERE org_id = ${legacyPgRow?.org_id as string}::uuid AND email = 'invited.user@example.test'`) as unknown as Array<{
      id: string;
      invited_by_user_id: string | null;
    }>;
    expect(invitedRow?.invited_by_user_id).toBe(operatorPgRow?.id);
    const invitedSignIn = await signInAs("invited.user@example.test", "sub-invited-1");
    expect(invitedSignIn.status).toBe(302);
    const invitedSession = cookiePair(invitedSignIn, "__Host-ah_session_v2") as string;
    const [linkedInvitedRow] = (await t.handle
      .sql`SELECT id::text AS id, oidc_sub FROM users WHERE org_id = ${legacyPgRow?.org_id as string}::uuid AND email = 'invited.user@example.test'`) as unknown as Array<{
      id: string;
      oidc_sub: string | null;
    }>;
    expect(linkedInvitedRow?.id).toBe(invitedRow?.id);
    expect(linkedInvitedRow?.oidc_sub).toBe("sub-invited-1");
    expect(
      (await app.request(`${APP_ORIGIN}/api/items/${sharedItem.id}`, { headers: { Cookie: invitedSession } }))
        .status,
    ).toBe(200);

    // Rename-versus-existing-email collision returns 403, persists an oidc_email_collision audit
    // event, AND revokes the colliding subject's prior session & delegated tokens (Loop 26 P1 #3)!
    const alicePriorSession = session2;
    expect(
      (await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: alicePriorSession } })).status,
    ).toBe(200);
    const alicePriorTokRes = await app.request(`${APP_ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: alicePriorSession,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "alice-before-collision", scopes: ["read"], resource: "cli" }),
    });
    expect(alicePriorTokRes.status).toBe(201);
    const { token: alicePriorBearer } = (await alicePriorTokRes.json()) as { token: string };
    const renameCollision = await signInAs("invited.user@example.test", "sub-alice-1");
    expect(renameCollision.status).toBe(403);
    const collisionAudits = await t.handle
      .sql`SELECT reason FROM audit_events WHERE action = 'user.sign_in' AND outcome = 'denied' AND reason = 'oidc_email_collision'`;
    expect(collisionAudits.length).toBeGreaterThanOrEqual(1);
    expect(
      (await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: alicePriorSession } })).status,
    ).toBe(401);
    expect(
      (
        await app.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${alicePriorBearer}` },
        })
      ).status,
    ).toBe(401);
    // Re-sign in Alice with her own email to keep subsequent test sections authorized.
    const aliceReSignIn = await signInAs("alice.renamed@example.test", "sub-alice-1");
    expect(aliceReSignIn.status).toBe(302);
    const aliceFreshSession = cookiePair(aliceReSignIn, "__Host-ah_session_v2") as string;
    expect(aliceFreshSession).toBeTruthy();
    session2 = aliceFreshSession;
    // Pre-collision session MUST remain rejected even after legitimate recovery (Loop 26 P1 #2)!
    expect(
      (await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: alicePriorSession } })).status,
    ).toBe(401);

    // 3c. Explicit default port in OIDC_ISSUER is preserved verbatim; whitespace, bare ?/#, and >512 chars rejected.
    expect(loadConfig(oidcEnv({ OIDC_ISSUER: "https://idp.example.test:443/tenant/" })).oidc?.issuer).toBe(
      "https://idp.example.test:443/tenant/",
    );
    expect(() => loadConfig(oidcEnv({ OIDC_ISSUER: " https://idp.example.test " }))).toThrow(ConfigError);
    expect(() => loadConfig(oidcEnv({ OIDC_ISSUER: "https://idp.example.test?" }))).toThrow(ConfigError);
    expect(() => loadConfig(oidcEnv({ OIDC_ISSUER: "https://idp.example.test#" }))).toThrow(ConfigError);
    expect(() => loadConfig(oidcEnv({ OIDC_ISSUER: `https://idp.example.test/${"a".repeat(500)}` }))).toThrow(
      ConfigError,
    );
    expect(isValidOidcSubject("User Name 123")).toBe(true);
    expect(isValidOidcSubject("bad\u0085ctrl")).toBe(false);
    expect(isValidOidcSubject("non-ascii-é")).toBe(false);

    // 3d. BLOB_VOLUME_ROOT permits valid subdirectories inside the mounted volume and refuses roots outside it.
    expect(
      loadConfig(
        oidcEnv({
          BLOB_DRIVER: "fs",
          BLOB_VOLUME_ROOT: "/var/lib/nudocs-hub/blobs",
          BLOB_ROOT: "/var/lib/nudocs-hub/blobs/team-a",
        }),
      ).blobRoot,
    ).toMatch(/(?:^|\/private)\/var\/lib\/nudocs-hub\/blobs\/team-a$/);
    expect(() =>
      loadConfig(
        oidcEnv({
          BLOB_DRIVER: "fs",
          BLOB_VOLUME_ROOT: "/var/lib/nudocs-hub/blobs",
          BLOB_ROOT: "/tmp/outside-volume",
        }),
      ),
    ).toThrow(ConfigError);

    // 4. Register OAuth client and test empty scope rejection + exchange-time resource binding + canonical code
    const redirectUri = "http://127.0.0.1:43219/cb";
    const reg = (await (
      await app.request(`${APP_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Audit Client", redirect_uris: [redirectUri] }),
      })
    ).json()) as { client_id: string };
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");

    // Explicitly empty scope="" must fail with invalid_scope (not expand to default scopes)
    const emptyScope = await app.request(
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code&scope=&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { headers: { Cookie: session2 } },
    );
    expect(emptyScope.status).toBe(400);
    expect(((await emptyScope.json()) as { error: string }).error).toBe("invalid_scope");

    // Authorize WITHOUT `resource`, then exchange WITH `resource=${APP_ORIGIN}/mcp`
    const consentHtml = await (
      await app.request(
        `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}` +
          `&redirect_uri=${encodeURIComponent(redirectUri)}` +
          `&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
        { headers: { Cookie: session2 } },
      )
    ).text();
    const csrf = /name="csrf_token" value="([^"]+)"/.exec(consentHtml)?.[1] as string;
    const approve = await app.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: session2,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: csrf, decision: "approve" }).toString(),
    });
    const code = new URL(approve.headers.get("location") as string).searchParams.get("code") as string;

    // Non-canonical base64url padding on signature must be rejected before redeeming
    const padded = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: `${code}=`,
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        resource: `${APP_ORIGIN}/mcp`,
      }).toString(),
    });
    expect(padded.status).toBe(400);

    // Non-string JSON resource or repeated form resource must be rejected with 400 invalid_target
    const badJsonRes = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        resource: [`${APP_ORIGIN}/mcp`],
      }),
    });
    expect(badJsonRes.status).toBe(400);
    expect(((await badJsonRes.json()) as { error: string }).error).toBe("invalid_target");

    const dupFormRes = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([
        ["grant_type", "authorization_code"],
        ["code", code],
        ["code_verifier", verifier],
        ["client_id", reg.client_id],
        ["redirect_uri", redirectUri],
        ["resource", `${APP_ORIGIN}/mcp`],
        ["resource", `${APP_ORIGIN}/api/cli`],
      ]).toString(),
    });
    expect(dupFormRes.status).toBe(400);
    expect(((await dupFormRes.json()) as { error: string }).error).toBe("invalid_target");

    // Non-string JSON scope and repeated form scope on /oauth/token must be rejected with 400 invalid_scope
    const badJsonScope = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        scope: ["read"],
      }),
    });
    expect(badJsonScope.status).toBe(400);
    expect(((await badJsonScope.json()) as { error: string }).error).toBe("invalid_scope");

    const dupFormScope = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([
        ["grant_type", "authorization_code"],
        ["code", code],
        ["code_verifier", verifier],
        ["client_id", reg.client_id],
        ["redirect_uri", redirectUri],
        ["scope", "read"],
        ["scope", "publish"],
      ]).toString(),
    });
    expect(dupFormScope.status).toBe(400);
    expect(((await dupFormScope.json()) as { error: string }).error).toBe("invalid_scope");

    // Repeated scalar parameters (matching AND conflicting) MUST be rejected at both /oauth/authorize and /oauth/token!
    for (const dupQuery of [
      `client_id=${encodeURIComponent(reg.client_id)}&client_id=${encodeURIComponent(reg.client_id)}`,
      `client_id=${encodeURIComponent(reg.client_id)}&client_id=other&redirect_uri=${encodeURIComponent(redirectUri)}`,
      `client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      `client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=a&state=b`,
      `client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge=${encodeURIComponent(challenge)}`,
    ]) {
      const dupAuthz = await app.request(
        `${APP_ORIGIN}/oauth/authorize?${dupQuery}&response_type=code&code_challenge_method=S256`,
        { headers: { Cookie: session2 } },
      );
      expect(dupAuthz.status, dupQuery).toBe(400);
      expect(((await dupAuthz.json()) as { error: string }).error, dupQuery).toBe("invalid_request");
    }

    for (const dupPairs of [
      [
        ["grant_type", "authorization_code"],
        ["code", code],
        ["code", code],
        ["code_verifier", verifier],
        ["client_id", reg.client_id],
        ["redirect_uri", redirectUri],
      ],
      [
        ["grant_type", "authorization_code"],
        ["code", code],
        ["code_verifier", verifier],
        ["client_id", reg.client_id],
        ["client_id", "other-client"],
        ["redirect_uri", redirectUri],
      ],
    ] as Array<Array<[string, string]>>) {
      const dupToken = await app.request(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(dupPairs).toString(),
      });
      expect(dupToken.status).toBe(400);
      expect(((await dupToken.json()) as { error: string }).error).toBe("invalid_request");
    }

    // Raw JSON token bodies with matching, conflicting, or Unicode-escaped duplicate top-level keys MUST also be rejected!
    for (const [label, rawJson, expectedErr] of [
      [
        "matching duplicate code",
        `{"grant_type":"authorization_code","code":${JSON.stringify(code)},"code":${JSON.stringify(code)},"code_verifier":${JSON.stringify(verifier)},"client_id":${JSON.stringify(reg.client_id)},"redirect_uri":${JSON.stringify(redirectUri)}}`,
        "invalid_request",
      ],
      [
        "conflicting unicode-escaped duplicate code",
        `{"grant_type":"authorization_code","code":${JSON.stringify(code)},"\\u0063ode":"ahcode.other","code_verifier":${JSON.stringify(verifier)},"client_id":${JSON.stringify(reg.client_id)},"redirect_uri":${JSON.stringify(redirectUri)}}`,
        "invalid_request",
      ],
      [
        "duplicate resource",
        `{"grant_type":"authorization_code","code":${JSON.stringify(code)},"code_verifier":${JSON.stringify(verifier)},"client_id":${JSON.stringify(reg.client_id)},"redirect_uri":${JSON.stringify(redirectUri)},"resource":${JSON.stringify(`${APP_ORIGIN}/mcp`)},"resource":${JSON.stringify(`${APP_ORIGIN}/api/cli`)}}`,
        "invalid_target",
      ],
      [
        "duplicate scope",
        `{"grant_type":"authorization_code","code":${JSON.stringify(code)},"code_verifier":${JSON.stringify(verifier)},"client_id":${JSON.stringify(reg.client_id)},"redirect_uri":${JSON.stringify(redirectUri)},"scope":"read","scope":"read"}`,
        "invalid_scope",
      ],
    ] as const) {
      const dupJsonToken = await app.request(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawJson,
      });
      expect(dupJsonToken.status, label).toBe(400);
      expect(((await dupJsonToken.json()) as { error: string }).error, label).toBe(expectedErr);
    }

    // Session cookie signing purpose is versioned (`ah:session:v2`) and requires `iss`: an old
    // replica verifying the legacy email-keyed `ah:session` purpose MUST reject new cookies,
    // and cookies missing `iss` MUST be rejected!
    const v2Cookie = signSessionCookie(SESSION_SECRET, {
      userId: "u_test_1",
      orgId: "org_test_1",
      email: "alice@example.test",
      iss: "https://idp.example.test",
    });
    expect(verifySessionCookie(SESSION_SECRET, v2Cookie)?.userId).toBe("u_test_1");
    expect(verifySessionCookie(SESSION_SECRET, v2Cookie)?.iss).toBe("https://idp.example.test");
    expect(verifyHmacPayload(SESSION_SECRET, "ah:session", v2Cookie)).toBeNull();
    const legacyV1Cookie = signHmacPayload(SESSION_SECRET, "ah:session", {
      userId: "u_test_1",
      orgId: "org_test_1",
      email: "alice@example.test",
      iss: "https://idp.example.test",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(verifySessionCookie(SESSION_SECRET, legacyV1Cookie)).toBeNull();
    const missingIssCookie = signHmacPayload(SESSION_SECRET, "ah:session:v2", {
      userId: "u_test_1",
      orgId: "org_test_1",
      email: "alice@example.test",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(verifySessionCookie(SESSION_SECRET, missingIssCookie)).toBeNull();

    // Concurrent redemptions of the same pre-issued grant can mint AT MOST ONE token!
    const exchangeBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      resource: `${APP_ORIGIN}/mcp`,
    }).toString();
    const [raceA, raceB] = await Promise.all([
      app.request(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: exchangeBody,
      }),
      app.request(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: exchangeBody,
      }),
    ]);
    const okRes = raceA.status === 200 ? raceA : raceB;
    const failRes = raceA.status === 200 ? raceB : raceA;
    expect(okRes.status).toBe(200);
    expect(failRes.status).toBe(400);
    const { access_token: mcpToken } = (await okRes.json()) as { access_token: string };
    expect(
      (
        await app.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${mcpToken}` },
        })
      ).status,
    ).toBe(401);
  });

  it("emits WWW-Authenticate Bearer discovery challenges in AUTH_MODE=dev when agent_tokens is enabled via org override", async () => {
    const devOrigin = "http://127.0.0.1:3080";
    const config = loadConfig(
      baseEnv({
        AUTH_MODE: "dev",
        APP_ORIGIN: devOrigin,
        CONTENT_ORIGIN_TEMPLATE: "http://{label}.content.127.0.0.1.nip.io:3080",
        ALLOWED_EMAIL_DOMAINS: "example.test",
        ADMIN_EMAILS: "admin@example.test",
        FEATURE_AGENT_TOKENS: "0",
      }),
    );
    const app = createApp({ config, db: t.db, blobs: new MemoryBlobStore() });

    // Before enabling agent_tokens via per-org override, unauthenticated /api/cli/me and /mcp return 401 without Bearer challenge.
    const beforeCli = await app.request(`${devOrigin}/api/cli/me`);
    expect(beforeCli.status).toBe(401);
    expect(beforeCli.headers.get("www-authenticate")).toBeNull();

    // Enable agent_tokens at runtime via per-org feature override (as an admin in dev mode):
    const enableRes = await app.request(`${devOrigin}/api/org/features`, {
      method: "PUT",
      headers: {
        "x-dev-user": "admin@example.test",
        Origin: devOrigin,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ flag: "agent_tokens", enabled: true }),
    });
    expect(enableRes.status).toBe(200);

    // Unauthenticated CLI and MCP probes MUST now return 401 with RFC 9728 WWW-Authenticate Bearer header!
    const afterCli = await app.request(`${devOrigin}/api/cli/me`);
    expect(afterCli.status).toBe(401);
    expect(afterCli.headers.get("www-authenticate")).toContain(
      `resource_metadata="${devOrigin}/.well-known/oauth-protected-resource/api/cli"`,
    );
    const afterMcp = await app.request(`${devOrigin}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(afterMcp.status).toBe(401);
    expect(afterMcp.headers.get("www-authenticate")).toContain(
      `resource_metadata="${devOrigin}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("supports Basic-only OIDC providers, concurrent multi-tab sign-ins, oversized multi-URI OAuth return URLs, strict single-audience ID tokens, and root protected-resource discovery (Loop 24)", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "l24-k1";
    jwk.alg = "RS256";
    const jwks = createLocalJWKSet({ keys: [jwk] });

    const clientSecret = "top+secret/value=123";
    const expectedBasic = `Basic ${Buffer.from(
      `${new URLSearchParams([["x", OIDC_CLIENT_ID]]).toString().slice(2)}:${new URLSearchParams([["x", clientSecret]]).toString().slice(2)}`,
      "utf8",
    ).toString("base64")}`;

    let idTokenAud: string | string[] = OIDC_CLIENT_ID;
    const noncesByCode = new Map<string, string>();
    const challengesByCode = new Map<string, string>();
    let tokenAuthMode: "basic-only" | "post-only" = "basic-only";

    let idTokenEmail = "alice@example.test";
    let idTokenSub = "sub-l24-alice";
    let idTokenEmailVerified = true;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${OIDC_ISSUER}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify({
            issuer: OIDC_ISSUER,
            authorization_endpoint: `${OIDC_ISSUER}/authorize`,
            token_endpoint: `${OIDC_ISSUER}/token`,
            jwks_uri: `${OIDC_ISSUER}/jwks`,
            token_endpoint_auth_methods_supported:
              tokenAuthMode === "basic-only" ? ["client_secret_basic"] : ["client_secret_post"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${OIDC_ISSUER}/token`) {
        const headers = new Headers(init?.headers);
        const body = new URLSearchParams(String(init?.body ?? ""));
        if (tokenAuthMode === "basic-only") {
          if (headers.get("authorization") !== expectedBasic || body.has("client_secret")) {
            return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
          }
        } else {
          if (
            headers.has("authorization") ||
            body.get("client_id") !== OIDC_CLIENT_ID ||
            body.get("client_secret") !== clientSecret
          ) {
            return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
          }
        }
        const code = body.get("code") ?? "";
        const verifier = body.get("code_verifier") ?? "";
        const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
        if (computed !== challengesByCode.get(code)) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        }
        const idToken = await new SignJWT({
          sub: idTokenSub,
          email: idTokenEmail,
          email_verified: idTokenEmailVerified,
          name: "Alice L24",
          nonce: noncesByCode.get(code) ?? "",
        })
          .setProtectedHeader({ alg: "RS256", kid: "l24-k1" })
          .setIssuer(OIDC_ISSUER)
          .setAudience(idTokenAud)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return new Response(JSON.stringify({ id_token: idToken, token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const config = loadConfig(
      oidcEnv({
        ORG_NAME: "loop24-oidc-hardening",
        OIDC_CLIENT_SECRET: clientSecret,
      }),
    );
    const app = createApp({
      config,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeFetch,
      oidcKeys: jwks,
    });
    // Loop 54 P2 #2: Second independent fresh Hub replica sharing the same DB so simultaneous
    // empty-jar starts across replicas MUST coordinate distinct fixed slots via Postgres!
    const appReplicaB = createApp({
      config,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeFetch,
      oidcKeys: jwks,
    });

    const startLogin = async (next: string, jar?: Map<string, string>, targetApp = app) => {
      const res = await targetApp.request(`${APP_ORIGIN}/auth/login?next=${encodeURIComponent(next)}`, {
        headers: jar && jar.size > 0 ? { Cookie: jarHeader(jar) } : {},
      });
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location") as string);
      const state = loc.searchParams.get("state") as string;
      const nonce = loc.searchParams.get("nonce") as string;
      const challenge = loc.searchParams.get("code_challenge") as string;
      const code = `code-${state.slice(0, 8)}`;
      noncesByCode.set(code, nonce);
      challengesByCode.set(code, challenge);
      const setCookies =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
      const slotSetCookie = setCookies.find((sc) => /^__Host-ah_oidc_tx_(?:0|[1-9][0-9]*)=/.test(sc));
      const perStateCookie = slotSetCookie ? (slotSetCookie.split(";")[0] ?? null) : null;
      expect(perStateCookie).toBeTruthy();
      if (jar) applySetCookies(jar, res);
      return { state, code, res, cookie: perStateCookie as string };
    };

    // 1. P1 #8 + P2 #3 + Loop 25 P2 #7 + Loop 54 P2 #2:
    //    (a) Two simultaneous first-time `/auth/login` calls routed to TWO DIFFERENT fresh Hub
    //        replicas (`app` and `appReplicaB`) BOTH starting with an EMPTY cookie jar!
    //        Test BOTH response arrival orders (A then B, AND B then A) plus a 3rd login arriving
    //        before Callback A completes so clearing A's cookie never invalidates B or C!
    const [firstA, firstB] = await Promise.all([
      startLogin("/sim-a", undefined, app),
      startLogin("/sim-b", undefined, appReplicaB),
    ]);
    // Must receive distinct fixed slot cookie names even across fresh replicas!
    expect(firstA.cookie.split("=")[0]).not.toBe(firstB.cookie.split("=")[0]);
    // Order 1: A's Set-Cookie arrives first, then B's Set-Cookie arrives second.
    const jarOrder1 = new Map<string, string>();
    applySetCookies(jarOrder1, firstA.res);
    applySetCookies(jarOrder1, firstB.res);
    // Start a 3rd login C into jarOrder1 BEFORE completing A:
    const tabMidC = await startLogin("/sim-c", jarOrder1);
    // An invalid-state callback MUST NOT cancel any pending transaction!
    const badState = await app.request(`${APP_ORIGIN}/auth/callback?code=bogus&state=wrong-state`, {
      headers: { Cookie: jarHeader(jarOrder1) },
    });
    expect(badState.status).toBe(400);
    applySetCookies(jarOrder1, badState);

    // Complete A -> updates jar (clears ONLY A's per-state cookie) -> B and C MUST BOTH succeed!
    const resFirstA = await appReplicaB.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(firstA.code)}&state=${encodeURIComponent(firstA.state)}`,
      { headers: { Cookie: jarHeader(jarOrder1) } },
    );
    expect(resFirstA.status).toBe(302);
    expect(resFirstA.headers.get("location")).toBe("/sim-a");
    applySetCookies(jarOrder1, resFirstA);

    const resFirstB = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(firstB.code)}&state=${encodeURIComponent(firstB.state)}`,
      { headers: { Cookie: jarHeader(jarOrder1) } },
    );
    expect(resFirstB.status).toBe(302);
    expect(resFirstB.headers.get("location")).toBe("/sim-b");
    applySetCookies(jarOrder1, resFirstB);

    const resMidC = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(tabMidC.code)}&state=${encodeURIComponent(tabMidC.state)}`,
      { headers: { Cookie: jarHeader(jarOrder1) } },
    );
    expect(resMidC.status).toBe(302);
    expect(resMidC.headers.get("location")).toBe("/sim-c");
    applySetCookies(jarOrder1, resMidC);

    // Also test reversed response arrival order (B arrives first, A arrives second) across two replicas:
    const [revA, revB] = await Promise.all([
      startLogin("/sim-rev-a", undefined, app),
      startLogin("/sim-rev-b", undefined, appReplicaB),
    ]);
    expect(revA.cookie.split("=")[0]).not.toBe(revB.cookie.split("=")[0]);
    const jarOrder2 = new Map<string, string>();
    applySetCookies(jarOrder2, revB.res);
    applySetCookies(jarOrder2, revA.res);
    const resRevB = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(revB.code)}&state=${encodeURIComponent(revB.state)}`,
      { headers: { Cookie: jarHeader(jarOrder2) } },
    );
    expect(resRevB.status).toBe(302);
    expect(resRevB.headers.get("location")).toBe("/sim-rev-b");
    applySetCookies(jarOrder2, resRevB);
    const resRevA = await appReplicaB.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(revA.code)}&state=${encodeURIComponent(revA.state)}`,
      { headers: { Cookie: jarHeader(jarOrder2) } },
    );
    expect(resRevA.status).toBe(302);
    expect(resRevA.headers.get("location")).toBe("/sim-rev-a");
    const sessionCookie = cookiePair(resRevA, "__Host-ah_session_v2") as string;
    expect(sessionCookie).toBeTruthy();

    // 1a-sat. Loop 55 P2 #1: Saturated shared-source two-replica regression.
    //         When 15 of 16 slots are occupied on the shared source and two simultaneous empty-jar
    //         logins hit different replicas, EXACTLY ONE gets 302 (taking slot 15 and completing
    //         callback cleanly) and the other gets retryable 429 (never clobbering a live slot).
    //         When all 16 slots are occupied, BOTH empty-jar logins get 429, while a cookie-carrying
    //         browser on the same source still succeeds up to MAX_PENDING_OIDC_TX_PER_SOURCE (32)!
    await t.handle.sql`DELETE FROM oidc_transactions`;
    const seededJars: Array<Map<string, string>> = [];
    for (let i = 0; i < 15; i++) {
      const seedJar = new Map<string, string>();
      await startLogin(`/sat-seed-${i}`, seedJar, i % 2 === 0 ? app : appReplicaB);
      seededJars.push(seedJar);
    }
    const [satRaceA, satRaceB] = await Promise.all([
      app.request(`${APP_ORIGIN}/auth/login?next=/sat-race-a`),
      appReplicaB.request(`${APP_ORIGIN}/auth/login?next=/sat-race-b`),
    ]);
    const satStatuses = [satRaceA.status, satRaceB.status].sort((a, b) => a - b);
    expect(satStatuses).toEqual([302, 429]);
    const winnerRes = satRaceA.status === 302 ? satRaceA : satRaceB;
    const winnerJar = new Map<string, string>();
    applySetCookies(winnerJar, winnerRes);
    const winnerLoc = new URL(winnerRes.headers.get("location") as string);
    const winnerState = winnerLoc.searchParams.get("state") as string;
    const winnerCode = `code-${winnerState.slice(0, 8)}`;
    noncesByCode.set(winnerCode, winnerLoc.searchParams.get("nonce") as string);
    challengesByCode.set(winnerCode, winnerLoc.searchParams.get("code_challenge") as string);
    // All 16 slots are now occupied on the shared source: two more simultaneous empty-jar starts
    // across both replicas MUST both return retryable 429!
    const [satFullA, satFullB] = await Promise.all([
      app.request(`${APP_ORIGIN}/auth/login?next=/sat-full-a`),
      appReplicaB.request(`${APP_ORIGIN}/auth/login?next=/sat-full-b`),
    ]);
    expect(satFullA.status).toBe(429);
    expect(satFullB.status).toBe(429);
    expect(satFullA.headers.get("retry-after")).toBe("60");
    // Meanwhile a browser ALREADY carrying a valid cookie on that same saturated shared source
    // still gets 302 (within the 32 per-source cap) and completes callback cleanly!
    const carryJar = seededJars[0] as Map<string, string>;
    const carryTab = await startLogin("/sat-carry", carryJar, appReplicaB);
    const carryCb = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(carryTab.code)}&state=${encodeURIComponent(carryTab.state)}`,
      { headers: { Cookie: jarHeader(carryJar) } },
    );
    expect(carryCb.status).toBe(302);
    expect(carryCb.headers.get("location")).toBe("/sat-carry");
    // And the winning 16th empty-jar start STILL completes its callback cleanly on the other replica!
    const winnerCb = await (satRaceA.status === 302 ? appReplicaB : app).request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(winnerCode)}&state=${encodeURIComponent(winnerState)}`,
      { headers: { Cookie: jarHeader(winnerJar) } },
    );
    expect(winnerCb.status).toBe(302);
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // 1a-exp. Loop 56 P2 #1: Two simultaneous `/auth/login` calls carrying an EXPIRED canonical
    //         slot cookie (`__Host-ah_oidc_tx_0`) and NO valid group cookie MUST NOT erase each
    //         other's newly reserved slot cookie regardless of response arrival order!
    const expiredSlotJar = new Map<string, string>([["__Host-ah_oidc_tx_0", "expired-or-invalid-token"]]);
    const [expA, expB] = await Promise.all([
      startLogin("/exp-slot-a", new Map(expiredSlotJar), app),
      startLogin("/exp-slot-b", new Map(expiredSlotJar), appReplicaB),
    ]);
    expect(expA.cookie.split("=")[0]).not.toBe(expB.cookie.split("=")[0]);
    for (const order of [
      [expA, expB],
      [expB, expA],
    ] as const) {
      const mergedJar = new Map(expiredSlotJar);
      applySetCookies(mergedJar, order[0].res);
      applySetCookies(mergedJar, order[1].res);
      expect(mergedJar.has(expA.cookie.split("=")[0] as string)).toBe(true);
      expect(mergedJar.has(expB.cookie.split("=")[0] as string)).toBe(true);
    }
    const expMergedJar = new Map(expiredSlotJar);
    applySetCookies(expMergedJar, expA.res);
    applySetCookies(expMergedJar, expB.res);
    const expCbA = await appReplicaB.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(expA.code)}&state=${encodeURIComponent(expA.state)}`,
      { headers: { Cookie: jarHeader(expMergedJar) } },
    );
    expect(expCbA.status).toBe(302);
    expect(expCbA.headers.get("location")).toBe("/exp-slot-a");
    applySetCookies(expMergedJar, expCbA);
    const expCbB = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(expB.code)}&state=${encodeURIComponent(expB.state)}`,
      { headers: { Cookie: jarHeader(expMergedJar) } },
    );
    expect(expCbB.status).toBe(302);
    expect(expCbB.headers.get("location")).toBe("/exp-slot-b");
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // 1a-cb-xsrc. Loop 57 P2 #2 & #3:
    // (a) Callback response MUST NOT emit a deletion header (`Max-Age=0`) for canonical fixed-slot
    //     cookies (`__Host-ah_oidc_tx_0..15`), so a delayed callback cannot erase a sibling login
    //     that reused the freed slot while the token exchange was in flight.
    // (b) Two simultaneous empty-jar logins arriving through DIFFERENT proxy peers (`sourceHash` A
    //     vs B) across two replicas MUST still reserve distinct slots via global slot coordination.
    // (c) A cookie-carrying browser roaming to a new source MUST NOT reuse its own live `browserSlotSet`.
    const xsrcCfg = loadConfig(
      oidcEnv({
        ORG_NAME: "loop24-oidc-hardening",
        OIDC_CLIENT_SECRET: clientSecret,
        TRUSTED_PROXY_HEADER: "cf-connecting-ip",
      }),
    );
    const xsrcAppA = createApp({
      config: xsrcCfg,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeFetch,
      oidcKeys: jwks,
    });
    const xsrcAppB = createApp({
      config: xsrcCfg,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeFetch,
      oidcKeys: jwks,
    });
    const [crossA, crossB] = await Promise.all([
      xsrcAppA.request(`${APP_ORIGIN}/auth/login?next=/xsrc-a`, {
        headers: { "CF-Connecting-IP": "198.51.100.11" },
      }),
      xsrcAppB.request(`${APP_ORIGIN}/auth/login?next=/xsrc-b`, {
        headers: { "CF-Connecting-IP": "203.0.113.22" },
      }),
    ]);
    expect(crossA.status).toBe(302);
    expect(crossB.status).toBe(302);
    const getSlotName = (res: Response) => {
      const scs =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
      const slotSc = scs.find((s) => /^__Host-ah_oidc_tx_(?:0|[1-9][0-9]*)=/.test(s));
      return slotSc ? (slotSc.split("=")[0] as string) : null;
    };
    const crossSlotA = getSlotName(crossA);
    const crossSlotB = getSlotName(crossB);
    expect(crossSlotA).toBeTruthy();
    expect(crossSlotB).toBeTruthy();
    expect(crossSlotA).not.toBe(crossSlotB);
    const crossJar = new Map<string, string>();
    applySetCookies(crossJar, crossA);
    applySetCookies(crossJar, crossB);
    const crossLocA = new URL(crossA.headers.get("location") as string);
    const crossStateA = crossLocA.searchParams.get("state") as string;
    const crossCodeA = `code-${crossStateA.slice(0, 8)}`;
    noncesByCode.set(crossCodeA, crossLocA.searchParams.get("nonce") as string);
    challengesByCode.set(crossCodeA, crossLocA.searchParams.get("code_challenge") as string);
    const crossCbA = await xsrcAppB.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(crossCodeA)}&state=${encodeURIComponent(crossStateA)}`,
      { headers: { Cookie: jarHeader(crossJar) } },
    );
    expect(crossCbA.status).toBe(302);
    // Callback MUST NOT emit a deletion header (`Max-Age=0`) for canonical fixed-slot cookies!
    const cbSetCookies =
      typeof crossCbA.headers.getSetCookie === "function"
        ? crossCbA.headers.getSetCookie()
        : [crossCbA.headers.get("set-cookie") ?? ""].filter(Boolean);
    expect(cbSetCookies.some((sc) => sc.startsWith(`${crossSlotA}=`))).toBe(false);
    // Roaming browser: start a new login on a brand-new source IP while holding `crossJar` ->
    // MUST NOT reuse `crossSlotB` (still live for this browser)!
    const roamRes = await xsrcAppA.request(`${APP_ORIGIN}/auth/login?next=/xsrc-roam`, {
      headers: { "CF-Connecting-IP": "192.0.2.33", Cookie: jarHeader(crossJar) },
    });
    expect(roamRes.status).toBe(302);
    expect(getSlotName(roamRes)).not.toBe(crossSlotB);
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // Loop 58 P2 #4: When Peer B already occupies slots 0..14, an empty-jar start through Peer A
    // selects globally free slot 15 and reserves it through the response window; a concurrent
    // empty-jar start through Peer B MUST receive retryable 429 rather than colliding on slot 15!
    const peerBIp = "203.0.113.58";
    const peerAIp = "198.51.100.58";
    const peerBSourceHash = createHash("sha256").update(`ip:${peerBIp}`, "utf8").digest("hex");
    const busyExp = new Date(Date.now() + 600_000);
    for (let slot = 0; slot < 15; slot++) {
      await createOidcTransaction(t.db, {
        stateHash: createHash("sha256").update(`l58-peerb-seed-${slot}`, "utf8").digest("hex"),
        browserIdHash: createHash("sha256").update(`l58-peerb-browser-${slot}`, "utf8").digest("hex"),
        sourceHash: peerBSourceHash,
        hasExistingBrowserCookie: true,
        nonce: `n-l58-${slot}`,
        codeVerifier: `v-l58-${slot}`,
        nextPath: "/",
        expiresAt: busyExp,
      });
    }
    const busyPeerARes = await xsrcAppA.request(`${APP_ORIGIN}/auth/login?next=/l58-a`, {
      headers: { "CF-Connecting-IP": peerAIp },
    });
    expect(busyPeerARes.status).toBe(302);
    expect(getSlotName(busyPeerARes)).toBe("__Host-ah_oidc_tx_15");
    // Peer B's only source-free slot is 15, which Peer A JUST reserved -> MUST return 429!
    const busyPeerBRes = await xsrcAppB.request(`${APP_ORIGIN}/auth/login?next=/l58-b`, {
      headers: { "CF-Connecting-IP": peerBIp },
    });
    expect(busyPeerBRes.status).toBe(429);
    // Loop 59 P2 #3: A cookie-carrying start through busy Peer B (carrying an earlier tab's
    // browser group cookie) MUST pick an unreserved slot (NOT Peer A's reserved slot 15) so
    // applying BOTH responses to one cookie jar lets BOTH callbacks succeed!
    const earlierJar = new Map<string, string>();
    const earlierTabRes = await xsrcAppA.request(`${APP_ORIGIN}/auth/login?next=/l59-earlier`, {
      headers: { "CF-Connecting-IP": "192.0.2.59" },
    });
    expect(earlierTabRes.status).toBe(302);
    applySetCookies(earlierJar, earlierTabRes);
    const cookieCarryingPeerBRes = await xsrcAppB.request(`${APP_ORIGIN}/auth/login?next=/l59-cookie-b`, {
      headers: { "CF-Connecting-IP": peerBIp, Cookie: jarHeader(earlierJar) },
    });
    expect(cookieCarryingPeerBRes.status).toBe(302);
    expect(getSlotName(cookieCarryingPeerBRes)).not.toBe("__Host-ah_oidc_tx_15");
    // Apply Peer A's empty-jar response AND Peer B's cookie-carrying response into the SAME jar
    // (Peer B's response arrives AFTER Peer A's!) -> BOTH callbacks MUST succeed (302)!
    applySetCookies(earlierJar, busyPeerARes);
    applySetCookies(earlierJar, cookieCarryingPeerBRes);
    const busyLocA = new URL(busyPeerARes.headers.get("location") as string);
    const busyStateA = busyLocA.searchParams.get("state") as string;
    const busyCodeA = `code-${busyStateA.slice(0, 8)}`;
    noncesByCode.set(busyCodeA, busyLocA.searchParams.get("nonce") as string);
    challengesByCode.set(busyCodeA, busyLocA.searchParams.get("code_challenge") as string);
    const busyCbA = await xsrcAppB.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(busyCodeA)}&state=${encodeURIComponent(busyStateA)}`,
      { headers: { Cookie: jarHeader(earlierJar) } },
    );
    expect(busyCbA.status).toBe(302);
    const busyLocB = new URL(cookieCarryingPeerBRes.headers.get("location") as string);
    const busyStateB = busyLocB.searchParams.get("state") as string;
    const busyCodeB = `code-${busyStateB.slice(0, 8)}`;
    noncesByCode.set(busyCodeB, busyLocB.searchParams.get("nonce") as string);
    challengesByCode.set(busyCodeB, busyLocB.searchParams.get("code_challenge") as string);
    const busyCbB = await xsrcAppA.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(busyCodeB)}&state=${encodeURIComponent(busyStateB)}`,
      { headers: { Cookie: jarHeader(earlierJar) } },
    );
    expect(busyCbB.status).toBe(302);
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // Loop 60 P2 #4 (Reverse order): Peer B holds slots 0..14; cookie-carrying start through Peer A
    // allocates slot 15 FIRST; a delayed empty-jar start through Peer B arriving SECOND MUST honor
    // the recent cookie-carrying reservation and return 429 instead of colliding on slot 15!
    const revPeerBIp = "203.0.113.60";
    const revPeerAIp = "198.51.100.60";
    const revPeerBSourceHash = createHash("sha256").update(`ip:${revPeerBIp}`, "utf8").digest("hex");
    for (let slot = 0; slot < 15; slot++) {
      await createOidcTransaction(t.db, {
        stateHash: createHash("sha256").update(`l60-peerb-seed-${slot}`, "utf8").digest("hex"),
        browserIdHash: createHash("sha256").update(`l60-peerb-browser-${slot}`, "utf8").digest("hex"),
        sourceHash: revPeerBSourceHash,
        hasExistingBrowserCookie: true,
        nonce: `n-l60-${slot}`,
        codeVerifier: `v-l60-${slot}`,
        nextPath: "/",
        expiresAt: busyExp,
      });
    }
    const revEarlierJar = new Map<string, string>();
    const revSeedTab = await xsrcAppA.request(`${APP_ORIGIN}/auth/login?next=/l60-seed`, {
      headers: { "CF-Connecting-IP": "192.0.2.60" },
    });
    expect(revSeedTab.status).toBe(302);
    applySetCookies(revEarlierJar, revSeedTab);
    // Clear the seed row's slot so slot 15 is the globally free slot picked by the cookie-carrying start:
    await t.handle.sql`DELETE FROM oidc_transactions WHERE source_hash != ${revPeerBSourceHash}`;
    const cookieFirstPeerA = await xsrcAppA.request(`${APP_ORIGIN}/auth/login?next=/l60-cookie-first`, {
      headers: { "CF-Connecting-IP": revPeerAIp, Cookie: jarHeader(revEarlierJar) },
    });
    expect(cookieFirstPeerA.status).toBe(302);
    expect(getSlotName(cookieFirstPeerA)).toBe("__Host-ah_oidc_tx_15");
    // Now delayed empty-jar start through busy Peer B arrives SECOND -> MUST get 429!
    const delayedEmptyPeerB = await xsrcAppB.request(`${APP_ORIGIN}/auth/login?next=/l60-empty-second`, {
      headers: { "CF-Connecting-IP": revPeerBIp },
    });
    expect(delayedEmptyPeerB.status).toBe(429);
    // Cookie-carrying Peer A completes callback cleanly:
    applySetCookies(revEarlierJar, cookieFirstPeerA);
    const revLocA = new URL(cookieFirstPeerA.headers.get("location") as string);
    const revStateA = revLocA.searchParams.get("state") as string;
    const revCodeA = `code-${revStateA.slice(0, 8)}`;
    noncesByCode.set(revCodeA, revLocA.searchParams.get("nonce") as string);
    challengesByCode.set(revCodeA, revLocA.searchParams.get("code_challenge") as string);
    const revCbA = await xsrcAppB.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(revCodeA)}&state=${encodeURIComponent(revStateA)}`,
      { headers: { Cookie: jarHeader(revEarlierJar) } },
    );
    expect(revCbA.status).toBe(302);
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // 1b. Loop 25 P2 #8: Concurrent `createOidcTransaction` starts for the same browser MUST
    //     serialize and NEVER exceed the 16-transaction cap!
    const capBrowserHash = createHash("sha256").update("concurrent-cap-browser", "utf8").digest("hex");
    const futureExp = new Date(Date.now() + 600_000);
    for (let i = 0; i < 15; i++) {
      await createOidcTransaction(t.db, {
        stateHash: createHash("sha256").update(`cap-seed-${i}`, "utf8").digest("hex"),
        browserIdHash: capBrowserHash,
        nonce: `n-${i}`,
        codeVerifier: `v-${i}`,
        nextPath: "/",
        expiresAt: futureExp,
      });
    }
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        createOidcTransaction(t.db, {
          stateHash: createHash("sha256").update(`cap-race-${i}`, "utf8").digest("hex"),
          browserIdHash: capBrowserHash,
          nonce: `nr-${i}`,
          codeVerifier: `vr-${i}`,
          nextPath: "/",
          expiresAt: futureExp,
        }),
      ),
    );
    const [capCountRow] = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM oidc_transactions WHERE browser_id_hash = ${capBrowserHash}
    `;
    expect(Number(capCountRow?.count)).toBe(16);

    // 2. P2 #5: Single-element array aud succeeds; multi-valued aud with untrusted extra party is REJECTED (401)!
    idTokenAud = [OIDC_CLIENT_ID];
    const singleArr = await startLogin("/single-aud");
    const singleArrRes = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(singleArr.code)}&state=${encodeURIComponent(singleArr.state)}`,
      { headers: { Cookie: singleArr.cookie } },
    );
    expect(singleArrRes.status).toBe(302);

    idTokenAud = [OIDC_CLIENT_ID, "https://untrusted-other-client.example"];
    const multiAud = await startLogin("/multi-aud");
    const multiAudRes = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(multiAud.code)}&state=${encodeURIComponent(multiAud.state)}`,
      { headers: { Cookie: multiAud.cookie } },
    );
    expect(multiAudRes.status).toBe(401);
    idTokenAud = OIDC_CLIENT_ID;

    // 3. P2 #4: Valid 6 x 400-char redirect URI registration signed-out OAuth consent stays well under
    //    Chromium's 4,096-byte cookie limit and returns cleanly to `/oauth/authorize` after login!
    const longUris = Array.from(
      { length: 6 },
      (_, idx) => `https://client-${idx}.example.test/cb/${"a".repeat(360)}`,
    );
    const regLong = await app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Multi-URI Client", redirect_uris: longUris }),
    });
    expect(regLong.status).toBe(201);
    const { client_id: longClientId } = (await regLong.json()) as { client_id: string };
    const pkceVerifier = "v".repeat(64);
    const pkceChallenge = createHash("sha256").update(pkceVerifier, "ascii").digest("base64url");
    const authzPath =
      `/oauth/authorize?client_id=${encodeURIComponent(longClientId)}` +
      `&redirect_uri=${encodeURIComponent(longUris[0] as string)}` +
      `&response_type=code&code_challenge=${pkceChallenge}&code_challenge_method=S256` +
      `&scope=read&resource=${encodeURIComponent(`${APP_ORIGIN}/mcp`)}&state=st-long`;
    // Signed-out request redirects to /auth/login?next=<long authorize url>
    const signedOutAuthz = await app.request(`${APP_ORIGIN}${authzPath}`);
    expect(signedOutAuthz.status).toBe(302);
    const loginLoc = signedOutAuthz.headers.get("location") as string;
    expect(loginLoc.startsWith("/auth/login?next=")).toBe(true);
    const loginRes = await app.request(`${APP_ORIGIN}${loginLoc}`);
    expect(loginRes.status).toBe(302);
    const txCookie = cookiePair(loginRes, "__Host-ah_oidc_tx") as string;
    expect(txCookie).toBeTruthy();
    // Cookie name + value MUST remain tiny (<< 4,096 bytes)!
    expect(txCookie.length).toBeLessThan(512);
    const idpLoc = new URL(loginRes.headers.get("location") as string);
    const longState = idpLoc.searchParams.get("state") as string;
    const longCode = `code-${longState.slice(0, 8)}`;
    noncesByCode.set(longCode, idpLoc.searchParams.get("nonce") as string);
    challengesByCode.set(longCode, idpLoc.searchParams.get("code_challenge") as string);
    const cbLong = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(longCode)}&state=${encodeURIComponent(longState)}`,
      { headers: { Cookie: txCookie } },
    );
    expect(cbLong.status).toBe(302);
    expect(cbLong.headers.get("location")).toBe(authzPath);

    // 4. P2 #6: Root `/.well-known/oauth-protected-resource` advertises a resource accepted unchanged by `/oauth/authorize`!
    const rootPrm = await app.request(`${APP_ORIGIN}/.well-known/oauth-protected-resource`);
    expect(rootPrm.status).toBe(200);
    const { resource: advertisedResource } = (await rootPrm.json()) as { resource: string };
    expect(advertisedResource).toBe(`${APP_ORIGIN}/mcp`);
    const regSmall = await app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Root Discovery Client",
        redirect_uris: ["http://127.0.0.1:43210/cb"],
      }),
    });
    expect(regSmall.status).toBe(201);
    const { client_id: smallClientId } = (await regSmall.json()) as { client_id: string };
    const authzWithRootResource = await app.request(
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(smallClientId)}` +
        `&redirect_uri=${encodeURIComponent("http://127.0.0.1:43210/cb")}` +
        `&response_type=code&code_challenge=${pkceChallenge}&code_challenge_method=S256` +
        `&scope=read&resource=${encodeURIComponent(advertisedResource)}`,
      { headers: { Cookie: sessionCookie } },
    );
    expect(authzWithRootResource.status).toBe(200);

    // 5. P1 #8 control: client_secret_post-only OIDC provider also works cleanly.
    tokenAuthMode = "post-only";
    const postApp = createApp({
      config,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeFetch,
      oidcKeys: jwks,
    });
    const postLoginRes = await postApp.request(`${APP_ORIGIN}/auth/login?next=/post-ok`);
    expect(postLoginRes.status).toBe(302);
    const postIdp = new URL(postLoginRes.headers.get("location") as string);
    const postState = postIdp.searchParams.get("state") as string;
    const postCode = `code-post-${postState.slice(0, 8)}`;
    noncesByCode.set(postCode, postIdp.searchParams.get("nonce") as string);
    challengesByCode.set(postCode, postIdp.searchParams.get("code_challenge") as string);
    const postCb = await postApp.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(postCode)}&state=${encodeURIComponent(postState)}`,
      { headers: { Cookie: cookiePair(postLoginRes, "__Host-ah_oidc_tx") as string } },
    );
    expect(postCb.status).toBe(302);
    expect(postCb.headers.get("location")).toBe("/post-ok");
    tokenAuthMode = "basic-only";

    // 6. Loop 25 P2 #9: Max-size OAuth client registration (10 distinct 490-char redirect URIs)
    //    MUST complete registration -> consent -> approval -> `/oauth/token` exchange with HTTP 200!
    const tenLongUris = Array.from(
      { length: 10 },
      (_, idx) => `https://client-${idx}.example.test/callback/${"x".repeat(445)}`,
    );
    const regTen = await app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Ten Long URIs Client", redirect_uris: tenLongUris }),
    });
    expect(regTen.status).toBe(201);
    const { client_id: tenClientId } = (await regTen.json()) as { client_id: string };
    const tenAuthzGet = await app.request(
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(tenClientId)}` +
        `&redirect_uri=${encodeURIComponent(tenLongUris[0] as string)}` +
        `&response_type=code&code_challenge=${pkceChallenge}&code_challenge_method=S256` +
        `&scope=read&resource=${encodeURIComponent(`${APP_ORIGIN}/mcp`)}&state=st-ten`,
      { headers: { Cookie: sessionCookie } },
    );
    expect(tenAuthzGet.status).toBe(200);
    const tenHtml = await tenAuthzGet.text();
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(tenHtml);
    expect(csrfMatch?.[1]).toBeTruthy();
    const tenApprove = await app.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf_token: csrfMatch?.[1] as string,
        decision: "approve",
      }).toString(),
    });
    expect(tenApprove.status).toBe(302);
    const tenRedirect = new URL(tenApprove.headers.get("location") as string);
    const tenCode = tenRedirect.searchParams.get("code") as string;
    expect(tenCode.startsWith("ahcode.")).toBe(true);
    const tenTokenRes = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: tenCode,
        code_verifier: pkceVerifier,
        client_id: tenClientId,
        redirect_uri: tenLongUris[0] as string,
        resource: `${APP_ORIGIN}/mcp`,
      }).toString(),
    });
    expect(tenTokenRes.status).toBe(200);
    const tenTokenBody = (await tenTokenRes.json()) as { access_token: string };
    expect(tenTokenBody.access_token.startsWith("aht.")).toBe(true);

    // 6b. Loop 26 P2 #10: Ten 364-char internationalized redirect URIs (whose UTF-8/base64url
    //     client_id would overflow `/oauth/token`) MUST be rejected at registration with 400!
    const intlUris = Array.from(
      { length: 10 },
      (_, idx) => `https://client-${idx}.example.test/cb/${"é".repeat(330)}`,
    );
    const regIntl = await app.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Oversized Intl Client", redirect_uris: intlUris }),
    });
    expect(regIntl.status).toBe(400);

    // 7. Loop 25 P1 #3 + Loop 26 P1 #1 + Loop 26 P1 #2:
    //    When a bound OIDC subject returns with a verified disallowed email:
    //    - callback returns 403
    //    - existing browser sessions & delegated bearer tokens are immediately rejected (401)
    //    - already-approved CLI device logins AND already-issued OAuth auth codes CANNOT mint tokens!
    //    - even AFTER the user legitimately recovers and signs in again, pre-denial browser
    //      sessions stay 401 (monotonic session_generation)!
    const movingMe = await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: sessionCookie } });
    expect(movingMe.status).toBe(200);
    const { user: movingUser } = (await movingMe.json()) as { user: { id: string } };
    const movingCliTok = await createAgentToken(
      t.db,
      { kind: "user", userId: movingUser.id },
      { name: "moving-cli", kind: "delegated", scopes: ["read"], resource: "cli" },
    );
    // Approve a CLI device login AND issue an OAuth authorization code BEFORE the OIDC denial!
    const devStart = await app.request(`${APP_ORIGIN}/api/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "pre-denial-device", scopes: ["read"] }),
    });
    expect(devStart.status).toBe(200);
    const { device_code: preDenialDevCode, user_code: preDenialUserCode } = (await devStart.json()) as {
      device_code: string;
      user_code: string;
    };
    const devApprove = await app.request(`${APP_ORIGIN}/api/device/resolve`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_code: preDenialUserCode, decision: "approve" }),
    });
    expect(devApprove.status).toBe(200);

    const preDenialAuthzGet = await app.request(
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(smallClientId)}` +
        `&redirect_uri=${encodeURIComponent("http://127.0.0.1:43210/cb")}` +
        `&response_type=code&code_challenge=${pkceChallenge}&code_challenge_method=S256` +
        `&scope=read&resource=${encodeURIComponent(`${APP_ORIGIN}/mcp`)}&state=pre-deny`,
      { headers: { Cookie: sessionCookie } },
    );
    const preDenialCsrf = /name="csrf_token"\s+value="([^"]+)"/.exec(
      await preDenialAuthzGet.text(),
    )?.[1] as string;
    const preDenialApprove = await app.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: preDenialCsrf, decision: "approve" }).toString(),
    });
    expect(preDenialApprove.status).toBe(302);
    const preDenialOAuthCode = new URL(preDenialApprove.headers.get("location") as string).searchParams.get(
      "code",
    ) as string;

    expect(
      (
        await app.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${movingCliTok.rawToken}` },
        })
      ).status,
    ).toBe(200);

    // Same subject (`sub-l24-alice`) now returns with verified email outside `example.test`!
    idTokenEmail = "alice@disallowed-external.invalid";
    const movedLogin = await startLogin("/after-move");
    const movedCb = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(movedLogin.code)}&state=${encodeURIComponent(movedLogin.state)}`,
      { headers: { Cookie: movedLogin.cookie } },
    );
    expect(movedCb.status).toBe(403);
    // Existing browser session AND existing CLI bearer token MUST BOTH be rejected immediately!
    expect((await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: sessionCookie } })).status).toBe(
      401,
    );
    expect(
      (
        await app.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${movingCliTok.rawToken}` },
        })
      ).status,
    ).toBe(401);
    // Outstanding pre-denial approved device login MUST return denied (not mint a token)!
    const deniedPoll = await app.request(`${APP_ORIGIN}/api/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: preDenialDevCode }),
    });
    expect(deniedPoll.status).toBe(200);
    expect(((await deniedPoll.json()) as { status: string }).status).toBe("denied");
    // Outstanding pre-denial OAuth authorization code MUST be rejected at `/oauth/token`!
    const deniedOAuthExchange = await app.request(`${APP_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: preDenialOAuthCode,
        code_verifier: pkceVerifier,
        client_id: smallClientId,
        redirect_uri: "http://127.0.0.1:43210/cb",
        resource: `${APP_ORIGIN}/mcp`,
      }).toString(),
    });
    expect(deniedOAuthExchange.status).toBe(400);

    // Loop 26 P1 #2: User legitimately recovers and signs in again in Browser B -> Browser B works,
    // while Browser A's unexpired pre-denial `sessionCookie` MUST stay 401 on BOTH API and OAuth consent!
    idTokenEmail = "alice@example.test";
    const recoverLogin = await startLogin("/recovered");
    const recoverCb = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(recoverLogin.code)}&state=${encodeURIComponent(recoverLogin.state)}`,
      { headers: { Cookie: recoverLogin.cookie } },
    );
    expect(recoverCb.status).toBe(302);
    const recoveredSession = cookiePair(recoverCb, "__Host-ah_session_v2") as string;
    expect(
      (await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: recoveredSession } })).status,
    ).toBe(200);
    expect((await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: sessionCookie } })).status).toBe(
      401,
    );
    const staleConsent = await app.request(
      `${APP_ORIGIN}/oauth/authorize?client_id=${encodeURIComponent(smallClientId)}` +
        `&redirect_uri=${encodeURIComponent("http://127.0.0.1:43210/cb")}` +
        `&response_type=code&code_challenge=${pkceChallenge}&code_challenge_method=S256` +
        `&scope=read&resource=${encodeURIComponent(`${APP_ORIGIN}/mcp`)}`,
      { headers: { Cookie: sessionCookie } },
    );
    // Stale cookie is not authenticated -> redirected to `/auth/login`, NOT 200 consent!
    expect(staleConsent.status).toBe(302);
    expect(staleConsent.headers.get("location")?.startsWith("/auth/login")).toBe(true);

    // Loop 27 P1 #4: `createAgentToken` and `resolveDeviceCode` MUST reject a stale session generation!
    await expect(
      createAgentToken(
        t.db,
        { kind: "user", userId: movingUser.id },
        { name: "stale-gen-tok", kind: "delegated", scopes: ["read"], expectedSessionGen: 0 },
      ),
    ).rejects.toThrow(/session is no longer valid/);

    // Loop 27 P1 #6: Authoritative `email_verified: false` for a known bound subject MUST return 403
    // AND revoke both the active browser session and active delegated CLI bearer tokens!
    const activeTokBeforeUnverified = await createAgentToken(
      t.db,
      { kind: "user", userId: movingUser.id },
      { name: "before-unverified", kind: "delegated", scopes: ["read"], resource: "cli" },
    );
    expect(
      (
        await app.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${activeTokBeforeUnverified.rawToken}` },
        })
      ).status,
    ).toBe(200);
    idTokenEmailVerified = false;
    const unverifiedLogin = await startLogin("/unverified-check");
    const unverifiedCb = await app.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(unverifiedLogin.code)}&state=${encodeURIComponent(unverifiedLogin.state)}`,
      { headers: { Cookie: unverifiedLogin.cookie } },
    );
    expect(unverifiedCb.status).toBe(403);
    expect(
      (await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: recoveredSession } })).status,
    ).toBe(401);
    expect(
      (
        await app.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${activeTokBeforeUnverified.rawToken}` },
        })
      ).status,
    ).toBe(401);
    idTokenEmailVerified = true;
    idTokenSub = "sub-l24-alice";
  });

  it("revokes credentials on GitHub unverified primary email and preserves revocation on email-collision race (Loop 28 P1 #1 & #2)", async () => {
    // 1. P1 #1 + Loop 31 P2 #8: GitHub user signs in with verified primary email (including
    //    paginated `/user/emails`), malformed pages return 502 without revoking, and an
    //    authoritative unverified primary revokes BOTH browser session AND delegated bearer token!
    let ghEmailsPayload: unknown = [{ email: "gh-alice@example.test", primary: true, verified: true }];
    let ghEmailsPage2Payload: unknown = null;
    let ghEmailsLinkOverride: string | null = null;
    const ghFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gh-tok-l28", token_type: "bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 90281, name: "GitHub Alice" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user/emails") {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (ghEmailsLinkOverride !== null) {
          headers.Link = ghEmailsLinkOverride;
        } else if (ghEmailsPage2Payload !== null) {
          headers.Link = '<https://api.github.com/user/emails?page=2>; rel="next"';
        }
        return new Response(JSON.stringify(ghEmailsPayload), { status: 200, headers });
      }
      if (url === "https://api.github.com/user/emails?page=2") {
        return new Response(JSON.stringify(ghEmailsPage2Payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected GitHub fetch: ${url}`);
    };
    const ghConfig = loadConfig(
      baseEnv({
        AUTH_MODE: "oidc",
        OIDC_PROVIDER: "github",
        OIDC_CLIENT_ID: "gh-client-l28",
        OIDC_CLIENT_SECRET: "gh-secret-l28",
        SESSION_SECRET,
        ALLOWED_EMAIL_DOMAINS: "example.test",
        FEATURE_AGENT_TOKENS: "1",
      }),
    );
    const ghApp = createApp({
      config: ghConfig,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "gh-secret-l28" },
      oidcFetch: ghFetch,
    });
    const ghStart = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-ok`);
    expect(ghStart.status).toBe(302);
    const ghState = new URL(ghStart.headers.get("location") as string).searchParams.get("state") as string;
    const ghTxCookie = cookiePair(ghStart, "__Host-ah_oidc_tx") as string;
    const ghCb1 = await ghApp.request(
      `${APP_ORIGIN}/auth/callback?code=gh-code-1&state=${encodeURIComponent(ghState)}`,
      { headers: { Cookie: ghTxCookie } },
    );
    expect(ghCb1.status).toBe(302);
    const ghSession = cookiePair(ghCb1, "__Host-ah_session_v2") as string;
    const ghMe1 = await ghApp.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: ghSession } });
    expect(ghMe1.status).toBe(200);
    const { user: ghUser } = (await ghMe1.json()) as { user: { id: string; email: string } };
    const ghTok = await createAgentToken(
      t.db,
      { kind: "user", userId: ghUser.id },
      { name: "gh-cli-l28", kind: "delegated", scopes: ["read"], resource: "cli" },
    );
    expect(
      (
        await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${ghTok.rawToken}` },
        })
      ).status,
    ).toBe(200);

    // Loop 29 P2 #4: Malformed or contradictory GitHub `/user/emails` responses MUST return 502
    // without revoking the user's active browser session or delegated token!
    for (const badPayload of [
      [{ primary: true, verified: false }], // missing email
      [{ email: "not-an-email", primary: true, verified: true }], // malformed email
      [
        { email: "gh-alice@example.test", primary: true, verified: true },
        { email: "other@example.test", primary: true, verified: false },
      ], // contradictory multiple primaries
      [
        { email: "gh-alice@example.test", primary: true, verified: false },
        { email: "not-an-email", primary: false, verified: true },
      ], // Loop 30 P2 #4: malformed sibling email alongside unverified primary
      [
        { email: "gh-alice@example.test", primary: true, verified: false },
        { email: "sibling@example.test", verified: true },
      ], // Loop 30 P2 #4: sibling missing boolean `primary`
      [
        { email: "gh-alice@example.test", primary: true, verified: false },
        { email: "sibling@example.test", primary: false },
      ], // Loop 30 P2 #4: sibling missing boolean `verified`
    ]) {
      ghEmailsPayload = badPayload;
      const badStart = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-bad`);
      const badState = new URL(badStart.headers.get("location") as string).searchParams.get(
        "state",
      ) as string;
      const badTx = cookiePair(badStart, "__Host-ah_oidc_tx") as string;
      const badCb = await ghApp.request(
        `${APP_ORIGIN}/auth/callback?code=gh-code-bad&state=${encodeURIComponent(badState)}`,
        { headers: { Cookie: `${badTx}; ${ghSession}` } },
      );
      expect(badCb.status).toBe(502);
      expect((await ghApp.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: ghSession } })).status).toBe(
        200,
      );
      expect(
        (
          await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
            headers: { Authorization: `Bearer ${ghTok.rawToken}` },
          })
        ).status,
      ).toBe(200);
    }

    // Well-formed list with NO primary returns 403 without revoking!
    ghEmailsPayload = [{ email: "secondary@example.test", primary: false, verified: true }];
    const noPrimStart = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-noprim`);
    const noPrimState = new URL(noPrimStart.headers.get("location") as string).searchParams.get(
      "state",
    ) as string;
    const noPrimTx = cookiePair(noPrimStart, "__Host-ah_oidc_tx") as string;
    const noPrimCb = await ghApp.request(
      `${APP_ORIGIN}/auth/callback?code=gh-code-noprim&state=${encodeURIComponent(noPrimState)}`,
      { headers: { Cookie: `${noPrimTx}; ${ghSession}` } },
    );
    expect(noPrimCb.status).toBe(403);
    expect((await ghApp.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: ghSession } })).status).toBe(
      200,
    );

    // Loop 31 P2 #8: Paginated GitHub `/user/emails` — primary on page 2 succeeds, malformed
    // page 2 returns 502 without revoking, and unverified primary on page 2 revokes!
    ghEmailsPayload = [{ email: "secondary-p1@example.test", primary: false, verified: true }];
    ghEmailsPage2Payload = [{ email: "gh-alice@example.test", primary: true, verified: true }];
    const p2OkStart = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-p2-ok`);
    const p2OkState = new URL(p2OkStart.headers.get("location") as string).searchParams.get(
      "state",
    ) as string;
    const p2OkTx = cookiePair(p2OkStart, "__Host-ah_oidc_tx") as string;
    const p2OkCb = await ghApp.request(
      `${APP_ORIGIN}/auth/callback?code=gh-code-p2-ok&state=${encodeURIComponent(p2OkState)}`,
      { headers: { Cookie: p2OkTx } },
    );
    expect(p2OkCb.status).toBe(302);
    // Malformed page 2 MUST return 502 and preserve BOTH session cookie and agent token!
    ghEmailsPage2Payload = [
      { email: "gh-alice@example.test", primary: true, verified: false },
      { email: "bad-p2-entry", primary: false },
    ];
    const p2BadStart = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-p2-bad`);
    const p2BadState = new URL(p2BadStart.headers.get("location") as string).searchParams.get(
      "state",
    ) as string;
    const p2BadTx = cookiePair(p2BadStart, "__Host-ah_oidc_tx") as string;
    const p2BadCb = await ghApp.request(
      `${APP_ORIGIN}/auth/callback?code=gh-code-p2-bad&state=${encodeURIComponent(p2BadState)}`,
      { headers: { Cookie: `${p2BadTx}; ${ghSession}` } },
    );
    expect(p2BadCb.status).toBe(502);
    expect((await ghApp.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: ghSession } })).status).toBe(
      200,
    );
    expect(
      (
        await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${ghTok.rawToken}` },
        })
      ).status,
    ).toBe(200);

    // Loop 32 P2 #6 + Loop 33 P2 #6: Malformed (including unterminated quote or trailing garbage)
    // OR ambiguous duplicate `rel="next"` Link header alongside an unverified primary on page 1
    // MUST return 502 and preserve BOTH session cookie and agent token!
    ghEmailsPayload = [{ email: "gh-alice@example.test", primary: true, verified: false }];
    ghEmailsPage2Payload = null;
    for (const badLink of [
      '<https://api.github.com/user/emails?page=2; rel="next"',
      '<https://api.github.com/user/emails?page=2>; rel="next',
      '<https://api.github.com/user/emails?page=2>; rel="next" trailing',
      "<https://api.github.com/user/emails?page=2>",
      '<https://api.github.com/user/emails?page=2>; rel=""',
      '<https://api.github.com/user/emails?page=2>; rel="   "',
      '<https://api.github.com/user/emails?page=2>; rel="next", <https://api.github.com/user/emails?page=3>; rel="next"',
    ]) {
      ghEmailsLinkOverride = badLink;
      const badLinkStart = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-bad-link`);
      const badLinkState = new URL(badLinkStart.headers.get("location") as string).searchParams.get(
        "state",
      ) as string;
      const badLinkTx = cookiePair(badLinkStart, "__Host-ah_oidc_tx") as string;
      const badLinkCb = await ghApp.request(
        `${APP_ORIGIN}/auth/callback?code=gh-code-bad-link&state=${encodeURIComponent(badLinkState)}`,
        { headers: { Cookie: `${badLinkTx}; ${ghSession}` } },
      );
      expect(badLinkCb.status).toBe(502);
      expect((await ghApp.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: ghSession } })).status).toBe(
        200,
      );
      expect(
        (
          await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
            headers: { Authorization: `Bearer ${ghTok.rawToken}` },
          })
        ).status,
      ).toBe(200);
    }
    ghEmailsLinkOverride = null;

    // GitHub now authoritatively marks the valid primary email unverified on page 2!
    ghEmailsPayload = [{ email: "secondary-p1@example.test", primary: false, verified: true }];
    ghEmailsPage2Payload = [{ email: "gh-alice@example.test", primary: true, verified: false }];
    const ghStart2 = await ghApp.request(`${APP_ORIGIN}/auth/login?next=/gh-fail`);
    const ghState2 = new URL(ghStart2.headers.get("location") as string).searchParams.get("state") as string;
    const ghTxCookie2 = cookiePair(ghStart2, "__Host-ah_oidc_tx") as string;
    const ghCb2 = await ghApp.request(
      `${APP_ORIGIN}/auth/callback?code=gh-code-2&state=${encodeURIComponent(ghState2)}`,
      { headers: { Cookie: `${ghTxCookie2}; ${ghSession}` } },
    );
    ghEmailsPage2Payload = null;
    expect(ghCb2.status).toBe(403);
    // Callback denial revokes credentials server-side (`session_generation` bump + `signed_in_at = null`)
    // WITHOUT emitting `Max-Age=0` on the shared session cookie so a delayed denial response cannot
    // erase a newer recovery cookie in another tab; the old `ghSession` cookie STILL fails with 401!
    expect(ghCb2.headers.get("set-cookie") ?? "").not.toContain("__Host-ah_session_v2=;");
    expect((await ghApp.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: ghSession } })).status).toBe(
      401,
    );
    expect(
      (
        await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${ghTok.rawToken}` },
        })
      ).status,
    ).toBe(401);
    const [ghUserAfter] = await t.handle.sql<Array<{ email: string; signed_in_at: string | null }>>`
      SELECT email, signed_in_at FROM users WHERE id = ${ghUser.id}
    `;
    expect(ghUserAfter?.email).toBe("gh-alice@example.test");
    expect(ghUserAfter?.signed_in_at).toBeNull();

    // 2. Loop 28 P1 #2 + Loop 29 P2 #5: Real two-connection race hitting `users_org_email_unique`
    //    (23505) INSIDE the savepoint of `recordOidcSubjectDisallowed` AFTER its pre-check!
    const org = await ensureOrg(t.db, { name: ghConfig.orgName });
    const { user: hdUser } = await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: "https://accounts.google.com",
      subject: "sub-l28-hd-race",
      email: "hd-user@example.test",
      displayName: "HD User",
    });
    const hdTok = await createAgentToken(
      t.db,
      { kind: "user", userId: hdUser.id },
      { name: "hd-tok", kind: "delegated", scopes: ["read"], resource: "cli" },
    );
    let releaseShareLock!: () => void;
    let shareLockHeld!: (pid: number) => void;
    const lockReady = new Promise<number>((r) => {
      shareLockHeld = r;
    });
    const allowRaceCommit = new Promise<void>((r) => {
      releaseShareLock = r;
    });
    // Hold FOR SHARE on `hdUser` so `recordOidcSubjectDisallowed` passes its SELECT pre-check
    // (no collision yet!) and blocks on UPDATE inside its savepoint, while this second connection
    // inserts the colliding invitation and commits right before releasing FOR SHARE!
    const raceInsertTx = t.handle.sql.begin(async (sqlTx) => {
      const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      await sqlTx`SELECT 1 FROM users WHERE id = ${hdUser.id} FOR SHARE`;
      shareLockHeld(pidRow?.pid ?? -1);
      await allowRaceCommit;
      await sqlTx`
        INSERT INTO users (id, org_id, email, display_name)
        VALUES (gen_random_uuid(), ${org.id}, 'colliding-invite@example.test', 'Racing Invite')
      `;
    });
    const holderPid = await lockReady;
    expect(holderPid).toBeGreaterThan(0);
    const revokePromise = recordOidcSubjectDisallowed(t.db, {
      orgId: org.id,
      issuer: "https://accounts.google.com",
      subject: "sub-l28-hd-race",
      email: "colliding-invite@example.test",
      reason: "oidc_google_hd_disallowed",
    });
    // Loop 30 P2 #11: Release the competing transaction ONLY after PostgreSQL confirms the
    // revoker is actively blocked on the savepoint's `UPDATE users` behind `holderPid`.
    let blockedOnUpdate = false;
    for (let i = 0; i < 200; i++) {
      const blocked = await t.handle.sql<Array<{ pid: number; query: string }>>`
        SELECT pid::int AS pid, query
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND ${holderPid} = ANY(pg_blocking_pids(pid))
          AND query ILIKE '%update%users%'
      `;
      if (blocked.length > 0) {
        blockedOnUpdate = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    releaseShareLock();
    await raceInsertTx;
    expect(blockedOnUpdate).toBe(true);
    const revoked = await revokePromise;
    expect(revoked).toBe(true);
    const [hdAfter] = await t.handle.sql<
      Array<{ email: string; signed_in_at: string | null; session_generation: number }>
    >`SELECT email, signed_in_at, session_generation FROM users WHERE id = ${hdUser.id}`;
    expect(hdAfter?.email).toBe("hd-user@example.test");
    expect(hdAfter?.signed_in_at).toBeNull();
    expect((hdAfter?.session_generation ?? 0) >= 1).toBe(true);
    const [tokAfter] = await t.handle.sql<Array<{ revoked_at: string | null }>>`
      SELECT revoked_at FROM agent_tokens WHERE id = ${hdTok.tokenId}
    `;
    expect(tokAfter?.revoked_at).not.toBeNull();
    const [denyAudit] = await t.handle.sql<
      Array<{ outcome: string; reason: string; detail: { emailUpdated: boolean } }>
    >`
      SELECT outcome, reason, detail FROM audit_events
      WHERE actor_user_id = ${hdUser.id} AND action = 'user.sign_in'
      ORDER BY id DESC LIMIT 1
    `;
    expect(denyAudit?.outcome).toBe("denied");
    expect(denyAudit?.reason).toBe("oidc_google_hd_disallowed");
    expect(denyAudit?.detail?.emailUpdated).toBe(false);

    // 3. Loop 29 P1 #1: Dev-issued delegated tokens and device approvals MUST NOT survive a cutover
    //    to `AUTH_MODE=oidc` — neither before nor after the user enrolls via OIDC!
    const devConfig = loadConfig(
      baseEnv({
        AUTH_MODE: "dev",
        ORG_NAME: ghConfig.orgName,
        ALLOWED_EMAIL_DOMAINS: "example.test",
        FEATURE_AGENT_TOKENS: "1",
      }),
    );
    const devApp = createApp({ config: devConfig, db: t.db, blobs: new MemoryBlobStore() });
    const cutoverEmail = "cutover-alice@example.test";
    // Mint a direct delegated token in dev mode:
    const devTokRes = await devApp.request(`${APP_ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        "X-Dev-User": cutoverEmail,
        "Content-Type": "application/json",
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
      },
      body: JSON.stringify({ name: "dev-cutover-tok", scopes: ["read"], kind: "delegated" }),
    });
    expect(devTokRes.status).toBe(201);
    const { token: devRawToken } = (await devTokRes.json()) as { token: string };
    // Start and approve a CLI device code in dev mode (without polling yet):
    const devStartRes = await devApp.request(`${APP_ORIGIN}/api/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "dev-device", scopes: ["read"] }),
    });
    expect(devStartRes.status).toBe(200);
    const devDevice = (await devStartRes.json()) as { device_code: string; user_code: string };
    const devApproveRes = await devApp.request(`${APP_ORIGIN}/api/device/resolve`, {
      method: "POST",
      headers: {
        "X-Dev-User": cutoverEmail,
        "Content-Type": "application/json",
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
      },
      body: JSON.stringify({ user_code: devDevice.user_code, decision: "approve" }),
    });
    expect(devApproveRes.status).toBe(200);

    // Now switch the SAME database & org to AUTH_MODE=oidc (GitHub provider = https://github.com):
    // (a) Before OIDC enrollment: dev token MUST be 401!
    expect(
      (
        await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${devRawToken}` },
        })
      ).status,
    ).toBe(401);
    // (b) Even AFTER an operator links `cutover-alice` to `https://github.com` and the user signs in
    //     via OIDC, the old dev-issued token MUST stay 401 and polling the dev-approved device code
    //     MUST be denied!
    await t.handle.sql`
      UPDATE users
      SET oidc_issuer = 'https://github.com', oidc_sub = '90299', signed_in_at = now()
      WHERE org_id = ${org.id} AND email = ${cutoverEmail}
    `;
    await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: "https://github.com",
      subject: "90299",
      email: cutoverEmail,
      displayName: "Cutover Alice",
    });
    expect(
      (
        await ghApp.request(`${APP_ORIGIN}/api/cli/me`, {
          headers: { Authorization: `Bearer ${devRawToken}` },
        })
      ).status,
    ).toBe(401);
    const cutoverPollRes = await ghApp.request(`${APP_ORIGIN}/api/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: devDevice.device_code }),
    });
    expect(cutoverPollRes.status).toBe(200);
    expect((await cutoverPollRes.json()) as { status: string }).toEqual({ status: "denied" });

    // 4. Loop 30 P1 #1: A browser session cookie signed under retired IdP A MUST remain invalid
    //    on BOTH browser API routes and `/oauth/authorize` after the account is relinked to IdP B
    //    with the SAME `users.id`, `SESSION_SECRET`, and `session_generation`!
    const issuerA = "https://idp-a.example.test";
    const issuerB = "https://idp-b.example.test";
    const { publicKey: relinkPub, privateKey: relinkPriv } = await generateKeyPair("RS256");
    const relinkJwk = { ...(await exportJWK(relinkPub)), kid: "relink-k1", alg: "RS256", use: "sig" };
    const idpKeys = { jwks: createLocalJWKSet({ keys: [relinkJwk] }) };
    const signIdToken = async (
      _keys: typeof idpKeys,
      claims: Record<string, unknown> & { iss: string; sub: string; aud: string },
    ) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "relink-k1" })
        .setIssuer(claims.iss)
        .setSubject(claims.sub)
        .setAudience(claims.aud)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(relinkPriv);
    let activeRelinkIssuer = issuerA;
    let activeRelinkSub = "sub-relink-a";
    let lastRelinkNonce = "";
    const makeRelinkFetch = (): typeof fetch => async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${activeRelinkIssuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: activeRelinkIssuer,
          authorization_endpoint: `${activeRelinkIssuer}/authorize`,
          token_endpoint: `${activeRelinkIssuer}/token`,
          jwks_uri: `${activeRelinkIssuer}/jwks`,
        });
      }
      if (url === `${activeRelinkIssuer}/token`) {
        const idToken = await signIdToken(idpKeys, {
          iss: activeRelinkIssuer,
          sub: activeRelinkSub,
          aud: "relink-client",
          nonce: lastRelinkNonce,
          email: "relink-user@example.test",
          email_verified: true,
          name: "Relink User",
        });
        return Response.json({ access_token: "at-relink", id_token: idToken, token_type: "Bearer" });
      }
      throw new Error(`unexpected relink fetch: ${url}`);
    };
    const appA = createApp({
      config: loadConfig(
        baseEnv({
          AUTH_MODE: "oidc",
          ORG_NAME: ghConfig.orgName,
          ALLOWED_EMAIL_DOMAINS: "example.test",
          FEATURE_AGENT_TOKENS: "1",
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: issuerA,
          OIDC_CLIENT_ID: "relink-client",
          OIDC_CLIENT_SECRET: "relink-secret",
          SESSION_SECRET,
        }),
      ),
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "relink-secret" },
      oidcFetch: makeRelinkFetch(),
      oidcKeys: idpKeys.jwks,
    });
    const startA = await appA.request(`${APP_ORIGIN}/auth/login?next=/`);
    const urlA = new URL(startA.headers.get("location") as string);
    lastRelinkNonce = urlA.searchParams.get("nonce") as string;
    const cbA = await appA.request(
      `${APP_ORIGIN}/auth/callback?code=code-a&state=${encodeURIComponent(urlA.searchParams.get("state") as string)}`,
      { headers: { Cookie: cookiePair(startA, "__Host-ah_oidc_tx") as string } },
    );
    expect(cbA.status).toBe(302);
    const cookieA = cookiePair(cbA, "__Host-ah_session_v2") as string;
    expect(cookieA).toBeTruthy();
    const meA = await appA.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: cookieA } });
    expect(meA.status).toBe(200);
    const relinkUserId = ((await meA.json()) as { user: { id: string } }).user.id;
    const [genBefore] = await t.handle.sql<Array<{ session_generation: number }>>`
      SELECT session_generation FROM users WHERE id = ${relinkUserId}
    `;
    // Loop 31 P2 #6 & #7: While STILL under IdP A, (a) mint an IdP-A publish token and prepare a
    // 5-minute upload ticket, AND (b) render an OAuth consent form under IdP A (`csrfFromA`)!
    const tokARes = await appA.request(`${APP_ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: cookieA,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "idp-a-upload-tok", scopes: ["publish"], kind: "delegated" }),
    });
    expect(tokARes.status).toBe(201);
    const { token: rawTokA } = (await tokARes.json()) as { token: string };
    const uploadBytes = new TextEncoder().encode("<html><body>cutover-upload</body></html>");
    const uploadSha256 = createHash("sha256").update(uploadBytes).digest("hex");
    const callPrepareFilePublish = async (
      targetApp: ReturnType<typeof createApp>,
      bearer: string,
      title: string,
    ): Promise<string> => {
      const res = await targetApp.request(`${APP_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "prepare_file_publish",
            arguments: {
              kind: "html",
              title,
              size: uploadBytes.byteLength,
              sha256: uploadSha256,
            },
          },
        }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      const jsonLine = raw.startsWith("event:")
        ? (raw
            .split("\n")
            .find((l) => l.startsWith("data:"))
            ?.slice(5)
            .trim() ?? "{}")
        : raw;
      const rpc = JSON.parse(jsonLine) as {
        result?: { content?: Array<{ text?: string }>; structuredContent?: { upload_token?: string } };
      };
      const tok =
        rpc.result?.structuredContent?.upload_token ??
        (JSON.parse(rpc.result?.content?.[0]?.text ?? "{}") as { upload_token?: string }).upload_token;
      expect(tok).toBeTruthy();
      return tok as string;
    };
    const uploadTokenFromA = await callPrepareFilePublish(appA, rawTokA, "Pre-cutover upload");

    const regRelink = await appA.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Relink Test Client",
        redirect_uris: ["http://127.0.0.1:49999/cb"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(regRelink.status).toBe(201);
    const regRelinkJson = (await regRelink.json()) as { client_id: string };
    const authzQuery = new URLSearchParams({
      response_type: "code",
      client_id: regRelinkJson.client_id,
      redirect_uri: "http://127.0.0.1:49999/cb",
      scope: "read",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: `${APP_ORIGIN}/mcp`,
      state: "relink-st",
    }).toString();
    const consentARes = await appA.request(`${APP_ORIGIN}/oauth/authorize?${authzQuery}`, {
      headers: { Cookie: cookieA },
    });
    expect(consentARes.status).toBe(200);
    const csrfFromA = /name="csrf_token"\s+value="([^"]+)"/.exec(await consentARes.text())?.[1] ?? "";
    expect(csrfFromA).toBeTruthy();

    // Simulate operator cutover relinking the same user row to IdP B without bumping session_generation:
    await t.handle.sql`
      UPDATE users
      SET oidc_issuer = ${issuerB}, oidc_sub = 'sub-relink-b'
      WHERE id = ${relinkUserId}
    `;
    activeRelinkIssuer = issuerB;
    activeRelinkSub = "sub-relink-b";
    const appB = createApp({
      config: loadConfig(
        baseEnv({
          AUTH_MODE: "oidc",
          ORG_NAME: ghConfig.orgName,
          ALLOWED_EMAIL_DOMAINS: "example.test",
          FEATURE_AGENT_TOKENS: "1",
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: issuerB,
          OIDC_CLIENT_ID: "relink-client",
          OIDC_CLIENT_SECRET: "relink-secret",
          SESSION_SECRET,
        }),
      ),
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "relink-secret" },
      oidcFetch: makeRelinkFetch(),
      oidcKeys: idpKeys.jwks,
    });
    // User signs in under IdP B (same users.id, same session_generation!):
    const startB = await appB.request(`${APP_ORIGIN}/auth/login?next=/`);
    const urlB = new URL(startB.headers.get("location") as string);
    lastRelinkNonce = urlB.searchParams.get("nonce") as string;
    const cbB = await appB.request(
      `${APP_ORIGIN}/auth/callback?code=code-b&state=${encodeURIComponent(urlB.searchParams.get("state") as string)}`,
      { headers: { Cookie: cookiePair(startB, "__Host-ah_oidc_tx") as string } },
    );
    expect(cbB.status).toBe(302);
    const cookieB = cookiePair(cbB, "__Host-ah_session_v2") as string;
    const [genAfter] = await t.handle.sql<Array<{ session_generation: number }>>`
      SELECT session_generation FROM users WHERE id = ${relinkUserId}
    `;
    expect(genAfter?.session_generation).toBe(genBefore?.session_generation);
    // Retired IdP A cookie MUST be rejected by BOTH `/api/me` and `/oauth/authorize` on IdP B!
    expect((await appB.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: cookieA } })).status).toBe(401);
    const authzWithOldCookie = await appB.request(`${APP_ORIGIN}/oauth/authorize?${authzQuery}`, {
      headers: { Cookie: cookieA },
    });
    expect(authzWithOldCookie.status).toBe(302);
    expect(authzWithOldCookie.headers.get("location")).toContain("/auth/login");

    // Loop 31 P2 #7: Submitting the pending consent form rendered under IdP A (`csrfFromA`) OR a
    // pre-change consent form missing `oidcIssuer` with the fresh IdP B cookie MUST return 400!
    const submitOldConsent = await appB.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: cookieB,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: csrfFromA, decision: "approve" }).toString(),
    });
    expect(submitOldConsent.status).toBe(400);
    const legacyConsentNoIss = signHmacPayload(SESSION_SECRET, "ah:oauth_consent", {
      userId: relinkUserId,
      orgId: org.id,
      clientIdHash: createHash("sha256").update(regRelinkJson.client_id).digest("hex"),
      clientName: "Relink Test Client",
      redirectUri: "http://127.0.0.1:49999/cb",
      codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      state: "relink-st",
      scopes: ["read"],
      resource: "mcp",
      sessionGen: genAfter?.session_generation ?? 0,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const submitNoIssConsent = await appB.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: cookieB,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: legacyConsentNoIss, decision: "approve" }).toString(),
    });
    expect(submitNoIssConsent.status).toBe(400);

    // Fresh IdP B cookie succeeds on `/api/me`, `/oauth/authorize` GET, AND POST consent approval!
    expect((await appB.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: cookieB } })).status).toBe(200);
    const authzWithNewCookie = await appB.request(`${APP_ORIGIN}/oauth/authorize?${authzQuery}`, {
      headers: { Cookie: cookieB },
    });
    expect(authzWithNewCookie.status).toBe(200);
    const consentBHtml = await authzWithNewCookie.text();
    expect(consentBHtml).toContain("Relink Test Client");
    const csrfFromB = /name="csrf_token"\s+value="([^"]+)"/.exec(consentBHtml)?.[1] ?? "";
    expect(csrfFromB).toBeTruthy();
    const submitNewConsent = await appB.request(`${APP_ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: {
        Cookie: cookieB,
        Origin: APP_ORIGIN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: csrfFromB, decision: "approve" }).toString(),
    });
    expect(submitNewConsent.status).toBe(302);
    expect(submitNewConsent.headers.get("location")).toContain("code=ahcode.");

    // Loop 31 P2 #6: Pre-cutover prepared upload ticket MUST fail with 401 on IdP B, while a
    // fresh upload ticket prepared with an IdP B token succeeds with 201!
    const makeUploadForm = () => {
      const form = new FormData();
      form.append("file", new Blob([uploadBytes], { type: "text/html" }), "page.html");
      return form;
    };
    const oldUploadRes = await appB.request(`${APP_ORIGIN}/api/public/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${uploadTokenFromA}` },
      body: makeUploadForm(),
    });
    expect(oldUploadRes.status).toBe(401);
    const tokBRes = await appB.request(`${APP_ORIGIN}/api/tokens`, {
      method: "POST",
      headers: {
        Cookie: cookieB,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "idp-b-upload-tok", scopes: ["publish"], kind: "delegated" }),
    });
    expect(tokBRes.status).toBe(201);
    const { token: rawTokB } = (await tokBRes.json()) as { token: string };
    const uploadTokenFromB = await callPrepareFilePublish(appB, rawTokB, "Post-cutover upload");
    const newUploadRes = await appB.request(`${APP_ORIGIN}/api/public/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${uploadTokenFromB}` },
      body: makeUploadForm(),
    });
    expect(newUploadRes.status).toBe(201);

    // 5. Loop 30 P2 #5: OIDC UserInfo `email_verified: false` revocation MUST NOT be swallowed by
    //    the UserInfo fetch/decode `catch` block; a DB failure during revocation returns 500!
    const uiIssuer = "https://idp-userinfo-fail.example.test";
    let uiNonce = "";
    let failRevokeTx = false;
    const flakyDb = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (...args: unknown[]) => {
            if (failRevokeTx) {
              failRevokeTx = false;
              return Promise.reject(new Error("simulated db revocation failure"));
            }
            return (target.transaction as (...a: unknown[]) => unknown)(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const uiApp = createApp({
      config: loadConfig(
        baseEnv({
          AUTH_MODE: "oidc",
          ORG_NAME: ghConfig.orgName,
          ALLOWED_EMAIL_DOMAINS: "example.test",
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: uiIssuer,
          OIDC_CLIENT_ID: "ui-fail-client",
          OIDC_CLIENT_SECRET: "ui-fail-secret",
          SESSION_SECRET,
        }),
      ),
      db: flakyDb,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "ui-fail-secret" },
      oidcKeys: idpKeys.jwks,
      oidcFetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === `${uiIssuer}/.well-known/openid-configuration`) {
          return Response.json({
            issuer: uiIssuer,
            authorization_endpoint: `${uiIssuer}/authorize`,
            token_endpoint: `${uiIssuer}/token`,
            jwks_uri: `${uiIssuer}/jwks`,
            userinfo_endpoint: `${uiIssuer}/userinfo`,
          });
        }
        if (url === `${uiIssuer}/token`) {
          // Omit email & email_verified from ID token so the callback must consult UserInfo:
          const idToken = await signIdToken(idpKeys, {
            iss: uiIssuer,
            sub: "sub-ui-fail",
            aud: "ui-fail-client",
            nonce: uiNonce,
          });
          return Response.json({ access_token: "at-ui-fail", id_token: idToken, token_type: "Bearer" });
        }
        if (url === `${uiIssuer}/userinfo`) {
          failRevokeTx = true;
          return Response.json({ sub: "sub-ui-fail", email_verified: false });
        }
        throw new Error(`unexpected ui fetch: ${url}`);
      },
    });
    const uiStart = await uiApp.request(`${APP_ORIGIN}/auth/login?next=/`);
    const uiUrl = new URL(uiStart.headers.get("location") as string);
    uiNonce = uiUrl.searchParams.get("nonce") as string;
    const uiCb = await uiApp.request(
      `${APP_ORIGIN}/auth/callback?code=code-ui&state=${encodeURIComponent(uiUrl.searchParams.get("state") as string)}`,
      { headers: { Cookie: cookiePair(uiStart, "__Host-ah_oidc_tx") as string } },
    );
    expect(uiCb.status).toBe(500);

    // 6. Loop 32 P2 #4: A pending OIDC sign-in callback crossing to a replica configured with a
    //    different OIDC issuer or client ID MUST be rejected (400) with ZERO token-endpoint calls!
    let replacementFetchCalls = 0;
    const replacementApp = createApp({
      config: loadConfig(
        baseEnv({
          AUTH_MODE: "oidc",
          ORG_NAME: ghConfig.orgName,
          ALLOWED_EMAIL_DOMAINS: "example.test",
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: issuerB,
          OIDC_CLIENT_ID: "replacement-client",
          OIDC_CLIENT_SECRET: "replacement-secret",
          SESSION_SECRET,
        }),
      ),
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "replacement-secret" },
      oidcKeys: idpKeys.jwks,
      oidcFetch: async () => {
        replacementFetchCalls++;
        throw new Error("replacement provider MUST NOT be called for a cross-config callback");
      },
    });
    activeRelinkIssuer = issuerA;
    const crossStart = await appA.request(`${APP_ORIGIN}/auth/login?next=/cross`);
    expect(crossStart.status).toBe(302);
    const crossState = new URL(crossStart.headers.get("location") as string).searchParams.get(
      "state",
    ) as string;
    const crossTx = cookiePair(crossStart, "__Host-ah_oidc_tx") as string;
    const crossCb = await replacementApp.request(
      `${APP_ORIGIN}/auth/callback?code=code-from-a&state=${encodeURIComponent(crossState)}`,
      { headers: { Cookie: crossTx } },
    );
    expect(crossCb.status).toBe(400);
    expect(replacementFetchCalls).toBe(0);
  });

  it("Loop 33: revoked admin lock-wait races (features/retention/audit), agent_tokens upload serialization in both orders, and bounded OIDC session cookie size", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "kid-l33";
    jwk.alg = "RS256";
    const idpJwks = createLocalJWKSet({ keys: [jwk] });
    const issuer = "https://idp-l33.example.test";
    const orgName = "Loop 33 Org";
    const adminEmail = "admin-l33@example.test";
    const longDisplayName = "🚀管理者".repeat(1200); // >4,800 UTF-8 bytes
    let expectedNonce = "";

    const config = loadConfig(
      baseEnv({
        AUTH_MODE: "oidc",
        ORG_NAME: orgName,
        ADMIN_EMAILS: adminEmail,
        ALLOWED_EMAIL_DOMAINS: "example.test",
        OIDC_PROVIDER: "oidc",
        OIDC_ISSUER: issuer,
        OIDC_CLIENT_ID: "l33-client",
        OIDC_CLIENT_SECRET: "l33-secret",
        SESSION_SECRET,
        FEATURE_AGENT_TOKENS: "1",
      }),
    );

    const oidcFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (url === `${issuer}/token`) {
        const idToken = await new SignJWT({
          email: adminEmail,
          email_verified: true,
          name: longDisplayName,
          nonce: expectedNonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "kid-l33" })
          .setIssuer(issuer)
          .setSubject("sub-l33-admin")
          .setAudience("l33-client")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return Response.json({ access_token: "at-l33", id_token: idToken, token_type: "Bearer" });
      }
      throw new Error(`unexpected l33 fetch: ${url}`);
    };

    const baseBlobs = new MemoryBlobStore();
    let onNextBlobPut: (() => Promise<void>) | null = null;
    const hookedBlobs: typeof baseBlobs = new Proxy(baseBlobs, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (...args: Parameters<MemoryBlobStore["put"]>) => {
            const res = await target.put(...args);
            const hook = onNextBlobPut;
            onNextBlobPut = null;
            if (hook) await hook();
            return res;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const app = createApp({
      config,
      db: t.db,
      blobs: hookedBlobs,
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "l33-secret" },
      oidcKeys: idpJwks,
      oidcFetch,
    });

    // 1. Loop 33 P2 #13: Signing in with a 5,000+ byte multibyte IdP display name MUST keep the
    //    serialized `__Host-ah_session` cookie well under Chromium's 4,096-byte limit while
    //    `GET /api/me` returns the full stored display name from PostgreSQL.
    const startRes = await app.request(`${APP_ORIGIN}/auth/login?next=/`);
    expect(startRes.status).toBe(302);
    const startUrl = new URL(startRes.headers.get("location") as string);
    expectedNonce = startUrl.searchParams.get("nonce") as string;
    const txCookie = cookiePair(startRes, "__Host-ah_oidc_tx") as string;
    const cbRes = await app.request(
      `${APP_ORIGIN}/auth/callback?code=code-l33&state=${encodeURIComponent(startUrl.searchParams.get("state") as string)}`,
      { headers: { Cookie: txCookie } },
    );
    expect(cbRes.status).toBe(302);
    const sessionPair = cookiePair(cbRes, "__Host-ah_session_v2") as string;
    expect(sessionPair).toBeTruthy();
    expect(Buffer.byteLength(sessionPair, "utf8")).toBeLessThan(512);
    const meRes = await app.request(`${APP_ORIGIN}/api/me`, { headers: { Cookie: sessionPair } });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { user: { id: string; email: string; name: string } };
    expect(meJson.user.name).toBe(longDisplayName);
    const org = await ensureOrg(t.db, { name: orgName });

    // Helper: deterministically block a request on `oidc-signin:<org>` while OIDC revocation
    // commits (`signed_in_at = NULL`, `session_generation++`, active `agent_tokens` revoked).
    const runRevokedAdminRace = async (
      adminUserId: string,
      sendRequest: () => Promise<Response> | Response,
    ): Promise<Response> => {
      let holderPidReady!: (pid: number) => void;
      const holderPidPromise = new Promise<number>((r) => {
        holderPidReady = r;
      });
      let releaseRevoke!: () => void;
      const allowRevoke = new Promise<void>((r) => {
        releaseRevoke = r;
      });
      const revokeTx = t.handle.sql.begin(async (sqlTx) => {
        const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${org.id}`}::text, 0))`;
        holderPidReady(pidRow?.pid ?? -1);
        await allowRevoke;
        await sqlTx`
          UPDATE users
          SET signed_in_at = NULL, session_generation = session_generation + 1
          WHERE org_id = ${org.id} AND id = ${adminUserId}
        `;
        await sqlTx`
          UPDATE agent_tokens
          SET revoked_at = now()
          WHERE org_id = ${org.id}
            AND agent_id IN (SELECT id FROM agents WHERE org_id = ${org.id} AND user_id = ${adminUserId})
            AND revoked_at IS NULL
        `;
      });
      const holderPid = await holderPidPromise;
      const pendingReq = Promise.resolve(sendRequest());
      let blocked = false;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'
        `;
        if (waiters.length > 0) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      releaseRevoke();
      await revokeTx;
      expect(blocked).toBe(true);
      return pendingReq;
    };

    const reSignInAdmin = async () => {
      const { user } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "sub-l33-admin",
        email: adminEmail,
        displayName: "Admin L33",
      });
      const cookie = `${sessionCookieName(config)}=${signSessionCookie(SESSION_SECRET, {
        userId: user.id,
        orgId: org.id,
        email: user.email,
        iss: issuer,
        gen: user.sessionGeneration,
      })}`;
      return { user, cookie };
    };

    // 2a. Loop 33 P1 #1: Revoked admin MUST NOT commit `PUT /api/org/features`:
    {
      const { user, cookie } = await reSignInAdmin();
      const res = await runRevokedAdminRace(user.id, () =>
        app.request(`${APP_ORIGIN}/api/org/features`, {
          method: "PUT",
          headers: {
            Cookie: cookie,
            Origin: APP_ORIGIN,
            "X-Hub-Request": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ flag: "guest_links", enabled: true }),
        }),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("session is no longer valid");
      const [row] = await t.handle.sql<Array<{ enabled: boolean }>>`
        SELECT enabled FROM org_feature_flags WHERE org_id = ${org.id} AND flag_key = 'guest_links'
      `;
      expect(row).toBeUndefined();
    }

    // 3. Loop 33 P2 #5: Serialize `agent_tokens` disable and prepared upload ticket phase-3 commit
    //    in BOTH commit orders even when no `org_feature_flags` override row exists yet!
    const { user: uploadAdmin, cookie: uploadAdminCookie } = await reSignInAdmin();
    const pubTok = await createAgentToken(
      t.db,
      { kind: "user", userId: uploadAdmin.id },
      { name: "l33-pub-agent", kind: "delegated", scopes: ["publish"], issuedOidcIssuer: issuer },
    );
    const bytesA = new TextEncoder().encode("<p>Order A upload</p>");
    const shaA = createHash("sha256").update(bytesA).digest("hex");
    const bytesB = new TextEncoder().encode("<p>Order B upload</p>");
    const shaB = createHash("sha256").update(bytesB).digest("hex");
    const prepareTicket = async (title: string, bytes: Uint8Array, sha256: string) => {
      const prep = await app.request(`${APP_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${pubTok.rawToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "prepare_file_publish",
            arguments: { kind: "html", title, size: bytes.byteLength, sha256 },
          },
        }),
      });
      expect(prep.status).toBe(200);
      const rawText = await prep.text();
      const m = /(ahu\.[A-Za-z0-9_-]+)/.exec(rawText);
      expect(m?.[1]).toBeTruthy();
      return m?.[1] as string;
    };
    const makeHtmlForm = (bytes: Uint8Array, filename: string) => {
      const form = new FormData();
      form.append("file", new File([bytes], filename, { type: "text/html" }));
      return form;
    };

    // Order A: Upload phase-3 wins `org-feature-flag:<org>:agent_tokens` FIRST, then waits on the
    // storage-key lock while admin tries to disable `agent_tokens`. Acquire `storageKeyA` inside
    // Phase 2 (`blobs.put`) so Phase 1 completes and Phase 3 holds the flag lock while blocked on
    // `lockStorageKey`. The flag setter MUST wait until the upload commits!
    const ticketA = await prepareTicket("Order A item", bytesA, shaA);
    const storageKeyA = blobKey({ namespace: org.id, sha256: shaA });
    let storageHolderPidReady!: (pid: number) => void;
    const storageHolderPidPromise = new Promise<number>((r) => {
      storageHolderPidReady = r;
    });
    let releaseStorageLock!: () => void;
    const allowStorageRelease = new Promise<void>((r) => {
      releaseStorageLock = r;
    });
    let storageBlockerTx: Promise<unknown> | null = null;
    onNextBlobPut = async () => {
      storageBlockerTx = t.handle.sql.begin(async (sqlTx) => {
        const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${storageKeyA}::text, 0))`;
        storageHolderPidReady(pidRow?.pid ?? -1);
        await allowStorageRelease;
      });
      await storageHolderPidPromise;
    };
    let uploadCompletedAt = 0;
    let disableCompletedAt = 0;
    let uploadReqA!: Promise<Response>;
    let disableReqA!: Promise<Response>;
    try {
      uploadReqA = Promise.resolve(
        app.request(`${APP_ORIGIN}/api/public/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ticketA}` },
          body: makeHtmlForm(bytesA, "order-a.html"),
        }),
      ).then((r: Response) => {
        uploadCompletedAt = Date.now();
        return r;
      });
      const storageHolderPid = await storageHolderPidPromise;
      // Wait until upload phase-3 is holding `org-feature-flag:<org>:agent_tokens` and blocked on `storageKeyA`:
      let uploadBlockedOnStorage = false;
      let uploadPid = -1;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${storageHolderPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'
        `;
        if (waiters.length > 0) {
          uploadBlockedOnStorage = true;
          uploadPid = waiters[0]?.pid ?? -1;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(uploadBlockedOnStorage).toBe(true);
      // Start disabling `agent_tokens` while upload is waiting on storage lock; confirm disable blocks on uploadPid!
      disableReqA = Promise.resolve(
        app.request(`${APP_ORIGIN}/api/org/features`, {
          method: "PUT",
          headers: {
            Cookie: uploadAdminCookie,
            Origin: APP_ORIGIN,
            "X-Hub-Request": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ flag: "agent_tokens", enabled: false }),
        }),
      ).then((r: Response) => {
        disableCompletedAt = Date.now();
        return r;
      });
      let disableBlockedOnUpload = false;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${uploadPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'
        `;
        if (waiters.length > 0) {
          disableBlockedOnUpload = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(disableBlockedOnUpload).toBe(true);
    } finally {
      releaseStorageLock();
      if (storageBlockerTx) await storageBlockerTx;
    }
    const [uploadResA, disableResA] = await Promise.all([uploadReqA, disableReqA]);
    expect(uploadResA.status).toBe(201);
    expect(disableResA.status).toBe(200);
    expect(uploadCompletedAt).toBeLessThanOrEqual(disableCompletedAt);

    // Re-enable `agent_tokens` by deleting the override row (so NO row exists again), then test
    // Order B: flag setter wins `org-feature-flag:<org>:agent_tokens` FIRST -> in-flight upload returns 401!
    const clearFlagRes = await app.request(`${APP_ORIGIN}/api/org/features`, {
      method: "PUT",
      headers: {
        Cookie: uploadAdminCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ flag: "agent_tokens", enabled: null }),
    });
    expect(clearFlagRes.status).toBe(200);
    const ticketB = await prepareTicket("Order B item", bytesB, shaB);
    let flagHolderPidReady!: (pid: number) => void;
    const flagHolderPidPromise = new Promise<number>((r) => {
      flagHolderPidReady = r;
    });
    let releaseFlagDisable!: () => void;
    const allowFlagDisable = new Promise<void>((r) => {
      releaseFlagDisable = r;
    });
    const flagDisableTx = t.handle.sql.begin(async (sqlTx) => {
      const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${`org-feature-flag:${org.id}:agent_tokens`}::text, 0))`;
      flagHolderPidReady(pidRow?.pid ?? -1);
      await allowFlagDisable;
      await sqlTx`
        INSERT INTO org_feature_flags (org_id, flag_key, enabled, updated_by_user_id)
        VALUES (${org.id}, 'agent_tokens', false, ${uploadAdmin.id})
        ON CONFLICT (org_id, flag_key) DO UPDATE SET enabled = false, updated_at = now()
      `;
    });
    const flagHolderPid = await flagHolderPidPromise;
    const uploadReqB = app.request(`${APP_ORIGIN}/api/public/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ticketB}` },
      body: makeHtmlForm(bytesB, "order-b.html"),
    });
    let uploadBlockedOnFlag = false;
    for (let i = 0; i < 200; i++) {
      const waiters = await t.handle.sql<Array<{ pid: number }>>`
        SELECT pid::int AS pid
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND ${flagHolderPid} = ANY(pg_blocking_pids(pid))
          AND query ILIKE '%pg_advisory_xact_lock%'
      `;
      if (waiters.length > 0) {
        uploadBlockedOnFlag = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    releaseFlagDisable();
    await flagDisableTx;
    expect(uploadBlockedOnFlag).toBe(true);
    const uploadResB = await uploadReqB;
    expect(uploadResB.status).toBe(401);
    const [itemB] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM items WHERE org_id = ${org.id} AND title = 'Order B item'
    `;
    expect(itemB).toBeUndefined();

    // 4. Loop 34 P1 #1 + P2 #5 + P2 #6:
    //    (a) Disabling `agent_tokens` while a delegated `exportOrgAuditLog` is waiting on the org
    //        lock MUST reject with ForbiddenError and return NO audit records!
    //    (b) Disabling `agent_tokens` while direct token issuance (`POST /api/tokens`), device poll
    //        (`POST /api/device/poll`), or OAuth token exchange (`POST /oauth/token`) waits on the
    //        feature lock MUST reject with 403 and mint ZERO tokens!
    //    (c) An OAuth authorization code minted under `ORG_NAME` A MUST be rejected (400) after
    //        cutover to `ORG_NAME` B sharing the same origin, signing secret, IdP, and database!
    const reEnableRes = await app.request(`${APP_ORIGIN}/api/org/features`, {
      method: "PUT",
      headers: {
        Cookie: uploadAdminCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ flag: "agent_tokens", enabled: true }),
    });
    expect(reEnableRes.status).toBe(200);

    const runDisableAgentTokensRace = async (
      lockName: string,
      sendRequest: () => Promise<Response> | Response,
    ): Promise<Response> => {
      let holderPidReady!: (pid: number) => void;
      const holderPidPromise = new Promise<number>((r) => {
        holderPidReady = r;
      });
      let releaseDisable!: () => void;
      const allowDisable = new Promise<void>((r) => {
        releaseDisable = r;
      });
      const disableTx = t.handle.sql.begin(async (sqlTx) => {
        const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${lockName}::text, 0))`;
        holderPidReady(pidRow?.pid ?? -1);
        await allowDisable;
        await sqlTx`
          INSERT INTO org_feature_flags (org_id, flag_key, enabled, updated_by_user_id)
          VALUES (${org.id}, 'agent_tokens', false, ${uploadAdmin.id})
          ON CONFLICT (org_id, flag_key) DO UPDATE SET enabled = false, updated_at = now()
        `;
      });
      const holderPid = await holderPidPromise;
      const pendingReq = Promise.resolve(sendRequest());
      let blocked = false;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'
        `;
        if (waiters.length > 0) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      releaseDisable();
      await disableTx;
      expect(blocked).toBe(true);
      return pendingReq;
    };

    const enableFlagAgain = async () => {
      const r = await app.request(`${APP_ORIGIN}/api/org/features`, {
        method: "PUT",
        headers: {
          Cookie: uploadAdminCookie,
          Origin: APP_ORIGIN,
          "X-Hub-Request": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ flag: "agent_tokens", enabled: true }),
      });
      expect(r.status).toBe(200);
    };

    // (4b-i) Direct token issuance (`POST /api/tokens`) loses race to disable:
    await enableFlagAgain();
    {
      const res = await runDisableAgentTokensRace(`org-feature-flag:${org.id}:agent_tokens`, () =>
        app.request(`${APP_ORIGIN}/api/tokens`, {
          method: "POST",
          headers: {
            Cookie: uploadAdminCookie,
            Origin: APP_ORIGIN,
            "X-Hub-Request": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "l34-raced-direct", kind: "delegated", scopes: ["read"] }),
        }),
      );
      expect(res.status).toBe(403);
      const [minted] = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM agent_tokens WHERE org_id = ${org.id} AND name = 'l34-raced-direct'
      `;
      expect(minted).toBeUndefined();
    }

    // (4b-ii) Device poll (`POST /api/device/poll`) loses race to disable:
    await enableFlagAgain();
    {
      const devStart = await app.request(`${APP_ORIGIN}/api/device/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "l34-raced-device", scopes: ["read"] }),
      });
      expect(devStart.status).toBe(200);
      const { device_code: devCode, user_code: userCode } = (await devStart.json()) as {
        device_code: string;
        user_code: string;
      };
      const devApprove = await app.request(`${APP_ORIGIN}/api/device/resolve`, {
        method: "POST",
        headers: {
          Cookie: uploadAdminCookie,
          Origin: APP_ORIGIN,
          "X-Hub-Request": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_code: userCode, decision: "approve" }),
      });
      expect(devApprove.status).toBe(200);
      const pollRes = await runDisableAgentTokensRace(`org-feature-flag:${org.id}:agent_tokens`, () =>
        app.request(`${APP_ORIGIN}/api/device/poll`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ device_code: devCode }),
        }),
      );
      expect(pollRes.status).toBe(403);
      const [minted] = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM agent_tokens WHERE org_id = ${org.id} AND name = 'l34-raced-device'
      `;
      expect(minted).toBeUndefined();
    }

    // (4b-iii) OAuth token exchange (`POST /oauth/token`) loses race to disable, AND (4c) ORG_NAME cutover:
    await enableFlagAgain();
    {
      const regRes = await app.request(`${APP_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "l34-raced-oauth",
          redirect_uris: ["http://127.0.0.1:49888/cb"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      expect(regRes.status).toBe(201);
      const { client_id: clientId } = (await regRes.json()) as { client_id: string };
      const verifier = "l34-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
      const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
      const issueCode = async () => {
        const q = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:49888/cb",
          scope: "read",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: `${APP_ORIGIN}/mcp`,
          state: "l34-st",
        }).toString();
        const consent = await app.request(`${APP_ORIGIN}/oauth/authorize?${q}`, {
          headers: { Cookie: uploadAdminCookie },
        });
        expect(consent.status).toBe(200);
        const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await consent.text())?.[1] ?? "";
        const approve = await app.request(`${APP_ORIGIN}/oauth/authorize`, {
          method: "POST",
          headers: {
            Cookie: uploadAdminCookie,
            Origin: APP_ORIGIN,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ csrf_token: csrf, decision: "approve" }).toString(),
        });
        expect(approve.status).toBe(302);
        return new URL(approve.headers.get("location") as string).searchParams.get("code") as string;
      };

      // (4b-iii) Race `/oauth/token` against disabling `agent_tokens`:
      const code1 = await issueCode();
      const tokenRaceRes = await runDisableAgentTokensRace(`org-feature-flag:${org.id}:agent_tokens`, () =>
        app.request(`${APP_ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: code1,
            client_id: clientId,
            redirect_uri: "http://127.0.0.1:49888/cb",
            code_verifier: verifier,
          }).toString(),
        }),
      );
      expect(tokenRaceRes.status).toBe(403);
      const [mintedOAuth] = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM agent_tokens WHERE org_id = ${org.id} AND name = 'l34-raced-oauth'
      `;
      expect(mintedOAuth).toBeUndefined();

      // (4c) ORG_NAME cutover: code issued for `Loop 33 Org` MUST be rejected (400) on a Hub
      //      configured for `Loop 34 Cutover Org` sharing origin, secret, IdP, and DB!
      await enableFlagAgain();
      const code2 = await issueCode();
      const appCutoverOrg = createApp({
        config: loadConfig(
          baseEnv({
            AUTH_MODE: "oidc",
            ORG_NAME: "Loop 34 Cutover Org",
            ADMIN_EMAILS: adminEmail,
            ALLOWED_EMAIL_DOMAINS: "example.test",
            OIDC_PROVIDER: "oidc",
            OIDC_ISSUER: issuer,
            OIDC_CLIENT_ID: "l33-client",
            OIDC_CLIENT_SECRET: "l33-secret",
            SESSION_SECRET,
            FEATURE_AGENT_TOKENS: "1",
          }),
        ),
        db: t.db,
        blobs: new MemoryBlobStore(),
        oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "l33-secret" },
        oidcKeys: idpJwks,
        oidcFetch,
      });
      const cutoverExchange = await appCutoverOrg.request(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:49888/cb",
          code_verifier: verifier,
        }).toString(),
      });
      expect(cutoverExchange.status).toBe(400);
      const [mintedCutover] = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM agent_tokens WHERE org_id = ${org.id} AND name = 'l34-raced-oauth'
      `;
      expect(mintedCutover).toBeUndefined();
    }

    // 5. Loop 35 regressions:
    //    (5a) P1 #1: Delegated owner `updateSharing` waiting behind OIDC revocation on
    //         `oidc-signin:<org>` MUST be denied after revocation commits and leave `grants` unchanged!
    await enableFlagAgain();
    {
      const ownerSub = "l35-share-owner-sub";
      const ownerEmail = "l35-share-owner@example.test";
      const targetEmail = "l35-share-target@example.test";
      const { user: shareOwner } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: ownerSub,
        email: ownerEmail,
        displayName: "Share Owner",
      });
      await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l35-share-target-sub",
        email: targetEmail,
        displayName: "Share Target",
      });
      const coreDeps = { db: t.db, blobs: new MemoryBlobStore() };
      const pubShare = await publishItem(
        coreDeps,
        { kind: "user", userId: shareOwner.id },
        {
          kind: "html",
          title: "Loop 35 Sharing Race Doc",
          bytes: new TextEncoder().encode("<p>secret</p>"),
          mediaType: "text/html",
        },
      );
      const shareTok = await createAgentToken(
        t.db,
        { kind: "user", userId: shareOwner.id },
        {
          name: "l35-share-tok",
          kind: "delegated",
          scopes: ["read", "share"],
          issuedOidcIssuer: issuer,
        },
      );
      const resolvedSharePrincipal = await resolveAgentToken(t.db, shareTok.rawToken, {
        expectedOrgId: org.id,
        expectedOidcIssuer: issuer,
      });
      expect(resolvedSharePrincipal).not.toBeNull();

      let holderPidReady!: (pid: number) => void;
      const holderPidPromise = new Promise<number>((r) => {
        holderPidReady = r;
      });
      let releaseRevoke!: () => void;
      const allowRevoke = new Promise<void>((r) => {
        releaseRevoke = r;
      });
      const revokeTx = t.handle.sql.begin(async (sqlTx) => {
        const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${org.id}`}::text, 0))`;
        holderPidReady(pidRow?.pid ?? -1);
        await allowRevoke;
        await sqlTx`
          UPDATE users SET signed_in_at = NULL, session_generation = session_generation + 1
          WHERE org_id = ${org.id} AND id = ${shareOwner.id}
        `;
        await sqlTx`
          UPDATE agent_tokens SET revoked_at = now()
          WHERE org_id = ${org.id} AND id = ${shareTok.tokenId}
        `;
      });
      const holderPid = await holderPidPromise;
      const pendingShare = updateSharing(
        coreDeps,
        resolvedSharePrincipal as NonNullable<typeof resolvedSharePrincipal>,
        pubShare.item.id,
        {
          people: [{ email: targetEmail, role: "viewer" }],
          actorVerification: {
            expectedOidcIssuer: issuer,
            isActorAllowed: (e) => e.endsWith("@example.test"),
            requireAgentTokensEnabled: { defaults: config.features },
          },
        },
      );
      let shareBlocked = false;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock_shared%'
        `;
        if (waiters.length > 0) {
          shareBlocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      releaseRevoke();
      await revokeTx;
      expect(shareBlocked).toBe(true);
      await expect(pendingShare).rejects.toThrow(ForbiddenError);
      const grantRows = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM grants WHERE item_id = ${pubShare.item.id}
      `;
      expect(grantRows).toHaveLength(0);
    }

    //    (5b) P2 #1: An older OIDC callback initiated BEFORE a newer denial MUST NOT reactivate
    //         `signed_in_at` or mint a cookie; only a genuinely fresh login started AFTER denial may recover!
    {
      const raceSub = "l35-oidc-stale-sub";
      const raceEmail = "l35-oidc-stale@example.test";
      const { user: raceUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: raceSub,
        email: raceEmail,
      });
      const browserHash = createHash("sha256").update("l35-browser-1").digest("hex");
      const staleStateHash = createHash("sha256").update("l35-state-stale").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: staleStateHash,
        browserIdHash: browserHash,
        nonce: "n-stale",
        codeVerifier: "v-stale",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedStale = await consumeOidcTransaction(t.db, {
        stateHash: staleStateHash,
        browserIdHash: browserHash,
      });
      expect(consumedStale.tx).not.toBeNull();

      // Newer denial commits after the older transaction was created:
      const denied = await recordOidcSubjectDisallowed(t.db, {
        orgId: org.id,
        issuer,
        subject: raceSub,
        email: "l35-oidc-stale@blocked.test",
        reason: "oidc_email_domain_disallowed",
      });
      expect(denied).toBe(true);

      // Older successful callback completing after the denial MUST be rejected:
      await expect(
        signInOidcUser(t.db, {
          orgId: org.id,
          issuer,
          subject: raceSub,
          email: raceEmail,
          authInitiatedAtPg: consumedStale.tx?.createdAtPg,
        }),
      ).rejects.toThrow(ForbiddenError);
      const [stillRevoked] = await t.handle.sql<Array<{ signed_in_at: Date | null }>>`
        SELECT signed_in_at FROM users WHERE id = ${raceUser.id}
      `;
      expect(stillRevoked?.signed_in_at).toBeNull();

      // A genuinely fresh OIDC transaction started AFTER the denial succeeds:
      const freshStateHash = createHash("sha256").update("l35-state-fresh").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: freshStateHash,
        browserIdHash: browserHash,
        nonce: "n-fresh",
        codeVerifier: "v-fresh",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedFresh = await consumeOidcTransaction(t.db, {
        stateHash: freshStateHash,
        browserIdHash: browserHash,
      });
      expect(consumedFresh.tx).not.toBeNull();
      const recovered = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: raceSub,
        email: raceEmail,
        authInitiatedAtPg: consumedFresh.tx?.createdAtPg,
      });
      expect(recovered.user.signedInAt).not.toBeNull();
    }

    //    (5c) P2 #2: A dev-header upload ticket (`sourceTokenId = null`) MUST be rejected after
    //         switching the Hub to `AUTH_MODE=cloudflare-access`, while a freshly issued Access
    //         ticket on the same DB + org succeeds!
    {
      const devBlobs = new MemoryBlobStore();
      const devEmail = "l35-cutover@example.test";
      const devApp = createApp({
        config: loadConfig(
          baseEnv({
            AUTH_MODE: "dev",
            ORG_NAME: "Loop 33 Org",
            ALLOWED_EMAIL_DOMAINS: "example.test",
            FEATURE_AGENT_TOKENS: "0",
          }),
        ),
        db: t.db,
        blobs: devBlobs,
      });
      const fileBytes = new TextEncoder().encode("<html><body>cutover</body></html>");
      const fileSha = createHash("sha256").update(fileBytes).digest("hex");
      const prepDev = await devApp.request(`${APP_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "x-dev-agent": devEmail,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "prepare_file_publish",
            arguments: {
              kind: "html",
              title: "Dev Ticket Before Access Cutover",
              size: fileBytes.byteLength,
              sha256: fileSha,
            },
          },
        }),
      });
      expect(prepDev.status).toBe(200);
      const devMatch = /(ahu\.[A-Za-z0-9_-]+)/.exec(await prepDev.text());
      expect(devMatch?.[1]).toBeTruthy();
      const devTicket = devMatch?.[1] as string;

      // Switch to Cloudflare Access on the same DB + org:
      const { privateKey: cfPriv, publicKey: cfPub } = await generateKeyPair("RS256");
      const cfJwk = await exportJWK(cfPub);
      cfJwk.kid = "cf-l35-key";
      const cfJwks = createLocalJWKSet({ keys: [cfJwk] });
      const cfTeamDomain = "l35-team.cloudflareaccess.com";
      const cfAud = "cf-l35-aud";
      const cfMcpAud = "cf-l35-mcp-aud";
      const cfJwt = await new SignJWT({ email: devEmail })
        .setProtectedHeader({ alg: "RS256", kid: "cf-l35-key" })
        .setIssuer(`https://${cfTeamDomain}`)
        .setAudience(cfMcpAud)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(cfPriv);

      const accessApp = createApp({
        config: loadConfig(
          baseEnv({
            AUTH_MODE: "cloudflare-access",
            ORG_NAME: "Loop 33 Org",
            ALLOWED_EMAIL_DOMAINS: "example.test",
            CF_ACCESS_ISSUER: `https://${cfTeamDomain}`,
            CF_ACCESS_AUD: cfAud,
            MCP_CF_ACCESS_AUD: cfMcpAud,
          }),
        ),
        db: t.db,
        blobs: devBlobs,
        accessKeys: cfJwks,
      });

      const makeUploadReq = (token: string) => {
        const fd = new FormData();
        fd.append("file", new File([fileBytes], "doc.html", { type: "text/html" }));
        return accessApp.request(`${APP_ORIGIN}/api/public/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: fd,
        });
      };
      // Old dev-header ticket MUST be rejected (401) in Access mode:
      expect((await makeUploadReq(devTicket)).status).toBe(401);

      // Positive control: a ticket issued under Cloudflare Access succeeds (201):
      const prepAccess = await accessApp.request(`${APP_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": cfJwt,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "prepare_file_publish",
            arguments: {
              kind: "html",
              title: "Fresh Access Ticket",
              size: fileBytes.byteLength,
              sha256: fileSha,
            },
          },
        }),
      });
      expect(prepAccess.status).toBe(200);
      const accessMatch = /(ahu\.[A-Za-z0-9_-]+)/.exec(await prepAccess.text());
      expect(accessMatch?.[1]).toBeTruthy();
      expect((await makeUploadReq(accessMatch?.[1] as string)).status).toBe(201);
    }

    //    (5d) P2 #3: Removing an admin from `ADMIN_EMAILS` between approval and collection MUST
    //         prevent minting an `audit`-scoped token in BOTH `POST /api/device/poll` AND `POST /oauth/token`!
    await enableFlagAgain();
    {
      // 1) Approve `audit` device code while `adminEmail` is an admin:
      const devStartAudit = await app.request(`${APP_ORIGIN}/api/device/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "l35-demoted-device-audit", scopes: ["read", "audit"] }),
      });
      expect(devStartAudit.status).toBe(200);
      const { device_code: auditDevCode, user_code: auditUserCode } = (await devStartAudit.json()) as {
        device_code: string;
        user_code: string;
      };
      const devApproveAudit = await app.request(`${APP_ORIGIN}/api/device/resolve`, {
        method: "POST",
        headers: {
          Cookie: uploadAdminCookie,
          Origin: APP_ORIGIN,
          "X-Hub-Request": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_code: auditUserCode, decision: "approve" }),
      });
      expect(devApproveAudit.status).toBe(200);

      // 2) Approve `audit` OAuth code while `adminEmail` is an admin:
      const regAudit = await app.request(`${APP_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "l35-demoted-oauth-audit",
          redirect_uris: ["http://127.0.0.1:49889/cb"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      expect(regAudit.status).toBe(201);
      const { client_id: auditClientId } = (await regAudit.json()) as { client_id: string };
      const auditVerifier = "l35-audit-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
      const auditChallenge = createHash("sha256").update(auditVerifier, "ascii").digest("base64url");
      const auditConsent = await app.request(
        `${APP_ORIGIN}/oauth/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: auditClientId,
          redirect_uri: "http://127.0.0.1:49889/cb",
          scope: "read audit",
          code_challenge: auditChallenge,
          code_challenge_method: "S256",
          resource: `${APP_ORIGIN}/api/cli`,
          state: "l35-st",
        }).toString()}`,
        { headers: { Cookie: uploadAdminCookie } },
      );
      expect(auditConsent.status).toBe(200);
      const auditCsrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await auditConsent.text())?.[1] ?? "";
      const auditApprove = await app.request(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: uploadAdminCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf_token: auditCsrf, decision: "approve" }).toString(),
      });
      expect(auditApprove.status).toBe(302);
      const auditOAuthCode = new URL(auditApprove.headers.get("location") as string).searchParams.get(
        "code",
      ) as string;

      // Remove `adminEmail` from `ADMIN_EMAILS` before collection:
      const appDemoted = createApp({
        config: loadConfig(
          baseEnv({
            AUTH_MODE: "oidc",
            ORG_NAME: "Loop 33 Org",
            ADMIN_EMAILS: "other-admin@example.test",
            ALLOWED_EMAIL_DOMAINS: "example.test",
            OIDC_PROVIDER: "oidc",
            OIDC_ISSUER: issuer,
            OIDC_CLIENT_ID: "l33-client",
            OIDC_CLIENT_SECRET: "l33-secret",
            SESSION_SECRET,
            FEATURE_AGENT_TOKENS: "1",
          }),
        ),
        db: t.db,
        blobs: new MemoryBlobStore(),
        oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "l33-secret" },
        oidcKeys: idpJwks,
        oidcFetch,
      });

      const demotedPoll = await appDemoted.request(`${APP_ORIGIN}/api/device/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: auditDevCode }),
      });
      expect(demotedPoll.status).toBe(200);
      expect(await demotedPoll.json()).toEqual({ status: "denied" });

      const demotedOAuth = await appDemoted.request(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: auditOAuthCode,
          client_id: auditClientId,
          redirect_uri: "http://127.0.0.1:49889/cb",
          code_verifier: auditVerifier,
        }).toString(),
      });
      expect(demotedOAuth.status).toBe(400);
      const mintedDemoted = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM agent_tokens
        WHERE org_id = ${org.id} AND name IN ('l35-demoted-device-audit', 'l35-demoted-oauth-audit')
      `;
      expect(mintedDemoted).toHaveLength(0);
    }

    //    (5e) P2 #4: A pending device poll MUST NOT block while an unrelated operation holds the
    //         exclusive `org-feature-flag:<org>:agent_tokens` lock!
    {
      const pendingDev = await startDeviceLogin(t.db, {
        orgId: org.id,
        name: "l35-pending-nonblocking",
        scopes: ["read"],
      });
      let lockHeld!: () => void;
      const lockHeldPromise = new Promise<void>((r) => {
        lockHeld = r;
      });
      let releaseLock!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseLock = r;
      });
      const blockerTx = t.handle.sql.begin(async (sqlTx) => {
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${`org-feature-flag:${org.id}:agent_tokens`}::text, 0))`;
        lockHeld();
        await holdGate;
      });
      await lockHeldPromise;
      try {
        const pollResult = await Promise.race([
          pollDeviceCode(t.db, {
            orgId: org.id,
            deviceCode: pendingDev.deviceCode,
            expectedOidcIssuer: issuer,
            requireAgentTokensEnabled: { defaults: config.features },
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("pending device poll blocked on feature flag lock")), 2000),
          ),
        ]);
        expect(pollResult.status).toBe("pending");
      } finally {
        releaseLock();
        await blockerTx;
      }
    }

    // 6. Loop 36 regressions (P1 #1, P2 #1, P2 #2, P2 #3):
    //    (6a) P1 #1: Inline publish (`publishItem` without upload ticket, used by REST & MCP
    //         `publish_inline`) MUST reject in phase 3 after bearer revocation OR disabling
    //         `agent_tokens` during blob upload, leaving ZERO items and ZERO grants written!
    await enableFlagAgain();
    {
      const { user: inlineAuthor } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l36-inline-author-sub",
        email: "l36-inline-author@example.test",
        displayName: "Inline Author",
      });
      const tokRevoke = await createAgentToken(
        t.db,
        { kind: "user", userId: inlineAuthor.id },
        {
          name: "l36-inline-revoke-tok",
          kind: "delegated",
          scopes: ["read", "publish", "share"],
          issuedOidcIssuer: issuer,
        },
      );
      const principalRevoke = await resolveAgentToken(t.db, tokRevoke.rawToken, {
        expectedOrgId: org.id,
        expectedOidcIssuer: issuer,
      });
      expect(principalRevoke).not.toBeNull();

      const itemsBeforeRevoke = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM items WHERE org_id = ${org.id} AND title = 'L36 Revoked Inline Publish'
      `;
      expect(itemsBeforeRevoke).toHaveLength(0);

      // 1) Bearer revoked during blob upload (with initial share requested):
      await expect(
        publishItem(
          {
            db: t.db,
            blobs: new MemoryBlobStore(),
            hooks: {
              afterUpload: async () => {
                await t.handle.sql`
                  UPDATE agent_tokens SET revoked_at = now()
                  WHERE org_id = ${org.id} AND id = ${tokRevoke.tokenId}
                `;
              },
            },
          },
          principalRevoke as NonNullable<typeof principalRevoke>,
          {
            kind: "html",
            title: "L36 Revoked Inline Publish",
            bytes: new TextEncoder().encode("<p>revoked mid-upload</p>"),
            mediaType: "text/html",
            share: { people: [{ email: "l36-inline-share-recipient@example.test", role: "viewer" }] },
            actorVerification: {
              expectedOidcIssuer: issuer,
              isActorAllowed: (e) => e.endsWith("@example.test"),
              requireAgentTokensEnabled: { defaults: config.features },
            },
          },
        ),
      ).rejects.toThrow(ForbiddenError);

      const itemsAfterRevoke = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM items WHERE org_id = ${org.id} AND title = 'L36 Revoked Inline Publish'
      `;
      expect(itemsAfterRevoke).toHaveLength(0);

      // 2) `agent_tokens` feature flag disabled during blob upload (no share requested):
      const tokFlag = await createAgentToken(
        t.db,
        { kind: "user", userId: inlineAuthor.id },
        {
          name: "l36-inline-flag-tok",
          kind: "delegated",
          scopes: ["read", "publish"],
          issuedOidcIssuer: issuer,
        },
      );
      const principalFlag = await resolveAgentToken(t.db, tokFlag.rawToken, {
        expectedOrgId: org.id,
        expectedOidcIssuer: issuer,
      });
      expect(principalFlag).not.toBeNull();
      await expect(
        publishItem(
          {
            db: t.db,
            blobs: new MemoryBlobStore(),
            hooks: {
              afterUpload: async () => {
                await t.handle.sql`
                  INSERT INTO org_feature_flags (org_id, flag_key, enabled, updated_by_user_id, updated_at)
                  VALUES (${org.id}, 'agent_tokens', false, ${inlineAuthor.id}, now())
                  ON CONFLICT (org_id, flag_key) DO UPDATE SET enabled = false, updated_by_user_id = ${inlineAuthor.id}, updated_at = now()
                `;
              },
            },
          },
          principalFlag as NonNullable<typeof principalFlag>,
          {
            kind: "html",
            title: "L36 Flag Disabled Inline Publish",
            bytes: new TextEncoder().encode("<p>flag disabled mid-upload</p>"),
            mediaType: "text/html",
            actorVerification: {
              expectedOidcIssuer: issuer,
              isActorAllowed: (e) => e.endsWith("@example.test"),
              requireAgentTokensEnabled: { defaults: config.features },
            },
          },
        ),
      ).rejects.toThrow(ForbiddenError);
      const itemsAfterFlag = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM items WHERE org_id = ${org.id} AND title = 'L36 Flag Disabled Inline Publish'
      `;
      expect(itemsAfterFlag).toHaveLength(0);
      await enableFlagAgain();
    }

    //    (6b) P2 #1: OIDC denial watermark on an UNBOUND subject (no user row yet!) MUST block
    //         BOTH account creation AND pending-invitation claim from an older overlapping callback,
    //         while a fresh login started AFTER the denial succeeds!
    {
      const browserHash = createHash("sha256").update("l36-browser-unbound").digest("hex");

      // Case 1: Account creation blocked by denial watermark before first binding
      const newSub = "l36-unbound-create-sub";
      const newEmail = "l36-unbound-create@example.test";
      const staleCreateHash = createHash("sha256").update("l36-stale-create").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: staleCreateHash,
        browserIdHash: browserHash,
        nonce: "n-l36-c1",
        codeVerifier: "v-l36-c1",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedStaleCreate = await consumeOidcTransaction(t.db, {
        stateHash: staleCreateHash,
        browserIdHash: browserHash,
      });
      // Record denial for the UNBOUND subject (returns false for existing user, still persists watermark):
      expect(
        await recordOidcSubjectDisallowed(t.db, {
          orgId: org.id,
          issuer,
          subject: newSub,
          email: "l36-unbound-create@blocked.test",
          reason: "oidc_email_domain_disallowed",
        }),
      ).toBe(false);
      await expect(
        signInOidcUser(t.db, {
          orgId: org.id,
          issuer,
          subject: newSub,
          email: newEmail,
          authInitiatedAtPg: consumedStaleCreate.tx?.createdAtPg,
        }),
      ).rejects.toThrow(ForbiddenError);
      const createdUsers = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM users WHERE org_id = ${org.id} AND email = ${newEmail}
      `;
      expect(createdUsers).toHaveLength(0);

      // Fresh login initiated AFTER the denial succeeds:
      const freshCreateHash = createHash("sha256").update("l36-fresh-create").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: freshCreateHash,
        browserIdHash: browserHash,
        nonce: "n-l36-c2",
        codeVerifier: "v-l36-c2",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedFreshCreate = await consumeOidcTransaction(t.db, {
        stateHash: freshCreateHash,
        browserIdHash: browserHash,
      });
      const freshCreated = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: newSub,
        email: newEmail,
        authInitiatedAtPg: consumedFreshCreate.tx?.createdAtPg,
      });
      expect(freshCreated.user.email).toBe(newEmail);

      // Case 2: Pending-invitation claim blocked by denial watermark before first binding
      const invSub = "l36-unbound-invite-sub";
      const invEmail = "l36-unbound-invite@example.test";
      const invitedRow = await createUser(t.db, {
        orgId: org.id,
        email: invEmail,
        displayName: "Invited User",
      });
      expect(invitedRow.id).toBeTruthy();
      const staleInvHash = createHash("sha256").update("l36-stale-inv").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: staleInvHash,
        browserIdHash: browserHash,
        nonce: "n-l36-i1",
        codeVerifier: "v-l36-i1",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedStaleInv = await consumeOidcTransaction(t.db, {
        stateHash: staleInvHash,
        browserIdHash: browserHash,
      });
      await recordOidcSubjectDisallowed(t.db, {
        orgId: org.id,
        issuer,
        subject: invSub,
        email: "l36-unbound-invite@blocked.test",
        reason: "oidc_email_domain_disallowed",
      });
      await expect(
        signInOidcUser(t.db, {
          orgId: org.id,
          issuer,
          subject: invSub,
          email: invEmail,
          authInitiatedAtPg: consumedStaleInv.tx?.createdAtPg,
        }),
      ).rejects.toThrow(ForbiddenError);
      const [stillInvited] = await t.handle.sql<
        Array<{ oidc_sub: string | null; signed_in_at: Date | null }>
      >`
        SELECT oidc_sub, signed_in_at FROM users WHERE id = ${invitedRow.id}
      `;
      expect(stillInvited?.oidc_sub).toBeNull();
      expect(stillInvited?.signed_in_at).toBeNull();
    }

    //    (6c) P2 #2: Overlapping successful OIDC callbacks across an admin-to-non-admin email
    //         rename MUST reject the older callback carrying the former admin email, keeping the
    //         non-admin email in the database so admin checks refuse it!
    {
      const renameSub = "l36-rename-admin-sub";
      const formerAdminEmail = "l36-rename-admin@example.test";
      const renamedNonAdminEmail = "l36-rename-member@example.test";
      const { user: renamedUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: renameSub,
        email: formerAdminEmail,
      });
      const browserHash = createHash("sha256").update("l36-browser-rename").digest("hex");
      const olderHash = createHash("sha256").update("l36-rename-older").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: olderHash,
        browserIdHash: browserHash,
        nonce: "n-old-ren",
        codeVerifier: "v-old-ren",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedOlder = await consumeOidcTransaction(t.db, {
        stateHash: olderHash,
        browserIdHash: browserHash,
      });

      // Newer callback arrives FIRST with the renamed non-admin email:
      const newerHash = createHash("sha256").update("l36-rename-newer").digest("hex");
      await createOidcTransaction(t.db, {
        stateHash: newerHash,
        browserIdHash: browserHash,
        nonce: "n-new-ren",
        codeVerifier: "v-new-ren",
        nextPath: "/",
        issuer,
        clientId: "l33-client",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const consumedNewer = await consumeOidcTransaction(t.db, {
        stateHash: newerHash,
        browserIdHash: browserHash,
      });
      const afterRename = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: renameSub,
        email: renamedNonAdminEmail,
        authInitiatedAtPg: consumedNewer.tx?.createdAtPg,
      });
      expect(afterRename.user.email).toBe(renamedNonAdminEmail);

      // Older callback carrying the former admin email MUST be rejected:
      await expect(
        signInOidcUser(t.db, {
          orgId: org.id,
          issuer,
          subject: renameSub,
          email: formerAdminEmail,
          authInitiatedAtPg: consumedOlder.tx?.createdAtPg,
        }),
      ).rejects.toThrow(ForbiddenError);

      const [persisted] = await t.handle.sql<Array<{ email: string }>>`
        SELECT email FROM users WHERE id = ${renamedUser.id}
      `;
      expect(persisted?.email).toBe(renamedNonAdminEmail);
    }

    //    (6d) P2 #3: Concurrent `updateSharing` batches inviting the SAME new recipients in
    //         opposite orders on two distinct items MUST complete without deadlock and preserve
    //         each caller's requested response order!
    {
      const coreDeps = { db: t.db, blobs: new MemoryBlobStore() };
      const { user: concOwner } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l36-conc-share-owner",
        email: "l36-conc-share-owner@example.test",
      });
      const [item1, item2] = await Promise.all([
        publishItem(
          coreDeps,
          { kind: "user", userId: concOwner.id },
          {
            kind: "html",
            title: "L36 Concurrent Share 1",
            bytes: new TextEncoder().encode("<p>1</p>"),
            mediaType: "text/html",
          },
        ),
        publishItem(
          coreDeps,
          { kind: "user", userId: concOwner.id },
          {
            kind: "html",
            title: "L36 Concurrent Share 2",
            bytes: new TextEncoder().encode("<p>2</p>"),
            mediaType: "text/html",
          },
        ),
      ]);
      for (let round = 0; round < 5; round++) {
        const emailA = `l36-conc-a-${round}@example.test`;
        const emailB = `l36-conc-b-${round}@example.test`;
        const [res1, res2] = await Promise.all([
          updateSharing(coreDeps, { kind: "user", userId: concOwner.id }, item1.item.id, {
            people: [
              { email: emailA, role: "viewer" },
              { email: emailB, role: "commenter" },
            ],
          }),
          updateSharing(coreDeps, { kind: "user", userId: concOwner.id }, item2.item.id, {
            people: [
              { email: emailB, role: "viewer" },
              { email: emailA, role: "commenter" },
            ],
          }),
        ]);
        expect(res1.granted.map((p) => p.email)).toEqual([emailA, emailB]);
        expect(res2.granted.map((p) => p.email)).toEqual([emailB, emailA]);
      }
    }

    // 7. Loop 37 regressions (P1 #1, P2 #1, P2 #3, P2 #4, P2 #13):
    //    (7a) P1 #1: Existing-item upload (`addVersion`) MUST reject in phase 3 after OIDC session
    //         revocation (human) OR `agent_tokens` flag disable (agent) during blob upload, leaving
    //         BOTH version count AND `current_version_id` unchanged!
    await enableFlagAgain();
    {
      const { user: updUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l37-addver-sub",
        email: "l37-addver@example.test",
        displayName: "Update Author",
      });
      const baseBlobs = new MemoryBlobStore();
      const baseItem = await publishItem(
        { db: t.db, blobs: baseBlobs },
        { kind: "user", userId: updUser.id },
        {
          kind: "html",
          title: "L37 Existing Item Version Guard",
          bytes: new TextEncoder().encode("<p>v1</p>"),
          mediaType: "text/html",
        },
      );
      const initialCurrentVersionId = baseItem.item.currentVersionId;
      // 1) Human OIDC session revoked during blob upload:
      await expect(
        addVersion(
          {
            db: t.db,
            blobs: baseBlobs,
            hooks: {
              afterUpload: async () => {
                await t.handle.sql`
                  UPDATE users SET signed_in_at = NULL, session_generation = session_generation + 1
                  WHERE org_id = ${org.id} AND id = ${updUser.id}
                `;
              },
            },
          },
          { kind: "user", userId: updUser.id },
          baseItem.item.id,
          {
            bytes: new TextEncoder().encode("<p>v2-human-revoked</p>"),
            mediaType: "text/html",
            actorVerification: {
              expectedSessionGen: updUser.sessionGeneration,
              expectedOidcIssuer: issuer,
              isActorAllowed: (e) => e.endsWith("@example.test"),
            },
          },
        ),
      ).rejects.toThrow(ForbiddenError);

      // Re-sign in for agent_tokens test:
      await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l37-addver-sub",
        email: "l37-addver@example.test",
      });
      const updTok = await createAgentToken(
        t.db,
        { kind: "user", userId: updUser.id },
        {
          name: "l37-addver-tok",
          kind: "delegated",
          scopes: ["read", "publish"],
          issuedOidcIssuer: issuer,
        },
      );
      const updPrincipal = await resolveAgentToken(t.db, updTok.rawToken, {
        expectedOrgId: org.id,
        expectedOidcIssuer: issuer,
      });
      expect(updPrincipal).not.toBeNull();

      // 2) `agent_tokens` disabled during blob upload:
      await expect(
        addVersion(
          {
            db: t.db,
            blobs: baseBlobs,
            hooks: {
              afterUpload: async () => {
                await t.handle.sql`
                  INSERT INTO org_feature_flags (org_id, flag_key, enabled, updated_by_user_id, updated_at)
                  VALUES (${org.id}, 'agent_tokens', false, ${updUser.id}, now())
                  ON CONFLICT (org_id, flag_key) DO UPDATE SET enabled = false, updated_by_user_id = ${updUser.id}, updated_at = now()
                `;
              },
            },
          },
          updPrincipal as NonNullable<typeof updPrincipal>,
          baseItem.item.id,
          {
            bytes: new TextEncoder().encode("<p>v2-flag-disabled</p>"),
            mediaType: "text/html",
            actorVerification: {
              expectedOidcIssuer: issuer,
              isActorAllowed: (e) => e.endsWith("@example.test"),
              requireAgentTokensEnabled: { defaults: config.features },
            },
          },
        ),
      ).rejects.toThrow(ForbiddenError);

      const verRows = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM versions WHERE item_id = ${baseItem.item.id}
      `;
      expect(verRows).toHaveLength(1);
      const [itemRowAfter] = await t.handle.sql<Array<{ current_version_id: string | null }>>`
        SELECT current_version_id FROM items WHERE id = ${baseItem.item.id}
      `;
      expect(itemRowAfter?.current_version_id).toBe(initialCurrentVersionId);
      await enableFlagAgain();
    }

    //    (7b) P2 #1: A bearer that expires WHILE waiting on the item lock (`updateSharing`) OR
    //         storage key lock (`publishItem`) MUST roll back cleanly (`token_expired`)!
    {
      const { user: expOwner } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l37-expiry-owner-sub",
        email: "l37-expiry-owner@example.test",
      });
      const expBlobs = new MemoryBlobStore();
      const expItem = await publishItem(
        { db: t.db, blobs: expBlobs },
        { kind: "user", userId: expOwner.id },
        {
          kind: "html",
          title: "L37 Lock Expiry Share Item",
          bytes: new TextEncoder().encode("<p>exp</p>"),
          mediaType: "text/html",
        },
      );
      const shortTok = await createAgentToken(
        t.db,
        { kind: "user", userId: expOwner.id },
        {
          name: "l37-short-share-tok",
          kind: "delegated",
          scopes: ["read", "publish", "share"],
          issuedOidcIssuer: issuer,
          expiresAt: new Date(Date.now() + 250),
        },
      );
      const shortPrincipal = await resolveAgentToken(t.db, shortTok.rawToken, {
        expectedOrgId: org.id,
        expectedOidcIssuer: issuer,
      });
      expect(shortPrincipal).not.toBeNull();

      // Hold the item row lock across token expiry:
      let itemLockHeld!: () => void;
      const itemLockReady = new Promise<void>((r) => {
        itemLockHeld = r;
      });
      let releaseItemLock!: () => void;
      const itemLockGate = new Promise<void>((r) => {
        releaseItemLock = r;
      });
      const itemBlocker = t.handle.sql.begin(async (sqlTx) => {
        await sqlTx`SELECT id FROM items WHERE id = ${expItem.item.id} FOR UPDATE`;
        itemLockHeld();
        await itemLockGate;
      });
      await itemLockReady;
      const pendingExpShare = updateSharing(
        { db: t.db, blobs: expBlobs },
        shortPrincipal as NonNullable<typeof shortPrincipal>,
        expItem.item.id,
        {
          people: [{ email: "l37-exp-target@example.test", role: "viewer" }],
          actorVerification: {
            expectedOidcIssuer: issuer,
            isActorAllowed: (e) => e.endsWith("@example.test"),
            requireAgentTokensEnabled: { defaults: config.features },
          },
        },
      );
      // Wait past token expiry while item lock is held:
      await new Promise((r) => setTimeout(r, 350));
      releaseItemLock();
      await itemBlocker;
      await expect(pendingExpShare).rejects.toThrow(NotFoundError);
      const expGrants = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM grants WHERE item_id = ${expItem.item.id}
      `;
      expect(expGrants).toHaveLength(0);

      // Same check on inline `publishItem` waiting behind storage key lock across expiry:
      const pubBytes = new TextEncoder().encode("<p>l37-storage-lock-expiry</p>");
      const pubSha = createHash("sha256").update(pubBytes).digest("hex");
      const storageKey = blobKey({ namespace: org.id, sha256: pubSha });
      const shortPubTok = await createAgentToken(
        t.db,
        { kind: "user", userId: expOwner.id },
        {
          name: "l37-short-pub-tok",
          kind: "delegated",
          scopes: ["read", "publish"],
          issuedOidcIssuer: issuer,
          expiresAt: new Date(Date.now() + 250),
        },
      );
      const shortPubPrincipal = await resolveAgentToken(t.db, shortPubTok.rawToken, {
        expectedOrgId: org.id,
        expectedOidcIssuer: issuer,
      });
      expect(shortPubPrincipal).not.toBeNull();
      let storageLockHeld!: () => void;
      const storageLockReady = new Promise<void>((r) => {
        storageLockHeld = r;
      });
      let releaseStorageLock!: () => void;
      const storageLockGate = new Promise<void>((r) => {
        releaseStorageLock = r;
      });
      const storageBlocker = t.handle.sql.begin(async (sqlTx) => {
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${storageKey}::text, 0))`;
        storageLockHeld();
        await storageLockGate;
      });
      await storageLockReady;
      const pendingExpPub = publishItem(
        { db: t.db, blobs: expBlobs },
        shortPubPrincipal as NonNullable<typeof shortPubPrincipal>,
        {
          kind: "html",
          title: "L37 Expired On Storage Lock",
          bytes: pubBytes,
          mediaType: "text/html",
          actorVerification: {
            expectedOidcIssuer: issuer,
            isActorAllowed: (e) => e.endsWith("@example.test"),
            requireAgentTokensEnabled: { defaults: config.features },
          },
        },
      );
      await new Promise((r) => setTimeout(r, 350));
      releaseStorageLock();
      await storageBlocker;
      await expect(pendingExpPub).rejects.toThrow(ForbiddenError);
      const expPubRows = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM items WHERE org_id = ${org.id} AND title = 'L37 Expired On Storage Lock'
      `;
      expect(expPubRows).toHaveLength(0);
    }

    //    (7c) P2 #3: Delayed old OIDC denial evidence (`evidenceObservedAtPg` < `last_succeeded_at`)
    //         MUST NOT revoke credentials issued after recovery, while a genuinely NEW denial
    //         observed AFTER recovery (even through an earlier-started flow!) DOES revoke them!
    {
      const ordSub = "l37-denial-order-sub";
      const ordEmail = "l37-denial-order@example.test";
      const { user: ordUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: ordSub,
        email: ordEmail,
      });
      // Capture older denial observation timestamp BEFORE recovery:
      const oldDenialObservedAt = await sampleDbClockTimestamp(t.db);
      await new Promise((r) => setTimeout(r, 10));
      // Newer recovery succeeds and stamps `last_succeeded_at = recoveryObservedAt`:
      const recoveryObservedAt = await sampleDbClockTimestamp(t.db);
      const recovered = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: ordSub,
        email: ordEmail,
        evidenceObservedAtPg: recoveryObservedAt,
      });
      const postRecoveryTok = await createAgentToken(
        t.db,
        { kind: "user", userId: recovered.user.id },
        {
          name: "l37-post-recovery-tok",
          kind: "delegated",
          scopes: ["read"],
          issuedOidcIssuer: issuer,
        },
      );
      // Delayed old denial arrives AFTER recovery -> MUST be ignored (`staleAfterSuccess: true`)!
      const staleDenialRes = await recordOidcSubjectDisallowedResult(t.db, {
        orgId: org.id,
        issuer,
        subject: ordSub,
        email: "l37-denial-order@blocked.test",
        reason: "oidc_email_domain_disallowed",
        evidenceObservedAtPg: oldDenialObservedAt,
      });
      expect(staleDenialRes).toEqual({ revoked: false, staleAfterSuccess: true });
      const [stillActive] = await t.handle.sql<Array<{ signed_in_at: Date | null }>>`
        SELECT signed_in_at FROM users WHERE id = ${ordUser.id}
      `;
      expect(stillActive?.signed_in_at).not.toBeNull();
      expect(
        await resolveAgentToken(t.db, postRecoveryTok.rawToken, {
          expectedOrgId: org.id,
          expectedOidcIssuer: issuer,
        }),
      ).not.toBeNull();

      // Now a genuinely NEW denial observed AFTER recovery (e.g. through an earlier-started tab!)
      // arrives with `newDenialObservedAt > recoveryObservedAt` -> MUST revoke credentials!
      await new Promise((r) => setTimeout(r, 10));
      const newDenialObservedAt = await sampleDbClockTimestamp(t.db);
      const freshDenialRes = await recordOidcSubjectDisallowedResult(t.db, {
        orgId: org.id,
        issuer,
        subject: ordSub,
        email: "l37-denial-order@blocked.test",
        reason: "oidc_email_domain_disallowed",
        evidenceObservedAtPg: newDenialObservedAt,
      });
      expect(freshDenialRes).toEqual({ revoked: true, staleAfterSuccess: false });
      const [nowRevoked] = await t.handle.sql<Array<{ signed_in_at: Date | null }>>`
        SELECT signed_in_at FROM users WHERE id = ${ordUser.id}
      `;
      expect(nowRevoked?.signed_in_at).toBeNull();
      expect(
        await resolveAgentToken(t.db, postRecoveryTok.rawToken, {
          expectedOrgId: org.id,
          expectedOidcIssuer: issuer,
        }),
      ).toBeNull();
    }

    //    (7d) P2 #4 & P2 #13:
    //         - Two overlapping OIDC tabs in ONE browser cookie jar: Tab 2 completes email rename
    //           and receives a valid session cookie; Tab 1 returns the stale prior email -> 403
    //           WITHOUT clearing Tab 2's session cookie (`StaleOidcCallbackError`).
    //         - Provider returning JSON `null` (discovery, token exchange) OR UserInfo HTTP 503
    //           MUST return 502 (never 500 and never 403 Unverified email)!
    {
      const tabSub = "l37-two-tab-jar-sub";
      const oldTabEmail = "l37-tab-old@example.test";
      const newTabEmail = "l37-tab-new@example.test";
      let tabScenario:
        | "old"
        | "new"
        | "unverified"
        | "userinfo-unverified"
        | "userinfo-delayed-unverified"
        | "token-null"
        | "userinfo-503" = "new";
      let onDelayedUserInfo: (() => Promise<void>) | null = null;
      let nextNonce = "";
      const jarFetch: typeof fetch = async (input) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u.endsWith("/.well-known/openid-configuration")) {
          return new Response(
            JSON.stringify({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              jwks_uri: `${issuer}/jwks`,
              userinfo_endpoint: `${issuer}/userinfo`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u === `${issuer}/token`) {
          if (tabScenario === "token-null") {
            return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
          }
          const claims: Record<string, unknown> =
            tabScenario === "userinfo-503" ||
            tabScenario === "userinfo-unverified" ||
            tabScenario === "userinfo-delayed-unverified"
              ? { sub: tabSub, nonce: nextNonce }
              : tabScenario === "unverified"
                ? { sub: tabSub, nonce: nextNonce, email: newTabEmail, email_verified: false }
                : {
                    sub: tabSub,
                    nonce: nextNonce,
                    email: tabScenario === "new" ? newTabEmail : oldTabEmail,
                    email_verified: true,
                  };
          const idToken = await new SignJWT(claims)
            .setProtectedHeader({ alg: "RS256", kid: "kid-l33" })
            .setIssuer(issuer)
            .setAudience("l33-client")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(privateKey);
          return new Response(JSON.stringify({ access_token: "at-l37", id_token: idToken }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u === `${issuer}/userinfo`) {
          if (tabScenario === "userinfo-delayed-unverified") {
            if (onDelayedUserInfo) {
              const hook = onDelayedUserInfo;
              onDelayedUserInfo = null;
              await hook();
            }
            return new Response(JSON.stringify({ sub: tabSub, email: newTabEmail, email_verified: false }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (tabScenario === "userinfo-unverified") {
            return new Response(JSON.stringify({ sub: tabSub, email: newTabEmail, email_verified: false }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response("upstream unavailable", { status: 503 });
        }
        throw new Error(`unexpected l37 fetch: ${u}`);
      };
      const jarApp = createApp({
        config,
        db: t.db,
        blobs: new MemoryBlobStore(),
        oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "l33-secret" },
        oidcKeys: idpJwks,
        oidcFetch: jarFetch,
      });
      await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: tabSub,
        email: oldTabEmail,
      });

      const jar = new Map<string, string>();
      const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
      const startTab = async () => {
        const res = await jarApp.request(`${APP_ORIGIN}/auth/login?next=/`, {
          headers: jar.size > 0 ? { Cookie: cookieHeader() } : {},
        });
        expect(res.status).toBe(302);
        applySetCookies(jar, res);
        const loc = new URL(res.headers.get("location") as string);
        return {
          state: loc.searchParams.get("state") as string,
          nonce: loc.searchParams.get("nonce") as string,
        };
      };

      // Open Tab 1 FIRST, then Tab 2:
      const tab1 = await startTab();
      const tab2 = await startTab();

      // Tab 2 completes first with the renamed email -> sets valid session cookie in shared jar:
      tabScenario = "new";
      nextNonce = tab2.nonce;
      const tab2Cb = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c2&state=${encodeURIComponent(tab2.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(tab2Cb.status).toBe(302);
      applySetCookies(jar, tab2Cb);
      const sessCookieName = sessionCookieName(config);
      expect(jar.get(sessCookieName)).toBeTruthy();
      const validSessionValue = jar.get(sessCookieName);

      // Now Tab 1 completes with the STALE prior email -> 403, AND shared session cookie MUST survive!
      tabScenario = "old";
      nextNonce = tab1.nonce;
      const tab1Cb = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c1&state=${encodeURIComponent(tab1.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(tab1Cb.status).toBe(403);
      applySetCookies(jar, tab1Cb);
      expect(jar.get(sessCookieName)).toBe(validSessionValue);
      // Confirm the session cookie in the shared jar still works on `/api/me` as `newTabEmail`:
      const meAfterStale = await jarApp.request(`${APP_ORIGIN}/api/me`, {
        headers: { Cookie: cookieHeader() },
      });
      expect(meAfterStale.status).toBe(200);
      const meBody = (await meAfterStale.json()) as { user?: { email?: string } };
      expect(meBody.user?.email).toBe(newTabEmail);

      // P2 #13: Token endpoint returning JSON `null` -> 502 (not 500!):
      const tabNull = await startTab();
      tabScenario = "token-null";
      nextNonce = tabNull.nonce;
      const nullTokCb = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-null&state=${encodeURIComponent(tabNull.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(nullTokCb.status).toBe(502);

      // P2 #13: UserInfo returning HTTP 503 when email is absent from ID token -> 502 (not 403 Unverified email!):
      const tabUi = await startTab();
      tabScenario = "userinfo-503";
      nextNonce = tabUi.nonce;
      const uiOutageCb = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-ui&state=${encodeURIComponent(tabUi.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(uiOutageCb.status).toBe(502);

      // P2 #13: Discovery endpoint returning JSON `null` -> 502 (not 500!):
      const nullDiscApp = createApp({
        config,
        db: t.db,
        blobs: new MemoryBlobStore(),
        oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "l33-secret" },
        oidcKeys: idpJwks,
        oidcFetch: async () =>
          new Response("null", { status: 200, headers: { "Content-Type": "application/json" } }),
      });
      const nullDiscRes = await nullDiscApp.request(`${APP_ORIGIN}/auth/login?next=/`);
      expect(nullDiscRes.status).toBe(502);
      expect(StaleOidcCallbackError).toBeDefined();

      // Loop 38 P2 #3: Start Tab A -> subject receives denial -> fresh recovery login succeeds in
      // Tab B -> delayed Tab A callback arrives and is rejected (403), MUST preserve Tab B's
      // valid recovery session cookie in the shared browser cookie jar!
      const preDenialTab = await startTab();
      const denialNow = await sampleDbClockTimestamp(t.db);
      await recordOidcSubjectDisallowedResult(t.db, {
        orgId: org.id,
        issuer,
        subject: tabSub,
        email: "blocked@outside.example",
        reason: "oidc_email_domain_disallowed",
        evidenceObservedAtPg: denialNow,
      });
      const recoveryTab = await startTab();
      tabScenario = "new";
      nextNonce = recoveryTab.nonce;
      const recoveryCb = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-rec&state=${encodeURIComponent(recoveryTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(recoveryCb.status).toBe(302);
      applySetCookies(jar, recoveryCb);
      const recoveredSessionCookie = jar.get(sessCookieName);
      expect(recoveredSessionCookie).toBeTruthy();

      // Delayed pre-denial Tab A arrives now -> 403, AND `recoveredSessionCookie` MUST survive!
      tabScenario = "new";
      nextNonce = preDenialTab.nonce;
      const staleAfterDenialCb = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-stale-denial&state=${encodeURIComponent(preDenialTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(staleAfterDenialCb.status).toBe(403);
      applySetCookies(jar, staleAfterDenialCb);
      expect(jar.get(sessCookieName)).toBe(recoveredSessionCookie);

      // Loop 39 P2 #7: A delayed API request carrying the pre-denial old-generation cookie returns
      // 401 WITHOUT emitting `Set-Cookie: __Host-ah_session=;` so it cannot erase `recoveredSessionCookie`!
      const delayedStaleApi = await jarApp.request(`${APP_ORIGIN}/api/me`, {
        headers: { Cookie: `${sessCookieName}=${validSessionValue}` },
      });
      expect(delayedStaleApi.status).toBe(401);
      expect(delayedStaleApi.headers.get("set-cookie")).toBeNull();
      applySetCookies(jar, delayedStaleApi);
      expect(jar.get(sessCookieName)).toBe(recoveredSessionCookie);

      // Loop 40 P2 #1: Even if a denial callback committed BEFORE recovery and its HTTP 403
      // response is held and delivered to the browser AFTER the recovery login sets a fresh cookie,
      // the held denial response MUST NOT emit `Max-Age=0` and MUST leave the recovery cookie intact!
      const heldDenialTab = await startTab();
      tabScenario = "unverified";
      nextNonce = heldDenialTab.nonce;
      const heldDenialRes = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-held&state=${encodeURIComponent(heldDenialTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(heldDenialRes.status).toBe(403);
      // Do NOT apply `heldDenialRes` cookies yet; first complete a fresh recovery login:
      const freshRecoveryTab = await startTab();
      tabScenario = "new";
      nextNonce = freshRecoveryTab.nonce;
      const freshRecoveryRes = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-fresh-rec&state=${encodeURIComponent(freshRecoveryTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(freshRecoveryRes.status).toBe(302);
      applySetCookies(jar, freshRecoveryRes);
      const freshCookie = jar.get(sessCookieName);
      expect(freshCookie).toBeTruthy();
      // Now deliver the earlier held 403 response to the browser jar:
      applySetCookies(jar, heldDenialRes);
      expect(jar.get(sessCookieName)).toBe(freshCookie);

      // Loop 41 P2 #4: Same held-response race for the UserInfo `email_verified: false` branch
      // (ID token omits email claims; same-subject UserInfo returns `email_verified: false`).
      const heldUserInfoTab = await startTab();
      tabScenario = "userinfo-unverified";
      nextNonce = heldUserInfoTab.nonce;
      const heldUserInfoRes = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-held-ui&state=${encodeURIComponent(heldUserInfoTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(heldUserInfoRes.status).toBe(403);
      expect(heldUserInfoRes.headers.get("set-cookie") ?? "").not.toContain(sessCookieName);
      const uiRecoveryTab = await startTab();
      tabScenario = "new";
      nextNonce = uiRecoveryTab.nonce;
      const uiRecoveryRes = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-ui-rec&state=${encodeURIComponent(uiRecoveryTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(uiRecoveryRes.status).toBe(302);
      applySetCookies(jar, uiRecoveryRes);
      const uiFreshCookie = jar.get(sessCookieName);
      expect(uiFreshCookie).toBeTruthy();
      applySetCookies(jar, heldUserInfoRes);
      expect(jar.get(sessCookieName)).toBe(uiFreshCookie);

      const meAfterStaleDenial = await jarApp.request(`${APP_ORIGIN}/api/me`, {
        headers: { Cookie: cookieHeader() },
      });
      expect(meAfterStaleDenial.status).toBe(200);

      // Loop 42 P2 #5: If a concurrent verified recovery commits WHILE an older UserInfo request
      // is in flight (between pre-fetch clock sampling and response decode), the old UserInfo
      // `email_verified: false` denial MUST NOT revoke the recovered session!
      const delayedUiTab = await startTab();
      let recoveredDuringUiCookie: string | undefined;
      onDelayedUserInfo = async () => {
        const recTab = await startTab();
        tabScenario = "new";
        nextNonce = recTab.nonce;
        const recRes = await jarApp.request(
          `${APP_ORIGIN}/auth/callback?code=c-rec-during-ui&state=${encodeURIComponent(recTab.state)}`,
          { headers: { Cookie: cookieHeader() } },
        );
        expect(recRes.status).toBe(302);
        applySetCookies(jar, recRes);
        recoveredDuringUiCookie = jar.get(sessCookieName);
      };
      tabScenario = "userinfo-delayed-unverified";
      nextNonce = delayedUiTab.nonce;
      const delayedUiRes = await jarApp.request(
        `${APP_ORIGIN}/auth/callback?code=c-delayed-ui&state=${encodeURIComponent(delayedUiTab.state)}`,
        { headers: { Cookie: cookieHeader() } },
      );
      expect(delayedUiRes.status).toBe(403);
      expect(recoveredDuringUiCookie).toBeTruthy();
      const meAfterDelayedUi = await jarApp.request(`${APP_ORIGIN}/api/me`, {
        headers: { Cookie: `${sessCookieName}=${recoveredDuringUiCookie}` },
      });
      expect(meAfterDelayedUi.status).toBe(200);

      // Loop 42 P2 #4: Owner-only security settings (`setHtmlInteractive`, `setCapabilityApprovals`,
      // `setItemLegalHold`) MUST reject an in-flight OIDC principal whose session generation was
      // revoked after request authentication.
      const { user: ownerRec } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l42-owner-settings-sub",
        email: "l42-owner-settings@example.test",
      });
      const blobs42 = new MemoryBlobStore();
      const published42 = await publishItem(
        { db: t.db, blobs: blobs42 },
        { kind: "user", userId: ownerRec.id },
        {
          kind: "html",
          title: "L42 Security Settings Item",
          bytes: new TextEncoder().encode("<p>hello</p>"),
          mediaType: "text/html",
          capabilities: ["state"],
        },
      );
      const staleVerification = {
        expectedOidcIssuer: issuer,
        sessionGeneration: ownerRec.sessionGeneration,
        isActorAllowed: () => true,
      };
      // Revoke the owner's OIDC session (bumps sessionGeneration and clears signedInAt):
      await recordOidcSubjectDisallowedResult(t.db, {
        orgId: org.id,
        issuer,
        subject: "l42-owner-settings-sub",
        reason: "oidc_email_unverified",
      });
      await expect(
        setHtmlInteractive(
          { db: t.db, blobs: blobs42 },
          { kind: "user", userId: ownerRec.id },
          published42.item.id,
          true,
          staleVerification,
        ),
      ).rejects.toThrow(ForbiddenError);
      await expect(
        setCapabilityApprovals(
          { db: t.db, blobs: blobs42 },
          { kind: "user", userId: ownerRec.id },
          published42.item.id,
          { approve: ["state"], revoke: [] },
          { approvable: () => true },
          staleVerification,
        ),
      ).rejects.toThrow(ForbiddenError);

      // 4. Loop 46 P2 #3: Concurrent `resolveAgentToken` racing against OIDC revocation on the same
      //    user MUST execute eligibility check + `last_used_at` update atomically under user-before-token
      //    lock order (never updating `last_used_at` after revocation commits)!
      const { user: tokUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l46-tok-race-sub",
        email: "l46-tok-race@example.test",
      });
      const issuedTok = await createAgentToken(
        t.db,
        { kind: "user", userId: tokUser.id },
        {
          name: "l46-race-tok",
          scopes: ["read"],
          kind: "delegated",
          issuedOidcIssuer: issuer,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      );
      const [revRes, resolvedRace] = await Promise.all([
        recordOidcSubjectDisallowedResult(t.db, {
          orgId: org.id,
          issuer,
          subject: "l46-tok-race-sub",
          reason: "oidc_email_unverified",
        }),
        resolveAgentToken(t.db, issuedTok.rawToken, {
          expectedOrgId: org.id,
          expectedOidcIssuer: issuer,
          isEmailAllowed: () => true,
        }),
      ]);
      expect(revRes.revoked).toBe(true);
      expect(resolvedRace === null || resolvedRace.tokenId === issuedTok.tokenId).toBe(true);
      // Immediately after revocation commits, token MUST resolve to null:
      expect(
        await resolveAgentToken(t.db, issuedTok.rawToken, {
          expectedOrgId: org.id,
          expectedOidcIssuer: issuer,
          isEmailAllowed: () => true,
        }),
      ).toBeNull();

      // 5. Loop 46 P2 #4: `createOidcTransaction` enforces a global cap across fresh cookie jars
      //    (different `browserIdHash` values) and rejects overflow with `OidcLoginOverloadedError`!
      const freshExpires = new Date(Date.now() + 600_000);
      await t.handle.sql`DELETE FROM oidc_transactions`;
      await Promise.all([
        createOidcTransaction(t.db, {
          stateHash: "l46_global_1",
          browserIdHash: "browser_a",
          nonce: "n1",
          codeVerifier: "v1",
          nextPath: "/",
          expiresAt: freshExpires,
          maxGlobalPending: 2,
        }),
        createOidcTransaction(t.db, {
          stateHash: "l46_global_2",
          browserIdHash: "browser_b",
          nonce: "n2",
          codeVerifier: "v2",
          nextPath: "/",
          expiresAt: freshExpires,
          maxGlobalPending: 2,
        }),
      ]);
      await expect(
        createOidcTransaction(t.db, {
          stateHash: "l46_global_3",
          browserIdHash: "browser_c",
          nonce: "n3",
          codeVerifier: "v3",
          nextPath: "/",
          expiresAt: freshExpires,
          maxGlobalPending: 2,
        }),
      ).rejects.toThrow(OidcLoginOverloadedError);
      await t.handle.sql`DELETE FROM oidc_transactions WHERE state_hash LIKE 'l46_global_%'`;

      // 6. Loop 46 P2 #5: Service agent tokens MUST NOT be granted the `audit` scope at issuance,
      //    while a delegated admin token with `audit` scope succeeds on `exportOrgAuditLog`!
      const { user: adminUser46 } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer,
        subject: "l46-admin-sub",
        email: "l46-admin@example.test",
      });
      await expect(
        createAgentToken(
          t.db,
          { kind: "user", userId: adminUser46.id },
          {
            name: "l46-bad-service-audit",
            scopes: ["audit"],
            kind: "service",
            issuedOidcIssuer: issuer,
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        ),
      ).rejects.toThrow(/service agent tokens cannot be granted the audit scope/i);
      await t.handle
        .sql`DELETE FROM org_feature_flags WHERE org_id = ${org.id} AND flag_key = 'agent_tokens'`;
      const adminHub46 = createApp({
        db: t.db,
        blobs: blobs42,
        config: loadConfig(
          oidcEnv({
            ORG_NAME: config.orgName,
            OIDC_ISSUER: issuer,
            ADMIN_EMAILS: "l46-admin@example.test",
            FEATURE_AGENT_TOKENS: "1",
          }),
        ),
        oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret: "top-secret-client-value" },
      });
      const adminCookie46 = `${sessionCookieName(config)}=${signSessionCookie(SESSION_SECRET, {
        userId: adminUser46.id,
        orgId: org.id,
        email: adminUser46.email,
        iss: issuer,
        gen: adminUser46.sessionGeneration,
      })}`;
      const badSvcRes = await adminHub46.request(`${APP_ORIGIN}/api/tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie46,
          Origin: APP_ORIGIN,
          "X-Hub-Request": "1",
        },
        body: JSON.stringify({ name: "bad-svc-audit", kind: "service", scopes: ["audit"] }),
      });
      expect(badSvcRes.status, await badSvcRes.text()).toBe(400);
      const okDelRes = await adminHub46.request(`${APP_ORIGIN}/api/tokens`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: adminCookie46,
          Origin: APP_ORIGIN,
          "X-Hub-Request": "1",
        },
        body: JSON.stringify({ name: "good-delegated-audit", kind: "delegated", scopes: ["read", "audit"] }),
      });
      expect(okDelRes.status).toBe(201);
    }
  });

  it("Loop 47 P1 #3/#4 & P2 #9: dual-method OIDC token auth config, per-source login admission protection, and lone-surrogate redirect_uri rejection", async () => {
    const dualIssuer = "https://dual-idp.example.test";
    const clientSecret = "dual-client-secret-value";
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "dual-k1";
    const jwks = createLocalJWKSet({ keys: [jwk] });

    let requiredAuthMethod: "client_secret_post" | "client_secret_basic" = "client_secret_post";
    const noncesByCode = new Map<string, string>();
    const fakeDualFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${dualIssuer}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify({
            issuer: dualIssuer,
            authorization_endpoint: `${dualIssuer}/authorize`,
            token_endpoint: `${dualIssuer}/token`,
            jwks_uri: `${dualIssuer}/jwks`,
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${dualIssuer}/token`) {
        const headers = new Headers(init?.headers);
        const authHeader = headers.get("authorization");
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const expectedBasic = `Basic ${Buffer.from(`${OIDC_CLIENT_ID}:${clientSecret}`, "utf8").toString("base64")}`;
        if (requiredAuthMethod === "client_secret_post") {
          if (
            authHeader !== null ||
            params.get("client_id") !== OIDC_CLIENT_ID ||
            params.get("client_secret") !== clientSecret
          ) {
            return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
          }
        } else {
          if (authHeader !== expectedBasic || params.get("client_secret") !== null) {
            return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
          }
        }
        const code = params.get("code") ?? "";
        const nonce = noncesByCode.get(code) ?? "missing";
        const idToken = await new SignJWT({
          email: "l47-dual@example.test",
          email_verified: true,
          name: "Dual Auth User",
          nonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "dual-k1" })
          .setIssuer(dualIssuer)
          .setSubject("l47-dual-sub")
          .setAudience(OIDC_CLIENT_ID)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return new Response(JSON.stringify({ id_token: idToken }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const runDualLogin = async (envExtra: Record<string, string>, headers?: Record<string, string>) => {
      const cfg = loadConfig(
        oidcEnv({
          OIDC_ISSUER: dualIssuer,
          ...envExtra,
        }),
      );
      const app = createApp({
        config: cfg,
        db: t.db,
        blobs: new MemoryBlobStore(),
        oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
        oidcFetch: fakeDualFetch,
        oidcKeys: jwks,
      });
      const start = await app.request(`${APP_ORIGIN}/auth/login?next=/dual-ok`, {
        ...(headers ? { headers } : {}),
      });
      expect(start.status).toBe(302);
      const loc = new URL(start.headers.get("location") as string);
      const st = loc.searchParams.get("state") as string;
      const code = `dual-code-${st.slice(0, 8)}`;
      noncesByCode.set(code, loc.searchParams.get("nonce") as string);
      const cb = await app.request(
        `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(st)}`,
        { headers: { Cookie: cookiePair(start, "__Host-ah_oidc_tx") as string } },
      );
      return { app, start, cb };
    };

    // 1. P1 #3: Against the SAME dual-method discovery document `["client_secret_basic", "client_secret_post"]`:
    //    (a) Default `auto` preserves backward-compatible `client_secret_post` for existing deployments!
    requiredAuthMethod = "client_secret_post";
    const autoPost = await runDualLogin({});
    expect(autoPost.cb.status).toBe(302);
    expect(autoPost.cb.headers.get("location")).toBe("/dual-ok");

    //    (b) Explicit `OIDC_TOKEN_AUTH_METHOD=client_secret_post` also works cleanly!
    const explicitPost = await runDualLogin({ OIDC_TOKEN_AUTH_METHOD: "client_secret_post" });
    expect(explicitPost.cb.status).toBe(302);

    //    (c) Client registered for `client_secret_basic` (e.g. Okta default) succeeds with
    //        `OIDC_TOKEN_AUTH_METHOD=client_secret_basic` on the exact same dual-method provider!
    requiredAuthMethod = "client_secret_basic";
    const explicitBasic = await runDualLogin({ OIDC_TOKEN_AUTH_METHOD: "client_secret_basic" });
    expect(explicitBasic.cb.status).toBe(302);
    expect(explicitBasic.cb.headers.get("location")).toBe("/dual-ok");

    // 2. P1 #4: Abandoned cookie-less `/auth/login` floods from Source A hit Source A's per-source
    //    cap (429) while independent Source B is still admitted and completes sign-in!
    await t.handle.sql`DELETE FROM oidc_transactions`;
    const cfg47 = loadConfig(oidcEnv({ OIDC_ISSUER: dualIssuer, TRUSTED_PROXY_HEADER: "cf-connecting-ip" }));
    const app47 = createApp({
      config: cfg47,
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeDualFetch,
      oidcKeys: jwks,
    });
    // 16 cookie-less starts saturate all 16 fixed cookie slots for Source A; the 17th cookie-less
    // start MUST return retryable 429 rather than colliding on an active slot!
    for (let i = 0; i < 16; i++) {
      const rA = await app47.request(`${APP_ORIGIN}/auth/login`, {
        headers: { "CF-Connecting-IP": "198.51.100.10" },
      });
      expect(rA.status).toBe(302);
    }
    const deniedSourceA = await app47.request(`${APP_ORIGIN}/auth/login`, {
      headers: { "CF-Connecting-IP": "198.51.100.10" },
    });
    expect(deniedSourceA.status).toBe(429);
    // Independent Source B is completely unaffected and completes full sign-in:
    requiredAuthMethod = "client_secret_post";
    const sourceBStart = await app47.request(`${APP_ORIGIN}/auth/login?next=/source-b-ok`, {
      headers: { "CF-Connecting-IP": "203.0.113.20" },
    });
    expect(sourceBStart.status).toBe(302);
    const bLoc = new URL(sourceBStart.headers.get("location") as string);
    const bState = bLoc.searchParams.get("state") as string;
    const bCode = `b-code-${bState.slice(0, 8)}`;
    noncesByCode.set(bCode, bLoc.searchParams.get("nonce") as string);
    const sourceBCb = await app47.request(
      `${APP_ORIGIN}/auth/callback?code=${encodeURIComponent(bCode)}&state=${encodeURIComponent(bState)}`,
      { headers: { Cookie: cookiePair(sourceBStart, "__Host-ah_oidc_tx") as string } },
    );
    expect(sourceBCb.status).toBe(302);
    expect(sourceBCb.headers.get("location")).toBe("/source-b-ok");

    // Also verify fair-share eviction at global cap: when Source A holds 2/2 global slots, a fresh
    // independent Source C (0 slots) evicts 1 of Source A's abandoned slots instead of getting 429!
    await t.handle.sql`DELETE FROM oidc_transactions`;
    const exp = new Date(Date.now() + 600_000);
    await createOidcTransaction(t.db, {
      stateHash: "l47_fair_a1",
      browserIdHash: "b_a1",
      sourceHash: "src_a",
      nonce: "n1",
      codeVerifier: "v1",
      nextPath: "/",
      expiresAt: exp,
      maxGlobalPending: 2,
      maxPerSource: 2,
    });
    await createOidcTransaction(t.db, {
      stateHash: "l47_fair_a2",
      browserIdHash: "b_a2",
      sourceHash: "src_a",
      nonce: "n2",
      codeVerifier: "v2",
      nextPath: "/",
      expiresAt: exp,
      maxGlobalPending: 2,
      maxPerSource: 2,
    });
    await createOidcTransaction(t.db, {
      stateHash: "l47_fair_c1",
      browserIdHash: "b_c1",
      sourceHash: "src_c",
      nonce: "n3",
      codeVerifier: "v3",
      nextPath: "/",
      expiresAt: exp,
      maxGlobalPending: 2,
      maxPerSource: 2,
    });
    const remainingFair = await t.handle.sql<Array<{ state_hash: string }>>`
      SELECT state_hash FROM oidc_transactions ORDER BY state_hash
    `;
    expect(remainingFair).toHaveLength(2);
    expect(remainingFair.map((r) => r.state_hash)).toContain("l47_fair_c1");
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // 3. P2 #9: OAuth client registration with an isolated UTF-16 surrogate in `redirect_uris`
    //    MUST return HTTP 400 `invalid_redirect_uri` (never HTTP 500)!
    const loneSurrogateRes = await app47.request(`${APP_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"client_name":"Bad Surrogate","redirect_uris":["https://client.example.test/cb?x=\\uD800"]}',
    });
    expect(loneSurrogateRes.status).toBe(400);
    const loneBody = (await loneSurrogateRes.json()) as { error?: string };
    expect(loneBody.error).toBe("invalid_redirect_uri");

    // 4. Loop 48 P1 #1: Caddy `TRUSTED_PROXY_HEADER=x-forwarded-for` trusts ONLY the rightmost
    //    proxy-appended XFF hop, ignores spoofed CF-Connecting-IP/leftmost XFF headers, AND
    //    classifies raw `::1` socket peers as loopback BEFORE IPv6 `/64` bucketing!
    await t.handle.sql`DELETE FROM oidc_transactions`;
    const caddyApp = createApp({
      config: loadConfig(oidcEnv({ OIDC_ISSUER: dualIssuer, TRUSTED_PROXY_HEADER: "x-forwarded-for" })),
      db: t.db,
      blobs: new MemoryBlobStore(),
      oidcSecrets: { sessionSecret: SESSION_SECRET, clientSecret },
      oidcFetch: fakeDualFetch,
      oidcKeys: jwks,
    });
    const ipv6LoopbackEnv = { incoming: { socket: { remoteAddress: "::1" } } };
    for (let i = 0; i < 16; i++) {
      const rSpoof = await caddyApp.fetch(
        new Request(`${APP_ORIGIN}/auth/login`, {
          headers: {
            "CF-Connecting-IP": `198.51.100.${100 + i}`,
            "Fly-Client-IP": `198.51.100.${150 + i}`,
            "X-Forwarded-For": `203.0.113.${10 + i}, 198.51.100.77`,
          },
        }),
        ipv6LoopbackEnv,
      );
      expect(rSpoof.status).toBe(302);
    }
    // 17th cookie-less attempt from the SAME rightmost XFF hop (even with a brand-new spoofed
    // CF-Connecting-IP and leftmost XFF) MUST hit the per-source 429 cap!
    const blockedCaddyCaller = await caddyApp.fetch(
      new Request(`${APP_ORIGIN}/auth/login`, {
        headers: {
          "CF-Connecting-IP": "198.51.100.250",
          "X-Forwarded-For": "203.0.113.250, 198.51.100.77",
        },
      }),
      ipv6LoopbackEnv,
    );
    expect(blockedCaddyCaller.status).toBe(429);
    // An independent client arriving through the SAME `::1` Caddy proxy gets its own bucket and succeeds!
    const independentViaIpv6Loopback = await caddyApp.fetch(
      new Request(`${APP_ORIGIN}/auth/login`, {
        headers: { "X-Forwarded-For": "203.0.113.88" },
      }),
      ipv6LoopbackEnv,
    );
    expect(independentViaIpv6Loopback.status).toBe(302);
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // 5. Loop 48 P2 #7: A browser at its 16-tab cap on Source A roaming to Source B (already at
    //    `maxPerSource`) MUST NOT exceed Source B's cap and MUST roll back its Source A eviction!
    const roamExp = new Date(Date.now() + 600_000);
    for (let i = 0; i < 16; i++) {
      await createOidcTransaction(t.db, {
        stateHash: `l48_roam_a_${i}`,
        browserIdHash: "l48_roaming_browser",
        sourceHash: "l48_src_a",
        nonce: `na_${i}`,
        codeVerifier: `va_${i}`,
        nextPath: "/",
        expiresAt: roamExp,
        maxPerSource: 32,
      });
    }
    for (let i = 0; i < 4; i++) {
      await createOidcTransaction(t.db, {
        stateHash: `l48_roam_b_${i}`,
        browserIdHash: `l48_other_browser_${i}`,
        sourceHash: "l48_src_b",
        nonce: `nb_${i}`,
        codeVerifier: `vb_${i}`,
        nextPath: "/",
        expiresAt: roamExp,
        maxPerSource: 4,
      });
    }
    await expect(
      createOidcTransaction(t.db, {
        stateHash: "l48_roam_overflow",
        browserIdHash: "l48_roaming_browser",
        sourceHash: "l48_src_b",
        nonce: "nb_over",
        codeVerifier: "vb_over",
        nextPath: "/",
        expiresAt: roamExp,
        maxPerSource: 4,
      }),
    ).rejects.toThrow(OidcLoginOverloadedError);
    const [srcBCount] = await t.handle.sql<Array<{ n: string }>>`
      SELECT count(*)::text AS n FROM oidc_transactions WHERE source_hash = 'l48_src_b'
    `;
    const [srcACount] = await t.handle.sql<Array<{ n: string }>>`
      SELECT count(*)::text AS n FROM oidc_transactions WHERE source_hash = 'l48_src_a'
    `;
    expect(Number(srcBCount?.n)).toBe(4);
    expect(Number(srcACount?.n)).toBe(16);
    await t.handle.sql`DELETE FROM oidc_transactions`;

    // 6. Loop 49 P2 #4 & Loop 50 P2 #5: Repeated `/auth/login` starts in ONE persistent cookie jar
    //    MUST refresh the shared browser-group cookie (`ah_oidc_tx`) and expire evicted per-state
    //    cookies across clock advances past the initial 10-minute group TTL so the browser NEVER
    //    accumulates > 17 `ah_oidc_tx*` cookies!
    const jar = new Map<string, { value: string; expiresAtMs: number }>();
    const realDateNow = Date.now.bind(Date);
    let fakeNowMs = realDateNow();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);
    const pruneExpiredCookies = () => {
      for (const [name, entry] of jar) {
        if (entry.expiresAtMs <= fakeNowMs) jar.delete(name);
      }
    };
    const applySetCookies = (res: Response) => {
      const list =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
      for (const sc of list) {
        const parts = sc.split(";").map((p) => p.trim());
        const eqIdx = (parts[0] ?? "").indexOf("=");
        if (eqIdx <= 0) continue;
        const name = (parts[0] ?? "").slice(0, eqIdx);
        const val = (parts[0] ?? "").slice(eqIdx + 1);
        const maxAgePart = parts.find((p) => p.toLowerCase().startsWith("max-age="));
        const maxAgeSec = maxAgePart ? Number.parseInt(maxAgePart.slice("max-age=".length), 10) : 600;
        if (maxAgeSec <= 0 || val === "") {
          jar.delete(name);
        } else {
          jar.set(name, { value: val, expiresAtMs: fakeNowMs + maxAgeSec * 1000 });
        }
      }
    };
    try {
      const runBurst = async (count: number) => {
        for (let i = 0; i < count; i++) {
          pruneExpiredCookies();
          const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ");
          const res = await caddyApp.fetch(
            new Request(`${APP_ORIGIN}/auth/login`, {
              headers: {
                "X-Forwarded-For": "198.51.100.99",
                ...(cookieHeader ? { Cookie: cookieHeader } : {}),
              },
            }),
            ipv6LoopbackEnv,
          );
          expect(res.status).toBe(302);
          applySetCookies(res);
          expect(jar.size).toBeLessThanOrEqual(17);
        }
      };
      // Burst 1 at t=0 (16 logins), Burst 2 at t=5m (refreshes group cookie to t=15m), Burst 3 at
      // t=11m (past the initial t=10m group expiry while Burst 2 state cookies are still live!):
      await runBurst(20);
      fakeNowMs += 5 * 60 * 1000;
      await runBurst(20);
      fakeNowMs += 6 * 60 * 1000;
      await runBurst(20);

      // Loop 51 P2 #5: Out-of-order login response arrival — an older login start's response
      // arriving AFTER a newer start overwrites `ah_oidc_tx` with the older expiry. Once the
      // shortened `ah_oidc_tx` expires while the newer per-state cookie is still valid, the next
      // login MUST recover the SAME browserId from the newest valid signed per-state cookie and
      // keep the cookie jar strictly <= 17 cookies!
      const olderStartRes = await caddyApp.fetch(
        new Request(`${APP_ORIGIN}/auth/login`, {
          headers: {
            "X-Forwarded-For": "198.51.100.99",
            Cookie: [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; "),
          },
        }),
        ipv6LoopbackEnv,
      );
      expect(olderStartRes.status).toBe(302);
      const olderResSentAt = fakeNowMs;
      fakeNowMs += 5 * 60 * 1000;
      pruneExpiredCookies();
      const newerStartRes = await caddyApp.fetch(
        new Request(`${APP_ORIGIN}/auth/login`, {
          headers: {
            "X-Forwarded-For": "198.51.100.99",
            Cookie: [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; "),
          },
        }),
        ipv6LoopbackEnv,
      );
      expect(newerStartRes.status).toBe(302);
      applySetCookies(newerStartRes);
      const savedNow = fakeNowMs;
      fakeNowMs = olderResSentAt;
      applySetCookies(olderStartRes);
      fakeNowMs = savedNow;
      fakeNowMs += 6 * 60 * 1000;
      await runBurst(20);

      pruneExpiredCookies();
      expect(jar.size).toBeLessThanOrEqual(17);
      const totalCookieHeaderBytes = [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ").length;
      expect(totalCookieHeaderBytes).toBeLessThan(4096);

      // Loop 52 P2 #2: Simultaneous empty-jar starts create distinct browser groups; subsequent
      // logins MUST prune expired/excess per-state cookies across ALL groups so the jar NEVER
      // exceeds 17 cookies (16 per-state + 1 shared group) and stays < 4096 bytes!
      jar.clear();
      const [emptyStartA, emptyStartB] = await Promise.all([
        caddyApp.fetch(
          new Request(`${APP_ORIGIN}/auth/login`, {
            headers: { "X-Forwarded-For": "198.51.100.100" },
          }),
          ipv6LoopbackEnv,
        ),
        caddyApp.fetch(
          new Request(`${APP_ORIGIN}/auth/login`, {
            headers: { "X-Forwarded-For": "198.51.100.100" },
          }),
          ipv6LoopbackEnv,
        ),
      ]);
      expect(emptyStartA.status).toBe(302);
      expect(emptyStartB.status).toBe(302);
      applySetCookies(emptyStartA);
      applySetCookies(emptyStartB);
      expect(jar.size).toBe(3); // 2 per-state cookies from 2 distinct groups + 1 shared group cookie
      for (let i = 0; i < 20; i++) {
        fakeNowMs += 1_000;
        pruneExpiredCookies();
        const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ");
        const res = await caddyApp.fetch(
          new Request(`${APP_ORIGIN}/auth/login`, {
            headers: {
              "X-Forwarded-For": "198.51.100.100",
              Cookie: cookieHeader,
            },
          }),
          ipv6LoopbackEnv,
        );
        expect(res.status).toBe(302);
        applySetCookies(res);
        expect(jar.size).toBeLessThanOrEqual(17);
      }
      const concurrentJarBytes = [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ").length;
      expect(concurrentJarBytes).toBeLessThan(4096);

      // Loop 53 P2 #1: Near-cap concurrent starts from the SAME cookie snapshot + 31 simultaneous
      // empty-jar starts MUST STILL stay strictly <= 17 cookies (16 fixed slots + 1 shared group)
      // and < 4096 bytes!
      const nearCapCookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ");
      const [nearCapA, nearCapB] = await Promise.all([
        caddyApp.fetch(
          new Request(`${APP_ORIGIN}/auth/login`, {
            headers: { "X-Forwarded-For": "198.51.100.100", Cookie: nearCapCookieHeader },
          }),
          ipv6LoopbackEnv,
        ),
        caddyApp.fetch(
          new Request(`${APP_ORIGIN}/auth/login`, {
            headers: { "X-Forwarded-For": "198.51.100.100", Cookie: nearCapCookieHeader },
          }),
          ipv6LoopbackEnv,
        ),
      ]);
      expect(nearCapA.status).toBe(302);
      expect(nearCapB.status).toBe(302);
      applySetCookies(nearCapA);
      applySetCookies(nearCapB);
      expect(jar.size).toBeLessThanOrEqual(17);

      // Clean DB so the 31-request empty-jar burst allocates 16 unique collision-free slots (`302`)
      // and rejects the overflow (`429`) while keeping jar size strictly <= 17 cookies and < 4 KiB:
      await t.handle.sql`DELETE FROM oidc_transactions`;
      jar.clear();
      const emptyBatch = await Promise.all(
        Array.from({ length: 31 }, () =>
          caddyApp.fetch(
            new Request(`${APP_ORIGIN}/auth/login`, {
              headers: { "X-Forwarded-For": "198.51.100.101" },
            }),
            ipv6LoopbackEnv,
          ),
        ),
      );
      let okCount = 0;
      let rateLimitedCount = 0;
      for (const res of emptyBatch) {
        if (res.status === 302) {
          okCount++;
          applySetCookies(res);
        } else {
          expect(res.status).toBe(429);
          rateLimitedCount++;
        }
      }
      expect(okCount).toBe(16);
      expect(rateLimitedCount).toBe(15);
      expect(jar.size).toBeLessThanOrEqual(17);
      const batchJarBytes = [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join("; ").length;
      expect(batchJarBytes).toBeLessThan(4096);

      // Loop 62 P2 #2: Cancelled OIDC logins (`/auth/callback?error=access_denied&state=...`) MUST
      // validate the browser-bound cookie and atomically consume their pending transaction so they
      // immediately release their admission slot (while an unauthenticated forged error callback
      // WITHOUT the browser cookie MUST NOT consume someone else's pending login slot)!
      await t.handle.sql`DELETE FROM oidc_transactions`;
      const cancelSource = "198.51.100.109";
      const startedSlots: Array<{ state: string; cookie: string }> = [];
      for (let i = 0; i < 16; i++) {
        const res = await caddyApp.fetch(
          new Request(`${APP_ORIGIN}/auth/login`, { headers: { "X-Forwarded-For": cancelSource } }),
          ipv6LoopbackEnv,
        );
        expect(res.status).toBe(302);
        const st = new URL(res.headers.get("location") as string).searchParams.get("state") as string;
        const cHeader = res.headers
          .getSetCookie()
          .map((raw) => raw.split(";")[0]?.trim())
          .filter(Boolean)
          .join("; ");
        startedSlots.push({ state: st, cookie: cHeader });
      }
      // All 16 slots are now occupied on `cancelSource`, so a 17th empty-jar start returns 429:
      const fullRes = await caddyApp.fetch(
        new Request(`${APP_ORIGIN}/auth/login`, { headers: { "X-Forwarded-For": cancelSource } }),
        ipv6LoopbackEnv,
      );
      expect(fullRes.status).toBe(429);
      // Forged error callback WITHOUT the browser cookie returns 401 and MUST NOT free the slot:
      const firstStarted = startedSlots[0] as { state: string; cookie: string };
      const forgedCancel = await caddyApp.fetch(
        new Request(
          `${APP_ORIGIN}/auth/callback?error=access_denied&state=${encodeURIComponent(firstStarted.state)}`,
          { headers: { "X-Forwarded-For": cancelSource } },
        ),
        ipv6LoopbackEnv,
      );
      expect(forgedCancel.status).toBe(401);
      const stillFullRes = await caddyApp.fetch(
        new Request(`${APP_ORIGIN}/auth/login`, { headers: { "X-Forwarded-For": cancelSource } }),
        ipv6LoopbackEnv,
      );
      expect(stillFullRes.status).toBe(429);
      // Authentic error callback WITH the browser-bound cookie returns 401 AND frees the slot immediately:
      const realCancel = await caddyApp.fetch(
        new Request(
          `${APP_ORIGIN}/auth/callback?error=access_denied&state=${encodeURIComponent(firstStarted.state)}`,
          { headers: { "X-Forwarded-For": cancelSource, Cookie: firstStarted.cookie } },
        ),
        ipv6LoopbackEnv,
      );
      expect(realCancel.status).toBe(401);
      const freedRes = await caddyApp.fetch(
        new Request(`${APP_ORIGIN}/auth/login`, { headers: { "X-Forwarded-For": cancelSource } }),
        ipv6LoopbackEnv,
      );
      expect(freedRes.status).toBe(302);
    } finally {
      nowSpy.mockRestore();
      await t.handle.sql`DELETE FROM oidc_transactions`;
    }
  });
});
