// Authentication: every request except GET /healthz (and explicitly public routes) goes
// through `authenticate`, which produces a core Principal:
//   a. AUTH_MODE=cloudflare-access: ALWAYS verifies the Cloudflare-provided JWT in the
//      `Cf-Access-Jwt-Assertion` header against the team JWKS (never the CF_Authorization cookie,
//      never Hub bearer tokens); email domain must be allowed.
//        - `/mcp` requires MCP_CF_ACCESS_AUD (delegated MCP agent, no browser cookie).
//        - `/api/cli/*` requires CLI_CF_ACCESS_AUD (delegated CLI agent, no browser cookie/Origin).
//        - all other routes require CF_ACCESS_AUD (human browser session).
//   b. AUTH_MODE=dev (refused at startup in production; completely ignored in Access mode):
//        - `/mcp` and `/api/cli/*` accept `X-Dev-Agent: <email>` (optional `X-Dev-Agent-Scopes`).
//        - all other routes accept `X-Dev-User: <email>`, else the `ah_dev_user` cookie set by
//          POST /api/dev/session; same domain rule. A refused cookie is cleared.
//   c. Browser sessions changing state must send Origin == APP_ORIGIN and X-Hub-Request: 1.

import {
  type AgentPrincipal,
  type Db,
  type DirectoryUser,
  ensureOrg,
  findUserById,
  getOrgFeatureOverrides,
  resolveAccessAgent,
  resolveAgentToken,
  resolveFeatureFlags,
  SCOPES,
  type Scope,
  signInUser,
  type UserPrincipal,
} from "@artifact-hub/core";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { mediaTypeOf } from "./body.js";
import type { Config } from "./config.js";
import { HttpError, toErrorResponse, unauthenticated } from "./errors.js";
import {
  activeOidcIssuer,
  legacySessionCookieName,
  type OidcSecrets,
  sessionCookieName,
  verifySessionCookie,
} from "./oidc.js";

export type AuthContext =
  | { via: "agent"; principal: AgentPrincipal }
  | { via: "access" | "oidc" | "dev"; principal: UserPrincipal; user: DirectoryUser; orgId: string };

export type AuthEnv = { Variables: { auth: AuthContext } };

/** Recheck the current deployment policy on login, sessions, delegated tokens and grant changes. */
export function accountEmailAllowed(
  email: string,
  config: Pick<Config, "allowedEmailDomains" | "managedFly">,
): boolean {
  const normalized = email.trim().toLowerCase();
  const allowed = config.allowedEmailDomains;
  if (config.managedFly && !config.managedFly.allowedEmails.includes(normalized)) return false;
  const at = normalized.indexOf("@");
  if (at <= 0 || at !== normalized.lastIndexOf("@") || /\s/.test(normalized)) return false;
  const domain = normalized.slice(at + 1);
  if (!domain.includes(".")) return false;
  if (allowed.includes("*")) return true;
  return allowed.some((d) => d.toLowerCase() === domain);
}

export interface AuthOptions {
  config: Config;
  db: Db;
  /** Session secret for verifying signed browser session cookies in AUTH_MODE=oidc. */
  oidcSecrets?: OidcSecrets;
  /** Overrides the remote JWKS (tests). Default: `${CF_ACCESS_ISSUER}/cdn-cgi/access/certs`. */
  accessKeys?: JWTVerifyGetKey;
  /** Minimum time between JWKS refetches triggered by an unknown kid (default 30 s). */
  jwksCooldownMs?: number;
  /** Receives a short reason code for each refused credential. Never the credential. */
  onDenied?: (reason: string) => void;
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** The dev-mode browser sign-in cookie (AUTH_MODE=dev only). Its value is the email. */
export const DEV_COOKIE = "ah_dev_user";

function devCookieOptions(config: Config) {
  // No Domain attribute: host-only, so it never reaches the content origins.
  return {
    path: "/",
    httpOnly: true,
    sameSite: "Lax" as const,
    secure: config.appOrigin.startsWith("https://"),
  };
}

export function setDevCookie(c: Context, config: Config, email: string): void {
  setCookie(c, DEV_COOKIE, email, devCookieOptions(config));
}

export function clearDevCookie(c: Context, config: Config): void {
  deleteCookie(c, DEV_COOKIE, devCookieOptions(config));
}

/**
 * The cross-site check (c) for a browser request that changes state: Origin must equal
 * APP_ORIGIN and X-Hub-Request must be 1. Also used explicitly by the pre-authentication
 * dev sign-in routes.
 */
export function assertSameSiteRequest(c: Context, config: Config): void {
  if (c.req.header("origin") !== config.appOrigin || c.req.header("x-hub-request") !== "1") {
    throw new HttpError(403, "forbidden", "cross-site request refused");
  }
}

export function jwksUrl(issuer: string): URL {
  return new URL("/cdn-cgi/access/certs", issuer);
}

export interface Authenticator {
  /** The middleware: sets `auth` or refuses with 401/403. */
  middleware: MiddlewareHandler<AuthEnv>;
  /**
   * Dev mode only: signs a person in by email (domain rule applied), as the X-Dev-User
   * header would. Used by POST /api/dev/session. Throws 401 for a refused address.
   */
  devSignIn(email: string): Promise<AuthContext & { via: "dev" }>;
}

export function createAuthenticate(opts: AuthOptions): MiddlewareHandler<AuthEnv> {
  return createAuthenticator(opts).middleware;
}

function parseDevScopes(raw: string | undefined): readonly Scope[] | null {
  if (raw === undefined) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];
  const out: Scope[] = [];
  for (const p of parts) {
    if (!(SCOPES as readonly string[]).includes(p)) return [];
    if (!out.includes(p as Scope)) out.push(p as Scope);
  }
  return out;
}

export function createAuthenticator(opts: AuthOptions): Authenticator {
  const { config, db } = opts;
  const appHost = new URL(config.appOrigin).host.toLowerCase();
  const denied = (reason: string) => {
    opts.onDenied?.(reason);
    return unauthenticated();
  };

  let keys: JWTVerifyGetKey | null = null;
  if (config.authMode === "cloudflare-access") {
    if (!config.cfAccessIssuer || !config.cfAccessAud)
      throw new Error("Access issuer and audience are required");
    keys =
      opts.accessKeys ??
      createRemoteJWKSet(jwksUrl(config.cfAccessIssuer), {
        cooldownDuration: opts.jwksCooldownMs ?? 30_000,
        cacheMaxAge: 10 * 60_000,
        timeoutDuration: 5_000,
      });
  }

  let orgPromise: Promise<string> | null = null;
  const orgId = () => {
    orgPromise ??= ensureOrg(db, { name: config.orgName }).then(
      (o) => o.id,
      (err) => {
        orgPromise = null;
        throw err;
      },
    );
    return orgPromise;
  };

  async function sessionFromEmail<V extends "access" | "oidc" | "dev">(
    email: string,
    via: V,
  ): Promise<AuthContext & { via: V }> {
    if (!accountEmailAllowed(email, config)) throw denied(`${via}:email_domain`);
    const org = await orgId();
    const { user } = await signInUser(db, { orgId: org, email });
    return { via, principal: { kind: "user", userId: user.id }, user, orgId: org };
  }

  function extractBearerToken(authorization: string | undefined): string | null {
    if (!authorization) return null;
    const match = /^Bearer +(\S+)$/i.exec(authorization.trim());
    return match?.[1] ?? null;
  }

  function agentUnauthorized(c: Context, reason: string, isCli: boolean): Response {
    opts.onDenied?.(reason);
    const metaPath = isCli
      ? "/.well-known/oauth-protected-resource/api/cli"
      : "/.well-known/oauth-protected-resource/mcp";
    const { status, body } = toErrorResponse(unauthenticated());
    c.header("WWW-Authenticate", `Bearer resource_metadata="${config.appOrigin}${metaPath}"`);
    return c.json(body, status);
  }

  async function verifyAccess(token: string, audience: string | null): Promise<string> {
    if (!keys || !config.cfAccessIssuer || !audience) throw denied("access:not_configured");
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: config.cfAccessIssuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "aud", "iss"],
      }));
    } catch (err) {
      throw denied(`access:${(err as { code?: string }).code ?? "invalid"}`);
    }
    // Access service tokens carry no email: they are not people.
    if (typeof payload.email !== "string" || payload.email.length === 0) throw denied("access:no_email");
    return payload.email;
  }

  const middleware: MiddlewareHandler<AuthEnv> = async (c, next) => {
    let auth: AuthContext;
    const authorization = c.req.header("authorization");
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    const cli = c.req.path.startsWith("/api/cli/");
    const mcp = c.req.path === "/mcp";
    const mcpSubpath = c.req.path.startsWith("/mcp/");

    if (config.authMode === "cloudflare-access") {
      if (host !== appHost) throw denied("access:wrong_host");
      if (mcp || cli) {
        // Cloudflare Access Managed OAuth may forward the OAuth bearer or only its signed assertion.
        // Exclude ambient browser credentials and reject any non-OAuth Authorization header.
        if (authorization !== undefined && !/^Bearer +oauth:\S+$/i.test(authorization)) {
          throw denied("agent_access:invalid_authorization");
        }
        if (getCookie(c, "CF_Authorization") !== undefined) throw denied("agent_access:browser_cookie");
        const audience = cli ? config.cliCfAccessAud : config.mcpCfAccessAud;
        const assertion = c.req.header("cf-access-jwt-assertion");
        if (!audience || !assertion) {
          throw denied(cli ? "cli_access:missing_credential" : "mcp:missing_credential");
        }
        const origin = c.req.header("origin");
        if (cli && (origin !== undefined || c.req.header("sec-fetch-site") !== undefined)) {
          throw denied("cli_access:browser_request");
        }
        if (!cli && origin !== undefined && origin !== config.appOrigin) {
          throw new HttpError(403, "forbidden", "cross-origin MCP request refused");
        }
        if (!cli && c.req.method === "POST" && mediaTypeOf(c.req.raw) !== "application/json") {
          throw new HttpError(415, "unsupported_media_type", "expected application/json");
        }
        const email = await verifyAccess(assertion, audience);
        const session = await sessionFromEmail(email, "access");
        auth = {
          via: "agent",
          principal: await resolveAccessAgent(db, session.orgId, session.user.id, cli ? "cli" : "mcp"),
        };
      } else if (mcpSubpath) {
        const org = await orgId();
        const effective = resolveFeatureFlags(config.features, await getOrgFeatureOverrides(db, org));
        if (effective.agent_tokens) {
          return agentUnauthorized(c, "mcp:missing_credential", false);
        }
        throw denied("mcp:missing_credential");
      } else {
        if (authorization !== undefined) throw denied("bearer:unsupported");
        // Always verify the Cloudflare-provided JWT assertion header (never cookie fallback).
        const token = c.req.header("cf-access-jwt-assertion");
        if (!token) throw denied("access:missing");
        auth = await sessionFromEmail(await verifyAccess(token, config.cfAccessAud), "access");
        if (!SAFE_METHODS.has(c.req.method)) assertSameSiteRequest(c, config);
      }
    } else if (config.authMode === "oidc") {
      if (host !== appHost) throw denied("oidc:wrong_host");
      if (mcp || cli) {
        if (
          getCookie(c, sessionCookieName(config)) !== undefined ||
          getCookie(c, legacySessionCookieName(config)) !== undefined
        ) {
          return agentUnauthorized(c, "agent_oidc:browser_cookie", cli);
        }
        const rawBearer = extractBearerToken(authorization);
        if (!rawBearer) {
          return agentUnauthorized(c, cli ? "cli_oidc:missing_credential" : "mcp:missing_credential", cli);
        }
        const origin = c.req.header("origin");
        if (cli && (origin !== undefined || c.req.header("sec-fetch-site") !== undefined)) {
          return agentUnauthorized(c, "cli_oidc:browser_request", cli);
        }
        if (!cli && origin !== undefined && origin !== config.appOrigin) {
          throw new HttpError(403, "forbidden", "cross-origin MCP request refused");
        }
        if (!cli && c.req.method === "POST" && mediaTypeOf(c.req.raw) !== "application/json") {
          throw new HttpError(415, "unsupported_media_type", "expected application/json");
        }
        const org = await orgId();
        const effective = resolveFeatureFlags(config.features, await getOrgFeatureOverrides(db, org));
        if (!effective.agent_tokens) {
          return agentUnauthorized(c, "agent_oidc:feature_disabled", cli);
        }
        const resolved = await resolveAgentToken(db, rawBearer, {
          expectedOrgId: org,
          expectedResource: cli ? "cli" : "mcp",
          expectedOidcIssuer: activeOidcIssuer(config),
          isEmailAllowed: (e) => accountEmailAllowed(e, config),
        });
        if (!resolved) {
          return agentUnauthorized(c, "agent_oidc:invalid_token", cli);
        }
        auth = { via: "agent", principal: resolved };
      } else if (mcpSubpath) {
        return agentUnauthorized(c, "mcp:missing_credential", false);
      } else {
        if (authorization !== undefined) throw denied("bearer:unsupported");
        const secret = opts.oidcSecrets?.sessionSecret;
        const rawCookie = getCookie(c, sessionCookieName(config));
        if (!secret || !rawCookie) throw denied("oidc:missing");
        const parsed = verifySessionCookie(secret, rawCookie);
        if (!parsed) {
          // Do not emit a cookie-deletion header on API 401s: a delayed response carrying an
          // older cookie must never overwrite a newer recovery cookie established in another tab.
          throw denied("oidc:invalid_session");
        }
        try {
          const org = await orgId();
          if (parsed.orgId !== org) throw denied("oidc:wrong_org");
          const expectedIssuer = activeOidcIssuer(config);
          const user = await findUserById(db, org, parsed.userId);
          if (
            !user?.signedInAt ||
            !expectedIssuer ||
            parsed.iss !== expectedIssuer ||
            user.oidcIssuer !== expectedIssuer ||
            !user.oidcSub ||
            (parsed.gen ?? 0) !== user.sessionGeneration ||
            !accountEmailAllowed(user.email, config)
          ) {
            throw denied("oidc:unknown_user");
          }
          auth = { via: "oidc", principal: { kind: "user", userId: user.id }, user, orgId: org };
        } catch (err) {
          if (!(err instanceof HttpError) || err.status !== 401) throw err;
          const { status, body } = toErrorResponse(err);
          // Never send `Set-Cookie: ... Max-Age=0` on a 401 API rejection: a stale-generation
          // cookie is already invalid server-side, and clearing the shared cookie jar here lets
          // an out-of-order 401 erase a fresh recovery session cookie established in another tab.
          return c.json(body, status);
        }
        if (!SAFE_METHODS.has(c.req.method)) assertSameSiteRequest(c, config);
      }
    } else {
      // AUTH_MODE=dev (refused at startup in production).
      const bearerOnAgentRoute = (mcp || cli) && authorization !== undefined;
      if (!bearerOnAgentRoute && authorization !== undefined) throw denied("bearer:unsupported");
      if (mcp || cli) {
        if (getCookie(c, DEV_COOKIE) !== undefined) throw denied("agent_dev:browser_cookie");
        const rawBearer = bearerOnAgentRoute ? extractBearerToken(authorization) : null;
        const devAgent = bearerOnAgentRoute ? undefined : c.req.header("x-dev-agent");
        if (bearerOnAgentRoute && !rawBearer) {
          return agentUnauthorized(c, "agent_dev:invalid_authorization", cli);
        }
        if (!bearerOnAgentRoute && !devAgent) {
          const org = await orgId();
          const effective = resolveFeatureFlags(config.features, await getOrgFeatureOverrides(db, org));
          if (effective.agent_tokens) {
            return agentUnauthorized(c, cli ? "cli_dev:missing_credential" : "mcp:missing_credential", cli);
          }
          throw denied(cli ? "cli_dev:missing_credential" : "mcp:missing_credential");
        }
        const origin = c.req.header("origin");
        if (cli && (origin !== undefined || c.req.header("sec-fetch-site") !== undefined)) {
          throw denied("cli_dev:browser_request");
        }
        if (!cli && origin !== undefined && origin !== config.appOrigin) {
          throw new HttpError(403, "forbidden", "cross-origin MCP request refused");
        }
        if (!cli && c.req.method === "POST" && mediaTypeOf(c.req.raw) !== "application/json") {
          throw new HttpError(415, "unsupported_media_type", "expected application/json");
        }
        if (bearerOnAgentRoute && rawBearer) {
          const org = await orgId();
          const effective = resolveFeatureFlags(config.features, await getOrgFeatureOverrides(db, org));
          if (!effective.agent_tokens) {
            return agentUnauthorized(c, "agent_dev:feature_disabled", cli);
          }
          const resolved = await resolveAgentToken(db, rawBearer, {
            expectedOrgId: org,
            expectedResource: cli ? "cli" : "mcp",
            isEmailAllowed: (e) => accountEmailAllowed(e, config),
          });
          if (!resolved) return agentUnauthorized(c, "agent_dev:invalid_token", cli);
          auth = { via: "agent", principal: resolved };
        } else {
          const scopes = parseDevScopes(c.req.header("x-dev-agent-scopes"));
          if (scopes !== null && scopes.length === 0) throw denied("agent_dev:invalid_scopes");
          const session = await sessionFromEmail(devAgent as string, "dev");
          const base = await resolveAccessAgent(db, session.orgId, session.user.id, cli ? "cli" : "mcp");
          auth = {
            via: "agent",
            principal: scopes ? { ...base, tokenScopes: scopes } : base,
          };
        }
      } else if (mcpSubpath) {
        const org = await orgId();
        const effective = resolveFeatureFlags(config.features, await getOrgFeatureOverrides(db, org));
        if (effective.agent_tokens) {
          return agentUnauthorized(c, "mcp:missing_credential", false);
        }
        throw denied("mcp:missing_credential");
      } else {
        const header = c.req.header("x-dev-user");
        const cookie = header === undefined ? getCookie(c, DEV_COOKIE) : undefined;
        const email = header ?? cookie;
        if (!email) throw denied("dev:missing");
        try {
          auth = await sessionFromEmail(email, "dev");
        } catch (err) {
          if (cookie === undefined || !(err instanceof HttpError) || err.status !== 401) throw err;
          // A cookie that does not sign anyone in is removed, so the browser stops sending it.
          const { status, body } = toErrorResponse(err);
          clearDevCookie(c, config);
          return c.json(body, status);
        }
        if (!SAFE_METHODS.has(c.req.method)) assertSameSiteRequest(c, config);
      }
    }
    c.set("auth", auth);
    await next();
  };

  return {
    middleware,
    devSignIn: async (email) => {
      if (config.authMode !== "dev") throw new Error("devSignIn is only available in AUTH_MODE=dev");
      return sessionFromEmail(email, "dev");
    },
  };
}
