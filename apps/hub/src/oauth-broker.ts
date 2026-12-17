// Built-in lightweight OAuth 2.1 + PKCE broker (RFC 9728 + RFC 8414 + RFC 7591) for
// non-Cloudflare-Access deployments (AUTH_MODE=oidc and AUTH_MODE=dev).
//
// Lets MCP clients (Claude, ChatGPT, Cursor, Claude Code) and the `hub` CLI authenticate via
// standard browser OAuth 2.1 + PKCE and receive revocable, scoped `aht.*` delegated agent tokens.
// Never mounted when AUTH_MODE=cloudflare-access.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type Db,
  ensureOrg,
  ForbiddenError,
  findUserById,
  getOrgFeatureOverrides,
  issueOAuthAuthorizationCode,
  redeemOAuthAuthorizationCode,
  resolveFeatureFlags,
  SCOPES,
  type Scope,
  signInUser,
  type TokenResource,
} from "@artifact-hub/core";
import { type Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { DEV_COOKIE, emailDomainAllowed } from "./auth.js";
import { readBodyLimited } from "./body.js";
import { type Config, isOrgAdmin } from "./config.js";
import {
  activeOidcIssuer,
  type OidcSecrets,
  sessionCookieName,
  signHmacPayload,
  verifyHmacPayload,
  verifySessionCookie,
} from "./oidc.js";

interface RegisteredClient {
  name: string;
  redirect_uris: string[];
  iat: number;
}

interface ConsentPayload {
  userId: string;
  orgId: string;
  clientIdHash: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes: Scope[];
  resource: TokenResource | null;
  oidcIssuer?: string | null;
  sessionGen: number;
  exp: number;
}

interface AuthCodePayload {
  jti: string;
  issuer: string;
  userId: string;
  orgId: string;
  clientIdHash: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: Scope[];
  resource: TokenResource | null;
  oidcIssuer?: string | null;
  sessionGen: number;
  exp: number;
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

const CONSENT_TTL_SECONDS = 600;
const AUTH_CODE_TTL_SECONDS = 120;
const TOKEN_TTL_SECONDS = 86_400; // 24h; persisted expiry matches reported expires_in and CLI validation bounds
const MAX_OAUTH_BODY_BYTES = 16 * 1024;
// Resource indicators can only name one of three short paths on this Hub.
const MAX_RESOURCE_LENGTH = 2048;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_ENCODED_REDIRECT_URI_BYTES = 2048;
const MAX_CLIENT_ID_BYTES = 8192;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
  const bytes = await readBodyLimited(req, maxBytes);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/**
 * Scans a valid JSON object string (RFC 8259) and returns any top-level member names that appear
 * more than once (including escaped equivalents like `\u0063ode` vs `code`), before `JSON.parse`
 * collapses duplicates to the last occurrence.
 */
function findDuplicateTopLevelJsonKeys(raw: string): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let i = 0;
  const n = raw.length;
  const skipWs = () => {
    while (i < n && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) i++;
  };
  const readString = (): string | null => {
    if (raw[i] !== '"') return null;
    const start = i;
    i++;
    while (i < n) {
      const ch = raw[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return JSON.parse(raw.slice(start, i)) as string;
      }
      i++;
    }
    return null;
  };
  const skipValue = () => {
    skipWs();
    if (i >= n) return;
    const ch = raw[i];
    if (ch === '"') {
      readString();
      return;
    }
    if (ch === "{" || ch === "[") {
      const stack = [ch === "{" ? "}" : "]"];
      i++;
      while (i < n && stack.length > 0) {
        const c = raw[i];
        if (c === '"') {
          readString();
          continue;
        }
        if (c === "{") stack.push("}");
        else if (c === "[") stack.push("]");
        else if (c === stack[stack.length - 1]) stack.pop();
        i++;
      }
      return;
    }
    while (i < n && raw[i] !== "," && raw[i] !== "}" && raw[i] !== "]" && !/\s/.test(raw[i] as string)) {
      i++;
    }
  };

  skipWs();
  if (raw[i] !== "{") return duplicates;
  i++;
  while (i < n) {
    skipWs();
    if (raw[i] === "}") break;
    const key = readString();
    if (key === null) break;
    if (seen.has(key)) duplicates.add(key);
    else seen.add(key);
    skipWs();
    if (raw[i] !== ":") break;
    i++;
    skipValue();
    skipWs();
    if (raw[i] === ",") {
      i++;
      continue;
    }
    break;
  }
  return duplicates;
}

const DEFAULT_SCOPES: Scope[] = ["read", "comment", "publish", "share"];

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function encodedUriByteLength(raw: string): number | null {
  if (LONE_SURROGATE_RE.test(raw)) return null;
  try {
    return Buffer.byteLength(encodeURIComponent(raw), "utf8");
  } catch {
    return null;
  }
}

function isAllowedRedirectUri(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_REDIRECT_URI_LENGTH) return false;
  if (LONE_SURROGATE_RE.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") {
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
  }
  return false;
}

/** Parses OAuth `scope`. Defaults only on omission; rejects explicitly empty or unknown scopes. */
function parseScopes(raw: string | undefined): Scope[] | null {
  if (raw === undefined) return [...DEFAULT_SCOPES];
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const out: Scope[] = [];
  for (const part of trimmed.split(/\s+/)) {
    if (!(SCOPES as readonly string[]).includes(part)) return null;
    if (!out.includes(part as Scope)) out.push(part as Scope);
  }
  return out.length > 0 ? out : null;
}

function resolveOAuthResource(
  raw: string | undefined,
  appOrigin: string,
): { ok: true; resource: TokenResource | null } | { ok: false } {
  if (raw === undefined) return { ok: true, resource: null };
  if (raw.length > MAX_RESOURCE_LENGTH) return { ok: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false };
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "/") end--;
  const normalized = trimmed.slice(0, end);
  if (normalized === `${appOrigin}/mcp`) return { ok: true, resource: "mcp" };
  if (normalized === `${appOrigin}/api/cli` || normalized === `${appOrigin}/api/cli/me`) {
    return { ok: true, resource: "cli" };
  }
  return { ok: false };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function consentHtml(opts: {
  brandName: string;
  userEmail: string;
  clientName: string;
  redirectOrigin: string;
  resource: TokenResource | null;
  scopes: Scope[];
  csrfToken: string;
}): string {
  const scopeList = opts.scopes.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join("");
  const targetNote = opts.resource
    ? ` for <code>${escapeHtml(opts.resource === "cli" ? "/api/cli" : "/mcp")}</code>`
    : " for <code>/mcp</code> (or the specific API surface requested at token exchange)";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="same-origin">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Authorize ${escapeHtml(opts.clientName)} — ${escapeHtml(opts.brandName)}</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#f8f9fa;color:#111;margin:0;padding:48px 16px}
    .card{max-width:440px;margin:0 auto;background:#fff;border:1px solid #e1e4e8;border-radius:12px;padding:28px;box-shadow:0 4px 16px rgba(0,0,0,.06)}
    h1{font-size:20px;margin:0 0 8px}
    p{font-size:14px;color:#4b5563;line-height:1.5;margin:0 0 16px}
    .who{font-size:13px;background:#f3f4f6;padding:8px 12px;border-radius:6px;margin-bottom:12px}
    .meta{font-size:12px;color:#4b5563;margin:0 0 16px}
    ul{margin:0 0 20px;padding-left:20px;font-size:14px;line-height:1.6}
    .actions{display:flex;gap:10px}
    button{flex:1;padding:10px 16px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid transparent}
    .approve{background:#111;color:#fff}
    .deny{background:#fff;color:#374151;border-color:#d1d5db}
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize ${escapeHtml(opts.clientName)}</h1>
    <p><strong>${escapeHtml(opts.clientName)}</strong> (unverified self-asserted name) is requesting delegated access to <strong>${escapeHtml(opts.brandName)}</strong>${targetNote} on your behalf.</p>
    <p class="meta">Callback destination: <code>${escapeHtml(opts.redirectOrigin)}</code></p>
    <div class="who">Signed in as <strong>${escapeHtml(opts.userEmail)}</strong></div>
    <p>Requested permissions:</p>
    <ul>${scopeList}</ul>
    <form method="POST" action="/oauth/authorize" class="actions">
      <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}">
      <button type="submit" name="decision" value="deny" class="deny">Deny</button>
      <button type="submit" name="decision" value="approve" class="approve">Approve</button>
    </form>
  </div>
</body>
</html>`;
}

export interface OAuthBrokerOptions {
  config: Config;
  db: Db;
  secrets: OidcSecrets;
}

export function oauthBrokerRoutes(opts: OAuthBrokerOptions): Hono {
  const app = new Hono();
  const { config, db, secrets } = opts;

  async function agentTokensEnabled(orgId: string): Promise<boolean> {
    const overrides = await getOrgFeatureOverrides(db, orgId);
    return resolveFeatureFlags(config.features, overrides).agent_tokens;
  }

  async function resolveHumanFromBrowser(
    c: Context,
  ): Promise<{ userId: string; orgId: string; email: string; sessionGeneration: number } | null> {
    if (config.authMode === "oidc") {
      const session = verifySessionCookie(secrets.sessionSecret, getCookie(c, sessionCookieName(config)));
      if (!session) return null;
      const org = await ensureOrg(db, { name: config.orgName });
      if (session.orgId !== org.id) return null;
      const expectedIssuer = activeOidcIssuer(config);
      const user = await findUserById(db, org.id, session.userId);
      if (
        !user?.signedInAt ||
        !expectedIssuer ||
        session.iss !== expectedIssuer ||
        user.oidcIssuer !== expectedIssuer ||
        !user.oidcSub ||
        (session.gen ?? 0) !== user.sessionGeneration ||
        !emailDomainAllowed(user.email, config.allowedEmailDomains)
      ) {
        return null;
      }
      return {
        userId: user.id,
        orgId: org.id,
        email: user.email,
        sessionGeneration: user.sessionGeneration,
      };
    }
    let email: string | null = null;
    if (config.authMode === "dev") {
      email = c.req.header("x-dev-user") ?? getCookie(c, DEV_COOKIE) ?? null;
    }
    if (!email || !emailDomainAllowed(email, config.allowedEmailDomains)) return null;
    const org = await ensureOrg(db, { name: config.orgName });
    const { user } = await signInUser(db, { orgId: org.id, email });
    return {
      userId: user.id,
      orgId: org.id,
      email: user.email,
      sessionGeneration: user.sessionGeneration,
    };
  }

  const protectedResource = (resourcePath: string) => (c: Context) => {
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Cache-Control", "public, max-age=300");
    return c.json({
      resource: `${config.appOrigin}${resourcePath}`,
      authorization_servers: [config.appOrigin],
      bearer_methods_supported: ["header"],
      scopes_supported: [...SCOPES],
    });
  };

  app.get("/.well-known/oauth-protected-resource", protectedResource("/mcp"));
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource("/mcp"));
  app.get("/.well-known/oauth-protected-resource/api/cli", protectedResource("/api/cli"));
  app.get("/.well-known/oauth-protected-resource/api/cli/me", protectedResource("/api/cli"));

  app.get("/.well-known/oauth-authorization-server", (c) => {
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Cache-Control", "public, max-age=300");
    return c.json({
      issuer: config.appOrigin,
      authorization_endpoint: `${config.appOrigin}/oauth/authorize`,
      token_endpoint: `${config.appOrigin}/oauth/token`,
      registration_endpoint: `${config.appOrigin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...SCOPES],
    });
  });

  app.post("/oauth/register", async (c) => {
    c.header("Cache-Control", "no-store");
    const org = await ensureOrg(db, { name: config.orgName });
    if (!(await agentTokensEnabled(org.id))) {
      return c.json(
        { error: "access_denied", error_description: "agent tokens are disabled for this organization" },
        403,
      );
    }
    let parsed: unknown;
    try {
      const raw = await readBoundedText(c.req.raw, MAX_OAUTH_BODY_BYTES);
      parsed = JSON.parse(raw);
    } catch {
      return c.json(
        { error: "invalid_client_metadata", error_description: "expected bounded JSON body" },
        400,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "invalid_client_metadata", error_description: "expected JSON object" }, 400);
    }
    const body = parsed as Record<string, unknown>;
    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must be a non-empty list of up to 10 URIs",
        },
        400,
      );
    }
    const redirectUris: string[] = [];
    for (const item of rawUris) {
      const encodedLen = typeof item === "string" ? encodedUriByteLength(item) : null;
      if (
        typeof item !== "string" ||
        encodedLen === null ||
        !isAllowedRedirectUri(item) ||
        encodedLen > MAX_ENCODED_REDIRECT_URI_BYTES
      ) {
        return c.json(
          {
            error: "invalid_redirect_uri",
            error_description: "redirect_uri must be a bounded https:// or loopback http:// URI",
          },
          400,
        );
      }
      if (!redirectUris.includes(item)) redirectUris.push(item);
    }
    const rawName = typeof body.client_name === "string" ? body.client_name.trim() : "";
    const clientName = rawName ? rawName.slice(0, 80) : "OAuth Client";

    const reg: RegisteredClient = {
      name: clientName,
      redirect_uris: redirectUris,
      iat: Math.floor(Date.now() / 1000),
    };
    const clientId = `ahc.${signHmacPayload(secrets.sessionSecret, "ah:oauth_client", reg)}`;
    if (Buffer.byteLength(clientId, "utf8") > MAX_CLIENT_ID_BYTES) {
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description: "combined redirect_uris exceed maximum client registration size",
        },
        400,
      );
    }
    return c.json(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      },
      201,
    );
  });

  function decodeClient(clientId: string | undefined): RegisteredClient | null {
    if (!clientId?.startsWith("ahc.")) return null;
    const reg = verifyHmacPayload<RegisteredClient>(
      secrets.sessionSecret,
      "ah:oauth_client",
      clientId.slice(4),
    );
    if (!reg || !Array.isArray(reg.redirect_uris) || reg.redirect_uris.length === 0) return null;
    return reg;
  }

  app.get("/oauth/authorize", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    c.header("X-Frame-Options", "DENY");

    const AUTHORIZE_SINGLETON_PARAMS = [
      "client_id",
      "redirect_uri",
      "response_type",
      "code_challenge",
      "code_challenge_method",
      "state",
    ] as const;
    for (const key of AUTHORIZE_SINGLETON_PARAMS) {
      const vals = c.req.queries(key);
      if (vals && vals.length > 1) {
        return c.json(
          { error: "invalid_request", error_description: `multiple ${key} parameters are not supported` },
          400,
        );
      }
    }
    const clientId = c.req.query("client_id");
    const redirectUri = c.req.query("redirect_uri");
    const responseType = c.req.query("response_type");
    const codeChallenge = c.req.query("code_challenge");
    const codeChallengeMethod = c.req.query("code_challenge_method");
    const state = c.req.query("state") ?? "";
    const scopeValues = c.req.queries("scope");
    if (scopeValues && scopeValues.length > 1) {
      return c.json(
        { error: "invalid_scope", error_description: "multiple scope parameters are not supported" },
        400,
      );
    }
    const resourceValues = c.req.queries("resource");
    if (resourceValues && resourceValues.length > 1) {
      return c.json(
        { error: "invalid_target", error_description: "multiple resource parameters are not supported" },
        400,
      );
    }
    const scopes = parseScopes(scopeValues?.[0]);

    const client = decodeClient(clientId);
    if (!client || !redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return c.json(
        { error: "invalid_request", error_description: "unknown client_id or redirect_uri" },
        400,
      );
    }
    if (responseType !== "code") {
      return c.json(
        { error: "unsupported_response_type", error_description: "only response_type=code is supported" },
        400,
      );
    }
    if (!codeChallenge || !PKCE_CHALLENGE_RE.test(codeChallenge) || codeChallengeMethod !== "S256") {
      return c.json(
        {
          error: "invalid_request",
          error_description:
            "PKCE with 43-char base64url code_challenge and code_challenge_method=S256 is required",
        },
        400,
      );
    }
    if (!scopes) {
      return c.json(
        { error: "invalid_scope", error_description: "one or more requested scopes are unknown" },
        400,
      );
    }
    const resourceRes = resolveOAuthResource(resourceValues?.[0], config.appOrigin);
    if (!resourceRes.ok) {
      return c.json({ error: "invalid_target", error_description: "unknown OAuth resource indicator" }, 400);
    }

    const human = await resolveHumanFromBrowser(c);
    if (!human) {
      if (config.authMode === "oidc") {
        const reqUrl = new URL(c.req.url);
        const next = `${reqUrl.pathname}${reqUrl.search}`;
        return c.redirect(`/auth/login?next=${encodeURIComponent(next)}`, 302);
      }
      return c.html(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in required</title></head><body><p>Please <a href="/">sign in</a> first, then retry authorizing this client.</p></body></html>`,
        401,
      );
    }
    if (!(await agentTokensEnabled(human.orgId))) {
      return c.json(
        { error: "access_denied", error_description: "agent tokens are disabled for this organization" },
        403,
      );
    }
    if (scopes.includes("audit") && !isOrgAdmin(config, human.email)) {
      return c.json(
        {
          error: "access_denied",
          error_description: "only organisation administrators can authorize the audit scope",
        },
        403,
      );
    }

    const consent: ConsentPayload = {
      userId: human.userId,
      orgId: human.orgId,
      clientIdHash: sha256Hex(clientId as string),
      clientName: client.name,
      redirectUri,
      codeChallenge,
      state,
      scopes,
      resource: resourceRes.resource,
      oidcIssuer: activeOidcIssuer(config),
      sessionGen: human.sessionGeneration,
      exp: Math.floor(Date.now() / 1000) + CONSENT_TTL_SECONDS,
    };
    const csrfToken = signHmacPayload(secrets.sessionSecret, "ah:oauth_consent", consent);
    // Chromium checks the redirect after form submission too. Use only the registered
    // callback selected above, with the same origin shown to the person giving consent.
    const redirectOrigin = new URL(redirectUri).origin;
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${redirectOrigin}`,
    );
    return c.html(
      consentHtml({
        brandName: config.brandName,
        userEmail: human.email,
        clientName: client.name,
        redirectOrigin,
        resource: resourceRes.resource,
        scopes,
        csrfToken,
      }),
    );
  });

  app.post("/oauth/authorize", async (c) => {
    c.header("Cache-Control", "no-store");
    const origin = c.req.header("origin");
    if (origin && origin !== config.appOrigin) {
      return c.json({ error: "access_denied", error_description: "cross-site form submission refused" }, 403);
    }
    const human = await resolveHumanFromBrowser(c);
    if (!human) {
      return c.json({ error: "access_denied", error_description: "not signed in" }, 401);
    }
    if (!(await agentTokensEnabled(human.orgId))) {
      return c.json(
        { error: "access_denied", error_description: "agent tokens are disabled for this organization" },
        403,
      );
    }
    let rawForm: string;
    try {
      rawForm = await readBoundedText(c.req.raw, MAX_OAUTH_BODY_BYTES);
    } catch {
      return c.json(
        { error: "invalid_request", error_description: "authorization form body too large" },
        400,
      );
    }
    const sp = new URLSearchParams(rawForm);
    for (const key of ["csrf_token", "decision"] as const) {
      if (sp.getAll(key).length > 1) {
        return c.json(
          { error: "invalid_request", error_description: `multiple ${key} parameters are not supported` },
          400,
        );
      }
    }
    const csrfToken = sp.get("csrf_token") ?? undefined;
    const decision = sp.get("decision") ?? "deny";

    const consent = verifyHmacPayload<ConsentPayload>(secrets.sessionSecret, "ah:oauth_consent", csrfToken);
    const expectedIssuer = activeOidcIssuer(config);
    const consentIssuerValid =
      config.authMode !== "oidc"
        ? consent?.oidcIssuer === null || consent?.oidcIssuer === undefined
        : typeof consent?.oidcIssuer === "string" &&
          expectedIssuer !== null &&
          consent.oidcIssuer === expectedIssuer;
    if (
      !consent ||
      consent.exp <= Math.floor(Date.now() / 1000) ||
      consent.userId !== human.userId ||
      consent.orgId !== human.orgId ||
      consent.sessionGen !== human.sessionGeneration ||
      !consentIssuerValid
    ) {
      return c.json(
        { error: "invalid_request", error_description: "invalid or expired authorization request" },
        400,
      );
    }

    const target = new URL(consent.redirectUri);
    if (decision !== "approve") {
      target.searchParams.set("error", "access_denied");
      if (consent.state) target.searchParams.set("state", consent.state);
      return c.redirect(target.toString(), 302);
    }
    if (consent.scopes.includes("audit") && !isOrgAdmin(config, human.email)) {
      return c.json(
        {
          error: "access_denied",
          error_description: "only organisation administrators can authorize the audit scope",
        },
        403,
      );
    }

    const codePayload: AuthCodePayload = {
      jti: randomBytes(16).toString("base64url"),
      issuer: config.appOrigin,
      userId: consent.userId,
      orgId: consent.orgId,
      clientIdHash: consent.clientIdHash,
      clientName: consent.clientName,
      redirectUri: consent.redirectUri,
      codeChallenge: consent.codeChallenge,
      scopes: consent.scopes,
      resource: consent.resource ?? null,
      oidcIssuer: activeOidcIssuer(config),
      sessionGen: human.sessionGeneration,
      exp: Math.floor(Date.now() / 1000) + AUTH_CODE_TTL_SECONDS,
    };
    // Purpose versioned to v3 so authorization codes carry compact SHA-256 client_id hashes
    // instead of duplicating multi-kilobyte registered client_id payloads on /oauth/token.
    const code = `ahcode.${signHmacPayload(secrets.sessionSecret, "ah:oauth_code_v3", codePayload)}`;
    const codeHash = createHash("sha256")
      .update(`${codePayload.issuer}\0${codePayload.jti}`, "utf8")
      .digest("hex");
    await issueOAuthAuthorizationCode(db, {
      codeHash,
      orgId: codePayload.orgId,
      codeExpiresAt: new Date(codePayload.exp * 1000),
    });
    target.searchParams.set("code", code);
    if (consent.state) target.searchParams.set("state", consent.state);
    return c.redirect(target.toString(), 302);
  });

  app.post("/oauth/token", async (c) => {
    c.header("Cache-Control", "no-store");
    const params: Record<string, string> = {};
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    let rawBody: string;
    try {
      rawBody = await readBoundedText(c.req.raw, MAX_OAUTH_BODY_BYTES);
    } catch {
      return c.json({ error: "invalid_request", error_description: "token request body too large" }, 400);
    }
    const TOKEN_SINGLETON_PARAMS = [
      "grant_type",
      "code",
      "code_verifier",
      "client_id",
      "redirect_uri",
      "refresh_token",
      "client_secret",
    ] as const;

    if (ct.includes("application/json")) {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ error: "invalid_request", error_description: "expected JSON object" }, 400);
        }
        const duplicateKeys = findDuplicateTopLevelJsonKeys(rawBody);
        if (duplicateKeys.has("resource")) {
          return c.json(
            { error: "invalid_target", error_description: "multiple resource parameters are not supported" },
            400,
          );
        }
        if (duplicateKeys.has("scope")) {
          return c.json(
            { error: "invalid_scope", error_description: "multiple scope parameters are not supported" },
            400,
          );
        }
        for (const key of TOKEN_SINGLETON_PARAMS) {
          if (duplicateKeys.has(key)) {
            return c.json(
              { error: "invalid_request", error_description: `multiple ${key} parameters are not supported` },
              400,
            );
          }
        }
        const obj = parsed as Record<string, unknown>;
        if ("resource" in obj && typeof obj.resource !== "string") {
          return c.json(
            { error: "invalid_target", error_description: "resource must be a single string URI" },
            400,
          );
        }
        if ("scope" in obj && typeof obj.scope !== "string") {
          return c.json({ error: "invalid_scope", error_description: "scope must be a single string" }, 400);
        }
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === "string") {
            params[k] = v;
          } else if (
            k === "grant_type" ||
            k === "code" ||
            k === "code_verifier" ||
            k === "client_id" ||
            k === "redirect_uri" ||
            k === "refresh_token" ||
            k === "client_secret"
          ) {
            return c.json({ error: "invalid_request", error_description: `${k} must be a string` }, 400);
          }
        }
      } catch {
        return c.json({ error: "invalid_request", error_description: "malformed JSON body" }, 400);
      }
    } else {
      const sp = new URLSearchParams(rawBody);
      if (sp.getAll("resource").length > 1) {
        return c.json(
          { error: "invalid_target", error_description: "multiple resource parameters are not supported" },
          400,
        );
      }
      if (sp.getAll("scope").length > 1) {
        return c.json(
          { error: "invalid_scope", error_description: "multiple scope parameters are not supported" },
          400,
        );
      }
      for (const key of TOKEN_SINGLETON_PARAMS) {
        if (sp.getAll(key).length > 1) {
          return c.json(
            { error: "invalid_request", error_description: `multiple ${key} parameters are not supported` },
            400,
          );
        }
      }
      for (const [k, v] of sp.entries()) params[k] = v;
    }

    if (params.grant_type !== "authorization_code") {
      return c.json(
        { error: "unsupported_grant_type", error_description: "only authorization_code is supported" },
        400,
      );
    }
    const rawCode = params.code;
    const codeVerifier = params.code_verifier;
    const clientId = params.client_id;
    const redirectUri = params.redirect_uri;

    if (!rawCode?.startsWith("ahcode.") || !codeVerifier || !clientId || !redirectUri) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "code, code_verifier, client_id, and redirect_uri are required",
        },
        400,
      );
    }
    if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
      return c.json(
        { error: "invalid_request", error_description: "code_verifier does not satisfy RFC 7636" },
        400,
      );
    }

    const payload = verifyHmacPayload<AuthCodePayload>(
      secrets.sessionSecret,
      "ah:oauth_code_v3",
      rawCode.slice(7),
    );
    if (
      !payload ||
      typeof payload.jti !== "string" ||
      !payload.jti ||
      payload.issuer !== config.appOrigin ||
      typeof payload.clientIdHash !== "string" ||
      payload.clientIdHash.length !== 64 ||
      typeof payload.exp !== "number"
    ) {
      return c.json(
        { error: "invalid_grant", error_description: "authorization code is invalid or expired" },
        400,
      );
    }
    const presentedClientIdHash = Buffer.from(sha256Hex(clientId), "utf8");
    const expectedClientIdHash = Buffer.from(payload.clientIdHash, "utf8");
    if (
      presentedClientIdHash.length !== expectedClientIdHash.length ||
      !timingSafeEqual(presentedClientIdHash, expectedClientIdHash) ||
      payload.redirectUri !== redirectUri
    ) {
      return c.json({ error: "invalid_grant", error_description: "client_id or redirect_uri mismatch" }, 400);
    }
    let resolvedResource: TokenResource | null = payload.resource ?? null;
    if (params.resource !== undefined) {
      const reqRes = resolveOAuthResource(params.resource, config.appOrigin);
      if (!reqRes.ok || (payload.resource !== null && reqRes.resource !== payload.resource)) {
        return c.json({ error: "invalid_target", error_description: "resource mismatch" }, 400);
      }
      resolvedResource = reqRes.resource;
    }
    // Every OAuth-broker grant is bound to a single protected resource; default to `/mcp`
    // when neither authorization nor token exchange specified RFC 8707 `resource`.
    const finalResource: TokenResource = resolvedResource ?? "mcp";

    const computed = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
    const a = Buffer.from(computed, "utf8");
    const b = Buffer.from(payload.codeChallenge, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return c.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
    }

    const configuredOrg = await ensureOrg(db, { name: config.orgName });
    if (payload.orgId !== configuredOrg.id) {
      return c.json(
        {
          error: "invalid_grant",
          error_description: "authorization code belongs to a different organization",
        },
        400,
      );
    }

    if (!(await agentTokensEnabled(configuredOrg.id))) {
      return c.json(
        { error: "access_denied", error_description: "agent tokens are disabled for this organization" },
        403,
      );
    }

    const expectedOidcIssuer = activeOidcIssuer(config);
    if ((payload.oidcIssuer ?? null) !== expectedOidcIssuer) {
      return c.json(
        {
          error: "invalid_grant",
          error_description: "authorization code was issued under a different auth mode",
        },
        400,
      );
    }
    const codeHash = createHash("sha256").update(`${payload.issuer}\0${payload.jti}`, "utf8").digest("hex");
    const expiresAt = new Date(Date.now() + TOKEN_TTL_SECONDS * 1000);
    let created: Awaited<ReturnType<typeof redeemOAuthAuthorizationCode>>;
    try {
      created = await redeemOAuthAuthorizationCode(db, {
        codeHash,
        codeExpiresAt: new Date(payload.exp * 1000),
        user: { kind: "user", userId: payload.userId },
        expectedOrgId: configuredOrg.id,
        expectedSessionGen: payload.sessionGen,
        isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
        isAdminAllowed: (e) => isOrgAdmin(config, e),
        requireAgentTokensEnabled: { defaults: config.features },
        input: {
          name: payload.clientName,
          kind: "delegated",
          scopes: payload.scopes,
          resource: finalResource,
          issuedOidcIssuer: expectedOidcIssuer,
          expiresAt,
        },
      });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.json(
          { error: "access_denied", error_description: "agent tokens are disabled for this organization" },
          403,
        );
      }
      throw err;
    }
    if (!created) {
      return c.json(
        { error: "invalid_grant", error_description: "authorization code is expired or already used" },
        400,
      );
    }

    return c.json({
      access_token: created.rawToken,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_SECONDS,
      scope: created.scopes.join(" "),
    });
  });

  return app;
}
