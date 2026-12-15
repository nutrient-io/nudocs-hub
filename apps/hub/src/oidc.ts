// Standard OIDC / GitHub OAuth 2.0 browser sign-in + HMAC-signed host-only session cookies
// (AUTH_MODE=oidc). Keeps all secrets out of Config and out of logs.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import {
  consumeOidcTransaction,
  createOidcTransaction,
  type Db,
  ensureOrg,
  ForbiddenError,
  isValidOidcSubject,
  MAX_PENDING_OIDC_TX_PER_BROWSER,
  OidcLoginOverloadedError,
  recordOidcSubjectDisallowedResult,
  StaleOidcCallbackError,
  sampleDbClockTimestamp,
  signInOidcUser,
} from "@artifact-hub/core";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { assertSameSiteRequest, emailDomainAllowed } from "./auth.js";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";

export interface OidcSecrets {
  sessionSecret: string;
  clientSecret?: string;
}

/** Canonical OIDC issuer stored on `users.oidc_issuer` for this deployment, or `null` outside OIDC mode. */
export function activeOidcIssuer(config: Config): string | null {
  if (config.authMode !== "oidc" || !config.oidc) return null;
  if (config.oidc.provider === "github") return "https://github.com";
  return config.oidc.issuer ?? null;
}

const PLAUSIBLE_EMAIL_RE = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPlausibleEmail(raw: unknown): raw is string {
  return typeof raw === "string" && PLAUSIBLE_EMAIL_RE.test(raw.trim());
}

/** Reads OIDC & session secrets from env (never enters Config). */
export function oidcSecretsFromEnv(env: Record<string, string | undefined>): OidcSecrets {
  const sessionSecret = env.SESSION_SECRET?.trim() || randomBytes(32).toString("base64url");
  const clientSecret = env.OIDC_CLIENT_SECRET?.trim() || undefined;
  return clientSecret ? { sessionSecret, clientSecret } : { sessionSecret };
}

export interface OidcSessionPayload {
  userId: string;
  orgId: string;
  email: string;
  iss: string;
  gen?: number;
  iat: number;
  exp: number;
}

interface OidcBrowserBindingPayload {
  id: string;
  exp: number;
  /** First 16 hex chars of the transaction's `stateHash` when stored in a fixed slot cookie. */
  sh?: string;
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri?: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

const MAX_OIDC_NEXT_PATH_LEN = 16_384;

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function expandIpv6Groups(raw: string): string[] | null {
  const lower = raw.toLowerCase().split("%")[0] ?? raw.toLowerCase();
  const parts = lower.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  return [...left, ...Array<string>(missing).fill("0"), ...right].map((g) => g.padStart(4, "0"));
}

/** Classifies a raw (pre-bucketed) IPv4 or IPv6 address as loopback/private/link-local. */
function isPrivateOrLoopbackIpAddr(raw: string): boolean {
  const trimmed =
    raw
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const ip = trimmed.toLowerCase().replace(/^::ffff:/, "");
  const family = isIP(ip);
  if (family === 4) {
    if (
      ip.startsWith("127.") ||
      ip.startsWith("10.") ||
      ip.startsWith("192.168.") ||
      ip.startsWith("169.254.")
    ) {
      return true;
    }
    const m = /^172\.(\d+)\./.exec(ip);
    if (m) {
      const second = Number(m[1]);
      return second >= 16 && second <= 31;
    }
    return false;
  }
  if (family === 6) {
    const groups = expandIpv6Groups(ip);
    if (!groups) return false;
    if (
      groups[0] === "0000" &&
      groups[1] === "0000" &&
      groups[2] === "0000" &&
      groups[3] === "0000" &&
      groups[4] === "0000" &&
      groups[5] === "0000" &&
      groups[6] === "0000" &&
      groups[7] === "0001"
    ) {
      return true;
    }
    const firstWord = Number.parseInt(groups[0] ?? "0", 16);
    if ((firstWord & 0xfe00) === 0xfc00 || (firstWord & 0xffc0) === 0xfe80) return true;
    return false;
  }
  return false;
}

/** Normalizes an IPv4 address or collapses an IPv6 address to its /64 network prefix. */
function normalizeClientIpSource(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return null;
  const unwrapped = trimmed.toLowerCase().startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  const family = isIP(unwrapped);
  if (family === 4) return unwrapped;
  if (family === 6) {
    const groups = expandIpv6Groups(unwrapped);
    if (!groups) return null;
    return `${groups.slice(0, 4).join(":")}::/64`;
  }
  return null;
}

/**
 * Extracts a stable, source-scoped admission key for `/auth/login` so abandoned cookie-less starts
 * from one source cannot exhaust OIDC transaction capacity for independent browsers.
 *
 * Trusts ONLY the single explicitly configured `TRUSTED_PROXY_HEADER` when the immediate socket
 * peer is loopback/private (classified BEFORE IPv6 `/64` bucketing so `::1` is recognized as
 * loopback) or unavailable (in-process tests). For `x-forwarded-for`, takes the rightmost valid
 * hop added by the immediate trusted reverse proxy (e.g. Caddy/Nginx), ignoring client-spoofed
 * leftmost entries and unrelated forwarding headers.
 */
function oidcLoginSourceKey(c: Context, trustedProxyHeader: Config["trustedProxyHeader"]): string {
  const rawSocketIp = (
    c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  )?.incoming?.socket?.remoteAddress?.trim();
  const socketIsPrivate = rawSocketIp ? isPrivateOrLoopbackIpAddr(rawSocketIp) : true;
  const socketBucket = normalizeClientIpSource(rawSocketIp);

  if (rawSocketIp && !socketIsPrivate && socketBucket) {
    return `ip:${socketBucket}`;
  }
  if (trustedProxyHeader !== "none" && socketIsPrivate) {
    const rawHeader = c.req.header(trustedProxyHeader);
    if (rawHeader) {
      if (trustedProxyHeader === "x-forwarded-for") {
        const hops = rawHeader.split(",");
        for (let i = hops.length - 1; i >= 0; i--) {
          const parsed = normalizeClientIpSource(hops[i]);
          if (parsed) return `ip:${parsed}`;
        }
      } else {
        const parsed = normalizeClientIpSource(rawHeader);
        if (parsed) return `ip:${parsed}`;
      }
    }
  }
  if (socketBucket) return `ip:${socketBucket}`;
  return "ip:local";
}

/** RFC 6749 §2.3.1 application/x-www-form-urlencoded Basic credential encoding. */
function basicAuthHeader(clientId: string, clientSecret: string): string {
  const enc = (v: string) => new URLSearchParams([["x", v]]).toString().slice(2);
  return `Basic ${Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`, "utf8").toString("base64")}`;
}

const SESSION_TTL_SECONDS = 12 * 3600;
const TX_TTL_SECONDS = 600;
const OIDC_HTTP_TIMEOUT_MS = 10_000;
const OIDC_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_GITHUB_EMAIL_PAGES = 20;

/**
 * Splits an RFC 8288 `Link` header on top-level commas (outside `<...>` URI references and
 * `"..."` quoted-string parameter values). Rejects unbalanced `<...>` or `"..."` quoting with 502.
 */
function splitLinkHeaderEntries(linkHeader: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let inAngles = false;
  let inQuotes = false;
  for (let i = 0; i < linkHeader.length; i++) {
    const ch = linkHeader[i];
    if (inAngles) {
      if (ch === ">") {
        inAngles = false;
      } else if (ch === "<") {
        throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
      }
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") {
        if (i + 1 >= linkHeader.length) {
          throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
        }
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === "<") {
      inAngles = true;
    } else if (ch === ">") {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      entries.push(linkHeader.slice(start, i));
      start = i + 1;
    }
  }
  if (inAngles || inQuotes) {
    throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
  }
  entries.push(linkHeader.slice(start));
  return entries;
}

const RFC_TOKEN_CHAR_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]$/;
const RFC_PARMNAME_CHAR_RE = /^[A-Za-z0-9!#$&+\-.^_`|~*]$/;

/**
 * Parses every RFC 8288 `; param[=value]` parameter after `<href>`, throwing 502 on any syntax
 * error, unclosed quote, invalid token, or trailing garbage.
 */
function parseLinkEntryParams(rawParams: string): Array<{ name: string; value: string | null }> {
  const params: Array<{ name: string; value: string | null }> = [];
  let pos = 0;
  const skipWs = () => {
    while (pos < rawParams.length && (rawParams[pos] === " " || rawParams[pos] === "\t")) pos++;
  };
  skipWs();
  while (pos < rawParams.length) {
    if (rawParams[pos] !== ";") {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    pos++;
    skipWs();
    const nameStart = pos;
    while (pos < rawParams.length && RFC_PARMNAME_CHAR_RE.test(rawParams[pos] ?? "")) pos++;
    if (pos === nameStart) {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    const name = rawParams.slice(nameStart, pos).toLowerCase();
    skipWs();
    let value: string | null = null;
    if (pos < rawParams.length && rawParams[pos] === "=") {
      pos++;
      skipWs();
      if (pos >= rawParams.length) {
        throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
      }
      if (rawParams[pos] === '"') {
        pos++;
        let unescaped = "";
        let closed = false;
        while (pos < rawParams.length) {
          const ch = rawParams[pos];
          if (ch === "\\") {
            if (pos + 1 >= rawParams.length) {
              throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
            }
            unescaped += rawParams[pos + 1];
            pos += 2;
            continue;
          }
          if (ch === '"') {
            pos++;
            closed = true;
            break;
          }
          unescaped += ch;
          pos++;
        }
        if (!closed) {
          throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
        }
        value = unescaped;
      } else {
        const valStart = pos;
        while (pos < rawParams.length && RFC_TOKEN_CHAR_RE.test(rawParams[pos] ?? "")) pos++;
        if (pos === valStart) {
          throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
        }
        value = rawParams.slice(valStart, pos);
      }
      skipWs();
    }
    if (pos < rawParams.length && rawParams[pos] !== ";") {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    params.push({ name, value });
  }
  return params;
}

/**
 * Extracts a single validated same-origin, same-pathname `rel="next"` URL from a GitHub `Link`
 * header. Returns `null` when no next page is advertised; throws 502 on ANY malformed Link entry,
 * unbalanced quote, malformed parameter, or ambiguous duplicate `rel="next"` link so incomplete
 * pagination can never trigger revocation.
 */
function parseGithubNextEmailPageUrl(linkHeader: string | null, initialUrl: URL): string | null {
  if (!linkHeader || !linkHeader.trim()) return null;
  let foundNext: string | null = null;
  for (const part of splitLinkHeaderEntries(linkHeader)) {
    const trimmed = part.trim();
    if (!trimmed || !trimmed.startsWith("<")) {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    const closeIdx = trimmed.indexOf(">");
    if (closeIdx <= 1) {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    const rawHref = trimmed.slice(1, closeIdx).trim();
    if (!rawHref || rawHref.includes("<") || rawHref.includes(">")) {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    const params = parseLinkEntryParams(trimmed.slice(closeIdx + 1));
    let isNext = false;
    let sawRel = false;
    for (const param of params) {
      if (param.name !== "rel") continue;
      if (sawRel || param.value === null) {
        throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
      }
      sawRel = true;
      const relTokens = param.value
        .trim()
        .split(/[ \t]+/)
        .map((t) => t.toLowerCase())
        .filter(Boolean);
      if (relTokens.length === 0) {
        throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
      }
      if (relTokens.includes("next")) {
        isNext = true;
      }
    }
    if (!sawRel) {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link header");
    }
    if (!isNext) {
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawHref);
    } catch {
      throw new HttpError(502, "unavailable", "GitHub returned a malformed Link next URL");
    }
    if (
      parsed.origin !== initialUrl.origin ||
      parsed.pathname !== initialUrl.pathname ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    ) {
      throw new HttpError(502, "unavailable", "GitHub returned an out-of-scope Link next URL");
    }
    const normalized = parsed.toString();
    if (foundNext !== null) {
      throw new HttpError(502, "unavailable", "GitHub returned ambiguous Link next headers");
    }
    foundNext = normalized;
  }
  return foundNext;
}

function stripTrailingSlashes(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function validateEndpointUrl(raw: string, requireHttps: boolean, label: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(502, "unavailable", `OIDC discovery ${label} is not a valid URL`);
  }
  if (u.username || u.password || u.hash) {
    throw new HttpError(502, "unavailable", `OIDC discovery ${label} is invalid`);
  }
  if (requireHttps && u.protocol !== "https:") {
    throw new HttpError(502, "unavailable", `OIDC discovery ${label} must use https in production`);
  }
  if (!requireHttps && u.protocol !== "https:" && u.protocol !== "http:") {
    throw new HttpError(502, "unavailable", `OIDC discovery ${label} must use http(s)`);
  }
  return u.toString();
}

async function readBoundedJson<T>(res: Response, label: string): Promise<T> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > OIDC_MAX_RESPONSE_BYTES) {
      throw new HttpError(502, "unavailable", `${label} response exceeded size limit`);
    }
    return JSON.parse(text) as T;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > OIDC_MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new HttpError(502, "unavailable", `${label} response exceeded size limit`);
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text) as T;
}

// Versioned to `_v2` alongside `OIDC_SESSION_COOKIE_PURPOSE = "ah:session:v2"` so pre-upgrade
// replicas that only read/clear the legacy `__Host-ah_session` / `ah_session` cookie name can
// never erase a fresh v2 session during a mixed rollout.
export function sessionCookieName(config: Pick<Config, "appOrigin">): string {
  return config.appOrigin.startsWith("https://") ? "__Host-ah_session_v2" : "ah_session_v2";
}

export function legacySessionCookieName(config: Pick<Config, "appOrigin">): string {
  return config.appOrigin.startsWith("https://") ? "__Host-ah_session" : "ah_session";
}

function txCookieName(config: Pick<Config, "appOrigin">): string {
  return config.appOrigin.startsWith("https://") ? "__Host-ah_oidc_tx" : "ah_oidc_tx";
}

function txSlotCookieName(config: Pick<Config, "appOrigin">, slot: number): string {
  return `${txCookieName(config)}_${slot}`;
}

function txLegacyStateCookieName(config: Pick<Config, "appOrigin">, stateHash: string): string {
  return `${txCookieName(config)}_${stateHash.slice(0, 16)}`;
}

function cookieOptions(config: Pick<Config, "appOrigin">, maxAge?: number) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "Lax" as const,
    secure: config.appOrigin.startsWith("https://"),
    ...(maxAge !== undefined ? { maxAge } : {}),
  };
}

/** HMAC-SHA256 domain-separated signed JSON payload (`v1.<b64url>.<b64url>`). */
export function signHmacPayload(secret: string, purpose: string, payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(`${purpose}\0v1.${body}`).digest("base64url");
  return `v1.${body}.${sig}`;
}

/** Verifies and parses an HMAC-signed payload; rejects non-canonical base64url encodings. */
export function verifyHmacPayload<T>(secret: string, purpose: string, raw: string | undefined): T | null {
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const body = parts[1];
  const sig = parts[2];
  if (!body || !sig) return null;
  const expectedSig = createHmac("sha256", secret).update(`${purpose}\0v1.${body}`).digest("base64url");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  const actualBuf = Buffer.from(sig, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) return null;
  try {
    const bodyBuf = Buffer.from(body, "base64url");
    if (bodyBuf.toString("base64url") !== body) return null;
    return JSON.parse(bodyBuf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

// Versioned to v2 so pre-upgrade replicas verifying email-keyed `ah:session` cookies cannot
// accept new userId-keyed cookies (and vice versa) during rolling upgrades.
export const OIDC_SESSION_COOKIE_PURPOSE = "ah:session:v2";

export function signSessionCookie(
  secret: string,
  session: { userId: string; orgId: string; email: string; iss: string; gen?: number },
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const payload: OidcSessionPayload = {
    userId: session.userId,
    orgId: session.orgId,
    email: session.email,
    iss: session.iss,
    ...(session.gen !== undefined ? { gen: session.gen } : {}),
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SECONDS,
  };
  return signHmacPayload(secret, OIDC_SESSION_COOKIE_PURPOSE, payload);
}

export function verifySessionCookie(
  secret: string,
  raw: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): OidcSessionPayload | null {
  const parsed = verifyHmacPayload<OidcSessionPayload>(secret, OIDC_SESSION_COOKIE_PURPOSE, raw);
  if (
    !parsed ||
    typeof parsed.userId !== "string" ||
    !parsed.userId ||
    typeof parsed.orgId !== "string" ||
    !parsed.orgId ||
    typeof parsed.email !== "string" ||
    !parsed.email ||
    typeof parsed.iss !== "string" ||
    !parsed.iss
  ) {
    return null;
  }
  if (typeof parsed.exp !== "number" || parsed.exp <= nowSec) return null;
  return parsed;
}

export function setOidcSessionCookie(
  c: Context,
  config: Pick<Config, "appOrigin">,
  secret: string,
  session: { userId: string; orgId: string; email: string; iss: string; gen?: number },
): void {
  setCookie(
    c,
    sessionCookieName(config),
    signSessionCookie(secret, session),
    cookieOptions(config, SESSION_TTL_SECONDS),
  );
}

export function clearOidcSessionCookie(c: Context, config: Pick<Config, "appOrigin">): void {
  deleteCookie(c, sessionCookieName(config), cookieOptions(config));
  deleteCookie(c, legacySessionCookieName(config), cookieOptions(config));
}

/** Ensures `next` is a safe same-origin relative path after WHATWG URL normalization. */
export function sanitizeNextPath(raw: string | undefined, appOrigin = "https://hub.invalid"): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  // Reject any ASCII control characters (including tabs/CR/LF) or backslashes before URL parsing.
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return "/";
  }
  try {
    const base = new URL(appOrigin);
    const parsed = new URL(raw, base);
    if (parsed.origin !== base.origin || parsed.username || parsed.password) return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderAuthError(c: Context, status: 400 | 401 | 403 | 502, title: string, message: string) {
  c.header("Cache-Control", "no-store");
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#111;line-height:1.5}h1{font-size:20px;margin:0 0 8px}p{color:#444}a{color:#0b57d0}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/">Back to sign in</a></p></body></html>`,
    status,
  );
}

export interface OidcRoutesOptions {
  config: Config;
  db: Db;
  secrets: OidcSecrets;
  fetch?: typeof fetch;
  /** Optional JWKS override for tests (skips remote JWKS fetch). */
  oidcKeys?: JWTVerifyGetKey;
  onEvent?: (msg: string) => void;
}

export function oidcRoutes(opts: OidcRoutesOptions): Hono {
  const app = new Hono();
  const { config, db, secrets } = opts;
  const doFetch = opts.fetch ?? globalThis.fetch;

  let cachedDiscovery: { value: OidcDiscovery; expiresAt: number } | null = null;
  let inflightDiscovery: Promise<OidcDiscovery> | null = null;
  let cachedJwks: { uri: string; keys: JWTVerifyGetKey } | null = null;

  async function fetchDiscovery(issuer: string): Promise<OidcDiscovery> {
    const expectedIssuer = issuer;
    const url = `${stripTrailingSlashes(expectedIssuer)}/.well-known/openid-configuration`;
    const requireHttps = config.nodeEnv === "production";
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(502, "unavailable", "OIDC discovery request failed");
    }
    if (!res.ok) throw new HttpError(502, "unavailable", `OIDC discovery returned HTTP ${res.status}`);
    let doc: Partial<OidcDiscovery>;
    try {
      const parsed = await readBoundedJson<unknown>(res, "OIDC discovery");
      if (!isPlainObject(parsed)) {
        throw new HttpError(502, "unavailable", "OIDC discovery returned invalid JSON");
      }
      doc = parsed as Partial<OidcDiscovery>;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "unavailable", "OIDC discovery returned invalid JSON");
    }
    if (
      typeof doc.authorization_endpoint !== "string" ||
      typeof doc.token_endpoint !== "string" ||
      typeof doc.issuer !== "string" ||
      !doc.authorization_endpoint ||
      !doc.token_endpoint ||
      !doc.issuer
    ) {
      throw new HttpError(502, "unavailable", "OIDC discovery document is missing required endpoints");
    }
    if (doc.issuer !== expectedIssuer) {
      throw new HttpError(502, "unavailable", "OIDC discovery issuer does not match configured OIDC_ISSUER");
    }
    const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
      ? doc.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === "string")
      : undefined;
    const value: OidcDiscovery = {
      issuer: expectedIssuer,
      authorization_endpoint: validateEndpointUrl(
        doc.authorization_endpoint,
        requireHttps,
        "authorization_endpoint",
      ),
      token_endpoint: validateEndpointUrl(doc.token_endpoint, requireHttps, "token_endpoint"),
      ...(doc.jwks_uri ? { jwks_uri: validateEndpointUrl(doc.jwks_uri, requireHttps, "jwks_uri") } : {}),
      ...(doc.userinfo_endpoint
        ? { userinfo_endpoint: validateEndpointUrl(doc.userinfo_endpoint, requireHttps, "userinfo_endpoint") }
        : {}),
      ...(methods && methods.length > 0 ? { token_endpoint_auth_methods_supported: methods } : {}),
    };
    cachedDiscovery = { value, expiresAt: Date.now() + 10 * 60_000 };
    return value;
  }

  async function getDiscovery(): Promise<OidcDiscovery> {
    if (!config.oidc) throw new HttpError(500, "internal", "OIDC is not configured");
    if (config.oidc.provider === "github") {
      return {
        issuer: "https://github.com",
        authorization_endpoint: "https://github.com/login/oauth/authorize",
        token_endpoint: "https://github.com/login/oauth/access_token",
        userinfo_endpoint: "https://api.github.com/user/emails",
      };
    }
    const now = Date.now();
    if (cachedDiscovery && cachedDiscovery.expiresAt > now) return cachedDiscovery.value;
    const issuer = config.oidc.issuer;
    if (!issuer) throw new HttpError(500, "internal", "OIDC_ISSUER is not configured");
    if (!inflightDiscovery) {
      inflightDiscovery = fetchDiscovery(issuer).finally(() => {
        inflightDiscovery = null;
      });
    }
    return inflightDiscovery;
  }

  function jwksFor(uri: string): JWTVerifyGetKey {
    if (opts.oidcKeys) return opts.oidcKeys;
    if (cachedJwks && cachedJwks.uri === uri) return cachedJwks.keys;
    const keys = createRemoteJWKSet(new URL(uri), {
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
      timeoutDuration: 5_000,
    });
    cachedJwks = { uri, keys };
    return keys;
  }

  app.get("/auth/login", async (c) => {
    if (!config.oidc) return c.json({ error: { code: "not_found", message: "not found" } }, 404);
    const discovery = await getDiscovery();
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const sanitizedNext = sanitizeNextPath(c.req.query("next"), config.appOrigin);
    const next = sanitizedNext.length <= MAX_OIDC_NEXT_PATH_LEN ? sanitizedNext : "/";

    // Bind each OIDC transaction into a FIXED set of `MAX_PENDING_OIDC_TX_PER_BROWSER` (16)
    // compact slot cookies (`ah_oidc_tx_0`..`ah_oidc_tx_15`) plus one shared browser-group cookie
    // (`ah_oidc_tx`). Using a fixed slot set guarantees by pigeonhole principle that even
    // simultaneous empty-jar or near-cap logins can NEVER create more than 17 cookies in one jar,
    // while carrying state-bound `{ id, exp, sh }` payloads so parallel tabs do not clobber each
    // other on callback.
    const stateHash = sha256Hex(state);
    const statePrefix16 = stateHash.slice(0, 16);
    const nowSec = Math.floor(Date.now() / 1000);
    const groupCookieName = txCookieName(config);
    const slotPrefix = `${groupCookieName}_`;
    const allCookies = getCookie(c);
    const existingBinding = verifyHmacPayload<OidcBrowserBindingPayload>(
      secrets.sessionSecret,
      "ah:oidc_browser",
      allCookies[groupCookieName],
    );
    let recoveredBrowserId: string | null =
      existingBinding !== null && typeof existingBinding.id === "string" && existingBinding.exp > nowSec
        ? existingBinding.id
        : null;
    const validSlots = new Map<number, { id: string; exp: number; sh?: string }>();
    const cookiesToDelete = new Set<string>();
    for (const [cookieName, cookieVal] of Object.entries(allCookies)) {
      if (!cookieName.startsWith(slotPrefix)) continue;
      const suffix = cookieName.slice(slotPrefix.length);
      const isCanonicalSlot = /^(?:0|[1-9][0-9]*)$/.test(suffix);
      const slotIdx = isCanonicalSlot ? Number.parseInt(suffix, 10) : -1;
      const parsed = verifyHmacPayload<OidcBrowserBindingPayload>(
        secrets.sessionSecret,
        "ah:oidc_browser",
        cookieVal,
      );
      if (
        slotIdx >= 0 &&
        slotIdx < MAX_PENDING_OIDC_TX_PER_BROWSER &&
        parsed !== null &&
        typeof parsed.id === "string" &&
        parsed.exp > nowSec
      ) {
        validSlots.set(slotIdx, {
          id: parsed.id,
          exp: parsed.exp,
          ...(typeof parsed.sh === "string" ? { sh: parsed.sh } : {}),
        });
      } else if (!isCanonicalSlot || slotIdx < 0 || slotIdx >= MAX_PENDING_OIDC_TX_PER_BROWSER) {
        // Delete ONLY non-canonical / legacy per-state `ah_oidc_tx_<16hex>` cookies. Never emit
        // `Max-Age=0` for canonical fixed slots (`0..15`) during `/auth/login`, because a parallel
        // login response may already have reserved that slot; canonical slots expire naturally or
        // are overwritten on their next reservation.
        cookiesToDelete.add(cookieName);
      }
    }
    // If the shared browser-group cookie is absent or expired (e.g. shortened by an out-of-order
    // response), recover `browserId` from the newest valid signed slot cookie.
    if (recoveredBrowserId === null && validSlots.size > 0) {
      let newestExp = nowSec;
      for (const entry of validSlots.values()) {
        if (entry.exp > newestExp) {
          newestExp = entry.exp;
          recoveredBrowserId = entry.id;
        }
      }
    }
    const browserId = recoveredBrowserId ?? randomBytes(24).toString("base64url");

    let evictedStateHashes: string[] = [];
    let allocatedSlot = 0;
    try {
      const created = await createOidcTransaction(db, {
        stateHash,
        browserIdHash: sha256Hex(browserId),
        sourceHash: sha256Hex(oidcLoginSourceKey(c, config.trustedProxyHeader)),
        occupiedSlots: [...validSlots.entries()].map(([slot, entry]) => ({
          slot,
          exp: entry.exp,
          ...(entry.sh ? { stateHashPrefix: entry.sh } : {}),
        })),
        hasExistingBrowserCookie: recoveredBrowserId !== null,
        nonce,
        codeVerifier,
        nextPath: next,
        issuer: activeOidcIssuer(config),
        clientId: config.oidc.clientId,
        expiresAt: new Date((nowSec + TX_TTL_SECONDS) * 1000),
      });
      evictedStateHashes = created.evictedStateHashes;
      allocatedSlot = created.cookieSlot;
    } catch (err) {
      if (err instanceof OidcLoginOverloadedError) {
        c.header("Retry-After", "60");
        c.header("Cache-Control", "no-store");
        return c.json({ error: { code: "rate_limited", message: err.message } }, 429);
      }
      throw err;
    }
    // Clean up any legacy per-state cookie for DB-evicted transactions (never emit `Max-Age=0` for
    // canonical fixed slot cookies during `/auth/login` so parallel login responses cannot erase a
    // sibling tab's newly reserved slot).
    for (const evictedHash of evictedStateHashes) {
      const legacyName = txLegacyStateCookieName(config, evictedHash);
      if (allCookies[legacyName] !== undefined) cookiesToDelete.add(legacyName);
    }
    // Emit the EXACT slot reserved under the DB advisory lock by `createOidcTransaction` so
    // persisted `cookie_slot` and `Set-Cookie` never diverge across replicas.
    const chosenSlot = allocatedSlot;
    const chosenSlotCookieName = txSlotCookieName(config, chosenSlot);
    cookiesToDelete.delete(chosenSlotCookieName);
    for (const cookieName of cookiesToDelete) {
      deleteCookie(c, cookieName, cookieOptions(config));
    }
    const slotBindingPayload: OidcBrowserBindingPayload = {
      id: browserId,
      exp: nowSec + TX_TTL_SECONDS,
      sh: statePrefix16,
    };
    const groupBindingPayload: OidcBrowserBindingPayload = {
      id: browserId,
      exp: nowSec + TX_TTL_SECONDS,
    };
    setCookie(
      c,
      chosenSlotCookieName,
      signHmacPayload(secrets.sessionSecret, "ah:oidc_browser", slotBindingPayload),
      cookieOptions(config, TX_TTL_SECONDS),
    );
    // Always refresh the shared browser-group cookie (`ah_oidc_tx`) with the newest transaction's
    // TTL so it never expires while a newer slot cookie from the same browser is still live.
    setCookie(
      c,
      groupCookieName,
      signHmacPayload(secrets.sessionSecret, "ah:oidc_browser", groupBindingPayload),
      cookieOptions(config, TX_TTL_SECONDS),
    );

    const redirectUri = `${config.appOrigin}/auth/callback`;
    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set("client_id", config.oidc.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set(
      "scope",
      config.oidc.provider === "github" ? "user:email read:user" : config.oidc.scopes,
    );
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (config.oidc.provider !== "github") {
      authUrl.searchParams.set("nonce", nonce);
    }
    c.header("Cache-Control", "no-store");
    return c.redirect(authUrl.toString(), 302);
  });

  const findBrowserBindingForState = (c: Context, state: string) => {
    const stateHash = sha256Hex(state);
    const statePrefix16 = stateHash.slice(0, 16);
    const nowSec = Math.floor(Date.now() / 1000);
    const allCookies = getCookie(c);
    // Look up the matching fixed slot cookie (`sh === statePrefix16`), falling back to any legacy
    // per-state cookie (`ah_oidc_tx_<16hex>`) and finally the shared group cookie (`ah_oidc_tx`).
    // Never emit `Max-Age=0` for canonical fixed slot cookies (`0..15`) on callback responses,
    // because Postgres frees the slot on `consumeOidcTransaction` before the provider exchange
    // completes and a delayed deletion could erase a sibling login that reused the same slot.
    let binding: OidcBrowserBindingPayload | null = null;
    for (let slot = 0; slot < MAX_PENDING_OIDC_TX_PER_BROWSER; slot++) {
      const slotName = txSlotCookieName(config, slot);
      const rawSlot = allCookies[slotName];
      if (!rawSlot) continue;
      const parsed = verifyHmacPayload<OidcBrowserBindingPayload>(
        secrets.sessionSecret,
        "ah:oidc_browser",
        rawSlot,
      );
      if (parsed && typeof parsed.id === "string" && parsed.sh === statePrefix16) {
        if (parsed.exp > nowSec) {
          binding = parsed;
          break;
        }
      }
    }
    const legacyPerStateName = txLegacyStateCookieName(config, stateHash);
    const rawLegacyPerState = allCookies[legacyPerStateName];
    if (!binding) {
      const fallbackRaw = rawLegacyPerState ?? allCookies[txCookieName(config)];
      const parsed = verifyHmacPayload<OidcBrowserBindingPayload>(
        secrets.sessionSecret,
        "ah:oidc_browser",
        fallbackRaw,
      );
      if (parsed && typeof parsed.id === "string" && parsed.exp > nowSec) {
        binding = parsed;
      }
    }
    return { stateHash, binding, legacyPerStateName, rawLegacyPerState };
  };

  app.get("/auth/callback", async (c) => {
    if (!config.oidc) return c.json({ error: { code: "not_found", message: "not found" } }, 404);

    const oidcError = c.req.query("error");
    const state = c.req.query("state");
    if (oidcError) {
      // Validate the browser-bound cookie and atomically consume the matching pending OIDC
      // transaction before rendering the cancellation error so cancelled logins immediately free
      // their admission slot instead of holding it for up to 10 minutes.
      if (state) {
        const { stateHash, binding, legacyPerStateName, rawLegacyPerState } = findBrowserBindingForState(
          c,
          state,
        );
        if (binding) {
          try {
            await consumeOidcTransaction(db, {
              stateHash,
              browserIdHash: sha256Hex(binding.id),
            });
          } catch {
            // Still render the provider error cleanly if the DB is transiently unreachable.
          }
        }
        if (rawLegacyPerState !== undefined) deleteCookie(c, legacyPerStateName, cookieOptions(config));
      }
      return renderAuthError(
        c,
        401,
        "Sign-in cancelled",
        c.req.query("error_description") || `The identity provider returned "${oidcError}".`,
      );
    }
    const code = c.req.query("code");
    if (!code || !state) {
      return renderAuthError(c, 400, "Invalid sign-in callback", "Missing authorization code or state.");
    }
    const { stateHash, binding, legacyPerStateName, rawLegacyPerState } = findBrowserBindingForState(
      c,
      state,
    );
    if (!binding) {
      if (rawLegacyPerState !== undefined) deleteCookie(c, legacyPerStateName, cookieOptions(config));
      return renderAuthError(c, 400, "Sign-in expired", "Your sign-in session expired. Please try again.");
    }
    const consumed = await consumeOidcTransaction(db, {
      stateHash,
      browserIdHash: sha256Hex(binding.id),
    });
    if (rawLegacyPerState !== undefined) deleteCookie(c, legacyPerStateName, cookieOptions(config));
    if (!consumed.tx) {
      return renderAuthError(
        c,
        400,
        "Invalid sign-in state",
        "State verification failed or your sign-in session expired. Please try signing in again.",
      );
    }
    const currentIssuer = activeOidcIssuer(config);
    if (
      !currentIssuer ||
      !consumed.tx.issuer ||
      !consumed.tx.clientId ||
      consumed.tx.issuer !== currentIssuer ||
      consumed.tx.clientId !== config.oidc.clientId
    ) {
      return renderAuthError(
        c,
        400,
        "Sign-in expired",
        "Your sign-in session is no longer valid for this provider configuration. Please try signing in again.",
      );
    }
    const tx = {
      nonce: consumed.tx.nonce,
      codeVerifier: consumed.tx.codeVerifier,
      next: consumed.tx.nextPath,
      createdAtPg: consumed.tx.createdAtPg,
    };

    const discovery = await getDiscovery();
    const redirectUri = `${config.appOrigin}/auth/callback`;
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });
    const tokenHeaders: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (secrets.clientSecret) {
      const configuredMethod = config.oidc.tokenAuthMethod ?? "auto";
      let usePost: boolean;
      if (config.oidc.provider === "github") {
        usePost = true;
      } else if (configuredMethod === "client_secret_post") {
        usePost = true;
      } else if (configuredMethod === "client_secret_basic") {
        usePost = false;
      } else {
        // `auto`: preserve base-revision backward compatibility (`client_secret_post`) when
        // discovery advertises both methods (or omits the field), while switching automatically
        // to `client_secret_basic` when discovery ONLY advertises `client_secret_basic`.
        // Clients registered for Basic auth on dual-method providers (e.g. Okta default apps)
        // set `OIDC_TOKEN_AUTH_METHOD=client_secret_basic`.
        const supported = discovery.token_endpoint_auth_methods_supported;
        const basicOnly =
          Array.isArray(supported) &&
          supported.includes("client_secret_basic") &&
          !supported.includes("client_secret_post");
        usePost = !basicOnly;
      }
      if (usePost) {
        form.set("client_id", config.oidc.clientId);
        form.set("client_secret", secrets.clientSecret);
      } else {
        // OIDC Core §9 & Okta default: HTTP Basic authentication (`client_secret_basic`).
        tokenHeaders.Authorization = basicAuthHeader(config.oidc.clientId, secrets.clientSecret);
      }
    } else {
      form.set("client_id", config.oidc.clientId);
    }
    form.set("code_verifier", tx.codeVerifier);

    // Sample the PostgreSQL clock BEFORE contacting the provider token endpoint so delayed token
    // exchange or decoding can never stamp stale provider evidence newer than a concurrent recovery.
    const tokenRequestedAtPg = await sampleDbClockTimestamp(db);
    let tokenRes: Response;
    try {
      tokenRes = await doFetch(discovery.token_endpoint, {
        method: "POST",
        headers: tokenHeaders,
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
      });
    } catch {
      return renderAuthError(
        c,
        502,
        "Sign-in failed",
        "Could not reach the identity provider token endpoint.",
      );
    }
    if (!tokenRes.ok) {
      return renderAuthError(
        c,
        502,
        "Sign-in failed",
        `The identity provider rejected the token exchange (HTTP ${tokenRes.status}).`,
      );
    }
    let tokens: { id_token?: string; access_token?: string };
    try {
      const parsedTokens = await readBoundedJson<unknown>(tokenRes, "OIDC token");
      if (!isPlainObject(parsedTokens)) {
        return renderAuthError(
          c,
          502,
          "Sign-in failed",
          "Identity provider returned an invalid token response.",
        );
      }
      tokens = parsedTokens as { id_token?: string; access_token?: string };
    } catch {
      return renderAuthError(
        c,
        502,
        "Sign-in failed",
        "Identity provider returned an invalid token response.",
      );
    }

    let email: string | undefined;
    let displayName: string | undefined;
    let verifiedIssuer: string | undefined;
    let verifiedSubject: string | undefined;
    let evidenceObservedAtPg: string | undefined;

    if (config.oidc.provider === "github") {
      if (typeof tokens.access_token !== "string" || !tokens.access_token) {
        return renderAuthError(c, 502, "Sign-in failed", "GitHub did not return an access token.");
      }
      const ghHeaders = {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "nudocs-hub",
      };
      const initialEmailsUrlStr = discovery.userinfo_endpoint ?? "https://api.github.com/user/emails";
      let initialEmailsUrl: URL;
      try {
        initialEmailsUrl = new URL(initialEmailsUrlStr);
      } catch {
        return renderAuthError(c, 502, "Sign-in failed", "GitHub email endpoint configuration is invalid.");
      }
      let userRes: Response;
      let emailRes: Response;
      // Sample the PostgreSQL clock BEFORE fetching GitHub user/emails so delayed responses can
      // never stamp stale denial evidence newer than a concurrent verified recovery.
      evidenceObservedAtPg = await sampleDbClockTimestamp(db);
      try {
        [userRes, emailRes] = await Promise.all([
          doFetch("https://api.github.com/user", {
            headers: ghHeaders,
            redirect: "error",
            signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
          }),
          doFetch(initialEmailsUrlStr, {
            headers: ghHeaders,
            redirect: "error",
            signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
          }),
        ]);
      } catch {
        return renderAuthError(
          c,
          502,
          "Sign-in failed",
          "Could not fetch verified account details from GitHub.",
        );
      }
      if (!userRes.ok || !emailRes.ok) {
        return renderAuthError(
          c,
          502,
          "Sign-in failed",
          "Could not fetch verified account details from GitHub.",
        );
      }
      let ghUser: { id?: number | string; name?: string | null };
      const emails: Array<{ email: string; primary?: boolean; verified?: boolean }> = [];
      try {
        const [parsedUser, firstEmailPage] = await Promise.all([
          readBoundedJson<unknown>(userRes, "GitHub user"),
          readBoundedJson<unknown>(emailRes, "GitHub emails"),
        ]);
        if (!isPlainObject(parsedUser) || !Array.isArray(firstEmailPage)) {
          return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
        }
        ghUser = parsedUser as { id?: number | string; name?: string | null };
        emails.push(...(firstEmailPage as Array<{ email: string; primary?: boolean; verified?: boolean }>));
        const visitedEmailUrls = new Set<string>([initialEmailsUrl.toString()]);
        let nextUrl = parseGithubNextEmailPageUrl(emailRes.headers.get("link"), initialEmailsUrl);
        let pageCount = 1;
        while (nextUrl) {
          if (visitedEmailUrls.has(nextUrl) || pageCount >= MAX_GITHUB_EMAIL_PAGES) {
            return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
          }
          visitedEmailUrls.add(nextUrl);
          pageCount++;
          const nextRes = await doFetch(nextUrl, {
            headers: ghHeaders,
            redirect: "error",
            signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
          });
          if (!nextRes.ok) {
            return renderAuthError(
              c,
              502,
              "Sign-in failed",
              "Could not fetch verified account details from GitHub.",
            );
          }
          const nextPage = await readBoundedJson<unknown>(nextRes, "GitHub emails");
          if (!Array.isArray(nextPage)) {
            return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
          }
          emails.push(...(nextPage as Array<{ email: string; primary?: boolean; verified?: boolean }>));
          nextUrl = parseGithubNextEmailPageUrl(nextRes.headers.get("link"), initialEmailsUrl);
        }
      } catch {
        return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
      }
      if (
        (typeof ghUser.id !== "number" && typeof ghUser.id !== "string") ||
        String(ghUser.id).trim().length === 0
      ) {
        return renderAuthError(
          c,
          502,
          "Sign-in failed",
          "GitHub did not return a stable account identifier.",
        );
      }
      verifiedIssuer = discovery.issuer;
      verifiedSubject = String(ghUser.id);
      if (typeof ghUser.name === "string" && ghUser.name.trim()) {
        displayName = ghUser.name.trim();
      }
      for (const entry of emails) {
        if (
          !entry ||
          typeof entry !== "object" ||
          Array.isArray(entry) ||
          !isPlausibleEmail(entry.email) ||
          typeof entry.primary !== "boolean" ||
          typeof entry.verified !== "boolean"
        ) {
          return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
        }
      }
      const primaries = emails.filter((e) => e.primary === true);
      if (primaries.length > 1) {
        return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
      }
      const primary = primaries[0];
      if (!primary) {
        return renderAuthError(
          c,
          403,
          "Unverified email",
          "Your identity provider did not return a verified email address.",
        );
      }
      if (!isPlausibleEmail(primary.email) || typeof primary.verified !== "boolean") {
        return renderAuthError(c, 502, "Sign-in failed", "GitHub returned an invalid user response.");
      }
      if (primary.verified === true) {
        email = primary.email.trim();
      } else {
        const org = await ensureOrg(db, { name: config.orgName });
        await recordOidcSubjectDisallowedResult(db, {
          orgId: org.id,
          issuer: verifiedIssuer,
          subject: verifiedSubject,
          reason: "oidc_email_unverified",
          evidenceObservedAtPg,
        });
        // Server-side `session_generation` bump + `signed_in_at = null` already invalidates every
        // pre-denial cookie immediately; never emit `Max-Age=0` on callback errors so a delayed
        // denial response arriving after a newer recovery login cannot erase the recovered cookie.
        opts.onEvent?.("oidc:email_unverified");
        return renderAuthError(
          c,
          403,
          "Unverified email",
          "Your GitHub primary email address is not verified.",
        );
      }
    } else {
      if (typeof tokens.id_token !== "string" || !tokens.id_token) {
        return renderAuthError(c, 502, "Sign-in failed", "The identity provider did not return an ID token.");
      }
      if (!discovery.jwks_uri && !opts.oidcKeys) {
        return renderAuthError(c, 502, "Sign-in failed", "OIDC discovery did not provide a JWKS URI.");
      }
      const expectedIssuer = config.oidc.issuer ?? discovery.issuer;
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(tokens.id_token, jwksFor(discovery.jwks_uri ?? ""), {
          issuer: expectedIssuer,
          audience: config.oidc.clientId,
          requiredClaims: ["exp", "sub", "iss", "aud"],
        }));
      } catch {
        return renderAuthError(
          c,
          401,
          "Invalid ID token",
          "Could not verify the identity token from your provider.",
        );
      }
      // OIDC Core §3.1.3.7 step 3: with a single configured trusted client, reject any ID token
      // carrying additional untrusted audiences or a mismatched authorized party (`azp`).
      const audClaim = payload.aud;
      const singleTrustedAudience =
        audClaim === config.oidc.clientId ||
        (Array.isArray(audClaim) && audClaim.length === 1 && audClaim[0] === config.oidc.clientId);
      if (!singleTrustedAudience || (payload.azp !== undefined && payload.azp !== config.oidc.clientId)) {
        return renderAuthError(
          c,
          401,
          "Invalid ID token",
          "Identity token audience contains an untrusted party.",
        );
      }
      if (payload.nonce !== tx.nonce) {
        return renderAuthError(c, 401, "Invalid ID token", "Nonce mismatch in identity token.");
      }
      const verifiedSub = isValidOidcSubject(payload.sub) ? payload.sub : null;
      if (!verifiedSub) {
        return renderAuthError(c, 401, "Invalid ID token", "Missing subject in identity token.");
      }
      verifiedIssuer = expectedIssuer;
      verifiedSubject = verifiedSub;
      if (payload.email_verified === true && typeof payload.email === "string" && payload.email.trim()) {
        if (!isPlausibleEmail(payload.email)) {
          return renderAuthError(
            c,
            502,
            "Sign-in failed",
            "The identity provider returned a malformed email address.",
          );
        }
        email = payload.email.trim();
        evidenceObservedAtPg = tokenRequestedAtPg;
      } else if (payload.email_verified === false) {
        evidenceObservedAtPg = tokenRequestedAtPg;
        const org = await ensureOrg(db, { name: config.orgName });
        await recordOidcSubjectDisallowedResult(db, {
          orgId: org.id,
          issuer: verifiedIssuer,
          subject: verifiedSubject,
          reason: "oidc_email_unverified",
          evidenceObservedAtPg,
        });
        opts.onEvent?.("oidc:email_unverified");
        return renderAuthError(
          c,
          403,
          "Unverified email",
          "Your identity provider has not verified your email address.",
        );
      }
      if (typeof payload.name === "string" && payload.name.trim()) {
        displayName = payload.name.trim();
      }
      if (
        !email &&
        typeof tokens.access_token === "string" &&
        tokens.access_token &&
        discovery.userinfo_endpoint
      ) {
        // Sample the PostgreSQL clock BEFORE calling UserInfo so delayed provider I/O or JSON
        // decoding can never assign a timestamp newer than a recovery committed in the meantime.
        evidenceObservedAtPg = await sampleDbClockTimestamp(db);
        let uiRes: Response;
        try {
          uiRes = await doFetch(discovery.userinfo_endpoint, {
            headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
          });
        } catch {
          return renderAuthError(
            c,
            502,
            "Sign-in failed",
            "Could not reach the identity provider UserInfo endpoint.",
          );
        }
        if (!uiRes.ok) {
          return renderAuthError(
            c,
            502,
            "Sign-in failed",
            `The identity provider UserInfo request failed (HTTP ${uiRes.status}).`,
          );
        }
        let ui: {
          sub?: string;
          email?: string;
          name?: string;
          email_verified?: boolean;
        };
        try {
          const parsedUi = await readBoundedJson<unknown>(uiRes, "OIDC userinfo");
          if (!isPlainObject(parsedUi)) {
            return renderAuthError(
              c,
              502,
              "Sign-in failed",
              "The identity provider returned an invalid UserInfo response.",
            );
          }
          ui = parsedUi as {
            sub?: string;
            email?: string;
            name?: string;
            email_verified?: boolean;
          };
        } catch {
          return renderAuthError(
            c,
            502,
            "Sign-in failed",
            "The identity provider returned an invalid UserInfo response.",
          );
        }
        if (
          ui.sub === verifiedSub &&
          ui.email_verified === true &&
          typeof ui.email === "string" &&
          ui.email.trim()
        ) {
          if (!isPlausibleEmail(ui.email)) {
            return renderAuthError(
              c,
              502,
              "Sign-in failed",
              "The identity provider returned a malformed email address.",
            );
          }
          email = ui.email.trim();
        } else if (ui.sub === verifiedSub && ui.email_verified === false) {
          const org = await ensureOrg(db, { name: config.orgName });
          await recordOidcSubjectDisallowedResult(db, {
            orgId: org.id,
            issuer: verifiedIssuer,
            subject: verifiedSubject,
            reason: "oidc_email_unverified",
            evidenceObservedAtPg,
          });
          opts.onEvent?.("oidc:email_unverified");
          return renderAuthError(
            c,
            403,
            "Unverified email",
            "Your identity provider has not verified your email address.",
          );
        }
        if (ui.sub === verifiedSub && !displayName && typeof ui.name === "string" && ui.name.trim()) {
          displayName = ui.name.trim();
        }
      }
      if (!email) {
        return renderAuthError(
          c,
          403,
          "Unverified email",
          "Your identity provider did not return a verified email address.",
        );
      }
      // For Google Workspace accounts (non-gmail domains), also enforce the Google hosted-domain (`hd`) claim.
      if (
        stripTrailingSlashes(discovery.issuer) === "https://accounts.google.com" &&
        !config.allowedEmailDomains.includes("*")
      ) {
        const domain = email.split("@")[1]?.toLowerCase() ?? "";
        if (domain !== "gmail.com" && domain !== "googlemail.com") {
          const hd = typeof payload.hd === "string" ? payload.hd.toLowerCase() : "";
          if (!hd || hd !== domain || !config.allowedEmailDomains.includes(hd)) {
            if (verifiedIssuer && verifiedSubject) {
              const org = await ensureOrg(db, { name: config.orgName });
              await recordOidcSubjectDisallowedResult(db, {
                orgId: org.id,
                issuer: verifiedIssuer,
                subject: verifiedSubject,
                email,
                reason: "oidc_google_hd_disallowed",
                evidenceObservedAtPg,
              });
            }
            opts.onEvent?.("oidc:google_hd_refused");
            return renderAuthError(
              c,
              403,
              "Account not permitted",
              "Your Google Workspace domain is not allowed to sign in to this hub.",
            );
          }
        }
      }
    }

    if (
      !email ||
      !verifiedIssuer ||
      !verifiedSubject ||
      !emailDomainAllowed(email, config.allowedEmailDomains)
    ) {
      if (verifiedIssuer && verifiedSubject && email) {
        const org = await ensureOrg(db, { name: config.orgName });
        await recordOidcSubjectDisallowedResult(db, {
          orgId: org.id,
          issuer: verifiedIssuer,
          subject: verifiedSubject,
          email,
          reason: "oidc_email_domain_disallowed",
          evidenceObservedAtPg,
        });
      }
      opts.onEvent?.("oidc:email_domain_refused");
      return renderAuthError(
        c,
        403,
        "Account not permitted",
        "Your email domain is not allowed to sign in to this hub.",
      );
    }

    const org = await ensureOrg(db, { name: config.orgName });
    let user: Awaited<ReturnType<typeof signInOidcUser>>["user"];
    try {
      ({ user } = await signInOidcUser(db, {
        orgId: org.id,
        issuer: verifiedIssuer,
        subject: verifiedSubject,
        email,
        ...(displayName ? { displayName } : {}),
        authInitiatedAtPg: tx.createdAtPg,
        ...(evidenceObservedAtPg ? { evidenceObservedAtPg } : {}),
      }));
    } catch (err) {
      if (err instanceof StaleOidcCallbackError) {
        // A newer tab already updated this account with a valid session; clear only the stale
        // transaction cookie (already consumed above) and preserve the newer session cookie.
        opts.onEvent?.("oidc:stale_callback");
        return renderAuthError(c, 403, "Stale sign-in", err.message);
      }
      if (err instanceof ForbiddenError) {
        opts.onEvent?.("oidc:subject_conflict");
        return renderAuthError(c, 403, "Account conflict", err.message);
      }
      throw err;
    }
    setOidcSessionCookie(c, config, secrets.sessionSecret, {
      userId: user.id,
      orgId: org.id,
      email: user.email,
      iss: verifiedIssuer,
      gen: user.sessionGeneration,
    });
    c.header("Cache-Control", "no-store");
    return c.redirect(sanitizeNextPath(tx.next, config.appOrigin), 302);
  });

  app.post("/auth/logout", (c) => {
    assertSameSiteRequest(c, config);
    clearOidcSessionCookie(c, config);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

  return app;
}
