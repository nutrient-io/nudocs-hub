// The Hono application. `createApp` takes its dependencies (config, database, blob store),
// so tests drive it in-process with `app.request` against a real Postgres.
//
// One process serves two kinds of host, told apart by the Host header before anything else
// runs: a content host (CONTENT_ORIGIN_TEMPLATE) gets only the sandbox package's shim
// handler, untouched by the app's middleware; every other host is the app (API, MCP, web).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AdminActorVerification,
  type AiGatewayProvider,
  type AnnotationSummary,
  type BlobStore,
  BRIDGE_MODULES,
  type BridgeModule,
  bindSlackUser,
  type ConnectorRegistry,
  type CoreDeps,
  compareVersions,
  connectorBridgeModules,
  createAgentToken,
  createAiBridgeModule,
  createGuestInvite,
  type Db,
  DWS_VIEWER_PROVIDER,
  type DwsViewerClient,
  deleteItem,
  describePrincipal,
  ensureOrg,
  findRecordedWorkingCopySave,
  getGuestInviteState,
  getItem,
  getOrgFeatureOverrides,
  getWorkingCopyStatus,
  listAgentTokens,
  listGrants,
  listItemAuditEvents,
  listSlackTeamIdentityBindings,
  listVersions,
  lookupDeviceCodeForUser,
  NotFoundError,
  normalizeId,
  type Principal,
  pollDeviceCode,
  readGuestVersionBytes,
  removeGrant,
  removeGrantForEmail,
  resolveDeviceCode,
  resolveFeatureFlags,
  resolveGuestAccess,
  restoreVersion,
  resumeGuestInvite,
  revokeAgentToken,
  revokeGuestInvite,
  type SavedWorkingCopy,
  SCOPES,
  type Scope,
  searchOrgUsers,
  servedCapabilities,
  setGrant,
  setGrantForEmail,
  setLinkMode,
  setOrgFeatureFlag,
  startDeviceLogin,
  unbindSlackUser,
  updateVersionAlerts,
  type VersionComparison,
  type WorkingCopyView,
} from "@artifact-hub/core";
import { createContentHandler, StaticSanitiseError } from "@artifact-hub/sandbox";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { type Context, Hono } from "hono";
import type { JWTVerifyGetKey } from "jose";
import { z } from "zod";
import {
  type AuthContext,
  type AuthEnv,
  assertSameSiteRequest,
  clearDevCookie,
  createAuthenticator,
  emailDomainAllowed,
  setDevCookie,
} from "./auth.js";
import { mediaTypeOf, readBodyLimited, readJson, readMultipart } from "./body.js";
import { BridgeService, bridgeMethods } from "./bridge.js";
import { cliReleaseRoutes, type ReadCliRelease, readCliReleaseAvailability } from "./cli-releases.js";
import { type Config, isContentDomainHost, isOrgAdmin } from "./config.js";
import { createDwsPdfProvider } from "./dws-viewer.js";
import { errorBody, HttpError, invalid, NOT_FOUND_BODY, toErrorResponse, unauthenticated } from "./errors.js";
import { contentDisposition, contentDispositionForFilename } from "./filename.js";
import { type GuestPreviewStatus, guestPageHeaders, renderGuestPage } from "./guest-page.js";
import {
  licensedBuyer,
  licensedImport,
  listLicensedTemplates,
  selectLicensedFile,
} from "./licensed-templates.js";
import { createMcpHandler } from "./mcp.js";
import { oauthBrokerRoutes } from "./oauth-broker.js";
import { activeOidcIssuer, type OidcSecrets, oidcRoutes, oidcSecretsFromEnv } from "./oidc.js";
import * as ops from "./ops.js";
import {
  PEOPLE_QUERY_MAX,
  PEOPLE_QUERY_MIN,
  PEOPLE_RESULTS_MAX,
  PEOPLE_SEARCH_WINDOW_MS,
  PEOPLE_SEARCHES_PER_WINDOW,
  PEOPLE_SWEEP_WAIT_MS,
  PerCallerRate,
  searchPeople,
} from "./people.js";
import { type PresenceMode, PresenceStore } from "./presence.js";
import { PUBLISH_UPLOAD_PATH, publishUpload } from "./publish-upload.js";
import { HtmlRenderError, prepareHubHtml, reservePreviewInput } from "./render-html.js";
import { setupGuideRoutes } from "./setup-guide.js";
import type { SlackEvents } from "./slack.js";
import type { SlackPosts } from "./slack-posts.js";
import { resolveSubjects } from "./subjects.js";
import { templateCopy, templateRequest, templates } from "./template-catalog.js";
import { registerTemplateRoutes, templateReviewAccess } from "./template-submissions.js";
import { type Kind, STORED_MEDIA_TYPE } from "./validate.js";
import { sessionProvider, type ViewerProviders, viewerStatuses } from "./viewers.js";
import { WaitService } from "./waits.js";
import {
  ASSET_CACHE,
  loadPage,
  loadWebEdition,
  pageHeaders,
  resolveStaticFile,
  unavailablePage,
} from "./web.js";

export interface AppOptions {
  config: Config;
  db: Db;
  blobs: BlobStore;
  /** Production loads and validates the static native Skills catalog before opening resources. */
  mcpSkills?: SkillCatalog;
  cliReleases?: ReadCliRelease;
  /** Test seam: replaces the remote Access JWKS. */
  accessKeys?: JWTVerifyGetKey;
  /** Secrets for AUTH_MODE=oidc and built-in OAuth 2.1 broker (never stored on Config). */
  oidcSecrets?: OidcSecrets;
  /** Test seam: custom fetch for OIDC discovery/token/userinfo requests. */
  oidcFetch?: typeof fetch;
  /** Test seam: replaces remote OIDC JWKS verification. */
  oidcKeys?: JWTVerifyGetKey;
  /** Minimum time between unknown-kid JWKS refetches (default 30 s). */
  jwksCooldownMs?: number;
  /** `log` (info lines: DWS uploads, sessions, evictions) defaults to console.log. */
  log?: Pick<Console, "warn" | "error"> & Partial<Pick<Console, "log">>;
  /**
   * The concurrent-wait bounds (per caller, per process) and shutdown drain for `wait`.
   * server.ts passes its own so it can drain on SIGTERM; tests pass one with a short poll
   * interval or a fake clock. Default: a new one.
   */
  waits?: WaitService;
  /**
   * The DWS Viewer API client (server.ts builds it for a Viewer web build with DWS_API_KEY set;
   * tests point one at a fake DWS). With it the PDF viewer is wired in: `/api/config` reports
   * pdf ready, the page policy admits the configured Document Engine, and deleting an item
   * deletes its DWS documents.
   */
  dws?: DwsViewerClient;
  /** Test seam: the PDF viewer provider's clock (session expiry, recheck interval, breaker). */
  viewerNow?: () => number;
  /**
   * Slack events. server.ts builds it from the environment when both Slack secrets
   * are set (config.slack); tests build one against a fake Slack. Without it, or without
   * config.slack, `/slack/events` does not exist (404 like any unknown path).
   */
  slackEvents?: SlackEvents;
  /** The people picker's per-person search bound. Tests pass one with their own clock. */
  peopleRate?: PerCallerRate;
  /** The per-caller bound on comparisons (`GET /api/items/:id/compare`). Tests pass their own. */
  compareRate?: PerCallerRate;
  /** Slack posts and thread replies (piece 2); built beside slackEvents. */
  slackPosts?: SlackPosts;
  /**
   * The Markdown rendition producer and the data classes it may receive (slice 5). Without it,
   * `get` answers `rendition.status: "not_configured"`.
   */
  renditions?: ops.RenditionsContext;
  /**
   * The bridge's capability modules. Default: the build's own list
   * (BRIDGE_MODULES: `state`). The capabilities this build serves come
   * from this list and from nowhere else; tests hand a module of their own.
   */
  bridgeModules?: readonly BridgeModule[];
  /**
   * Test seam: the bridge's counts in flight, rates and clock (bridge.ts). Tests pass one built
   * with their own clock and read its counts. Default: a new one from the configuration.
   */
  bridge?: BridgeService;
  /** Live multi-user presence tracker (default: a new in-memory PresenceStore). */
  presence?: PresenceStore;
  /**
   * The AI Gateway provider. server.ts builds it from the environment via
   * aiGatewayFromEnv when AI_GATEWAY_API_KEY is set; tests pass one wired to FakeAiGateway.
   * When present, the `ai` bridge module (`ai.ask`) is registered in default modules and
   * `/api/config` reports `ai.status: "ready"`. Without it, `ai` is not served (`not_effective`).
   */
  ai?: AiGatewayProvider;
  /**
   * Configured external read-only connectors. server.ts builds Linear from the
   * environment when `config.linearConfigured` is true; tests register a provider backed by FakeLinear.
   * Each registered connector adds its `connector:<system>` bridge module to `served` and reports
   * ready in `/api/config`.
   */
  connectors?: ConnectorRegistry;
}

/**
 * Comparisons one caller (a person, or an agent) may ask for per window. Each is an audited read
 * and up to two reads at DWS. Opening the dialog sends one, so this is generous. The count is in
 * this process's memory: with two machines a caller may make twice as many.
 */
export const COMPARES_PER_WINDOW = 20;
export const COMPARE_WINDOW_MS = 60_000;

/** Small JSON bodies (tokens, grants, link mode, restore). */
const SMALL_JSON_BYTES = 64 * 1024;

/** The media type the content endpoint serves for each kind. HTML is never served as text/html. */
export const SERVED_MEDIA_TYPE: Record<Kind, string> = {
  html: "text/plain; charset=utf-8",
  pdf: "application/pdf",
  docx: STORED_MEDIA_TYPE.docx,
  xlsx: STORED_MEDIA_TYPE.xlsx,
};

/** Exactly these headers, on every content response, whatever the kind. */
export const CONTENT_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

const htmlJsonSchema = z.object({
  kind: z.literal("html"),
  title: z.string().optional(),
  html: z.string(),
  message: ops.messageSchema.optional(),
  data_class: ops.dataClassSchema.optional(),
  capabilities: z.array(z.string()).optional(),
  share: z.unknown().optional(),
  base_version: z.string().optional(),
});

const principalSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), email: z.string() }),
  z.object({ type: z.literal("agent"), id: ops.entityIdSchema }),
  z.object({ type: z.literal("org") }),
]);
const grantSchema = z.object({ principal: principalSchema, role: ops.grantableRole });
const ungrantSchema = z.object({ principal: principalSchema, role: ops.grantableRole.optional() });
const linkSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("restricted") }),
  z.object({ mode: z.literal("organisation"), role: ops.grantableRole.optional() }),
]);
const restoreSchema = z.object({ version_id: z.string().min(1), message: ops.messageSchema.optional() });
const saveWorkingCopySchema = z.object({
  working_copy_id: ops.entityIdSchema.max(100),
  over_version_id: z.string().min(1).max(100).nullable().optional(),
  message: ops.messageSchema.optional(),
  /** The browser's id for this save attempt; asking again with it answers what that save did. */
  save_id: z
    .string()
    .regex(/^[A-Za-z0-9-]{8,64}$/)
    .optional(),
  /** The person the save id was reserved for: refused (409 account_changed) for anyone else. */
  as_user: ops.entityIdSchema.max(100).optional(),
});
const devSessionSchema = z.object({ email: z.string().trim().min(1).max(320) }).strict();

/** Page routes of the web app; each serves index.html. */
export const PAGE_ROUTES = [
  "/",
  "/i/:id",
  "/i/:id/",
  "/getting-started",
  "/getting-started/",
  "/welcome",
  "/welcome/",
  "/settings/features",
  "/settings/features/",
] as const;
const TOKEN_PAGE_ROUTES = ["/settings/tokens", "/settings/tokens/", "/device", "/device/"] as const;
const FAVICONS = ["/favicon.svg", "/favicon.ico"] as const;

const isPagePath = (path: string, allowTokenPages: boolean) =>
  path === "/" ||
  path === "/getting-started" ||
  path === "/getting-started/" ||
  path === "/welcome" ||
  path === "/welcome/" ||
  path === "/settings/features" ||
  path === "/settings/features/" ||
  (allowTokenPages &&
    (path === "/settings/tokens" ||
      path === "/settings/tokens/" ||
      path === "/device" ||
      path === "/device/")) ||
  /^\/i\/[^/]+\/?$/.test(path);

function isDocumentRequest(c: Context): boolean {
  const dest = c.req.header("Sec-Fetch-Dest");
  return (
    (c.req.method === "GET" || c.req.method === "HEAD") &&
    (!dest || dest === "document") &&
    (c.req.header("Accept") ?? "").split(",").some((part) => part.trim().toLowerCase() === "text/html")
  );
}

/** A pasted URL can contain a second copy after opaque text. Never follow that
 * URL or reflect the text. Only offer the local route when both IDs agree. */
function recoveryPath(url: URL, appOrigin: string): string | null {
  if (url.search && url.search !== "?diagnostics=1") return null;
  const fields = url.pathname.split("%20", 4);
  const [path, middle, repeated] = fields;
  if (
    fields.length !== 3 ||
    !path?.startsWith("/i/") ||
    !middle ||
    !/^[A-Za-z0-9._~=-]+$/.test(middle) ||
    !repeated
  )
    return null;
  const normalizeItemSegment = (segment: string) => normalizeId(segment.replace(/\/$/, ""), "item");
  const id = normalizeItemSegment(path.slice(3));
  if (!id) return null;
  // A proxy may have combined two adjacent slashes inside the request path.
  for (const host of [appOrigin, appOrigin.replace("://", ":/")]) {
    const prefix = `${host}/i/`;
    if (repeated.startsWith(prefix) && normalizeItemSegment(repeated.slice(prefix.length)) === id) {
      return `/i/${id}${url.search}`;
    }
  }
  return null;
}

/**
 * Browser shell routes that load without an identity in dev/oidc mode so the sign-in screen
 * can render. Every `/api/*` route still requires auth (except dev sign-in & device start/poll).
 */
function isBrowserShellPublic(method: string, path: string, allowTokenPages: boolean): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    isPagePath(path, allowTokenPages) ||
    path.startsWith("/assets/") ||
    (FAVICONS as readonly string[]).includes(path)
  );
}

function isDevPublic(method: string, path: string, allowTokenPages: boolean): boolean {
  if (path === "/api/dev/session") return method === "POST" || method === "DELETE";
  return isBrowserShellPublic(method, path, allowTokenPages);
}

function isOAuthBrokerPublic(path: string): boolean {
  return (
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/oauth-protected-resource" ||
    path.startsWith("/.well-known/oauth-protected-resource/") ||
    path === "/oauth/register" ||
    path === "/oauth/authorize" ||
    path === "/oauth/token"
  );
}

const userJson = (u: { id: string; email: string; displayName: string }) => ({
  id: u.id,
  email: u.email,
  name: u.displayName,
});

/** The Host a request was addressed to (the header, as @hono/node-server builds the URL from it). */
const hostOf = (c: Context) => c.req.header("host") ?? new URL(c.req.url).host;

function hostnameOf(host: string): string | null {
  try {
    return new URL(`http://${host}`).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

function isFlyDevHost(hostname: string): boolean {
  return hostname === "fly.dev" || hostname.endsWith(".fly.dev");
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function isPrivateOrLoopbackIp(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (bare === "::1" || bare.startsWith("fdaa:") || bare.startsWith("fc") || bare.startsWith("fd")) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function formString(form: FormData, name: string): string | undefined {
  const v = form.get(name);
  if (v === null) return undefined;
  if (typeof v !== "string") throw invalid(`${name} must be a text field`);
  return v;
}

/**
 * The multipart `capabilities` field: the JSON text of an array (core normalises its names).
 * Left out is undefined; any other text, or the field twice, is 400.
 */
function capabilitiesField(form: FormData): unknown[] | undefined {
  const all = form.getAll("capabilities");
  if (all.length === 0) return undefined;
  if (all.length > 1) throw invalid("capabilities may be given once");
  const text = all[0];
  if (typeof text !== "string") throw invalid("capabilities must be a text field");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid("capabilities must be the JSON text of an array of names");
  }
  if (!Array.isArray(value)) throw invalid("capabilities must be the JSON text of an array of names");
  return value;
}

/** Reads a publish or update body (multipart or the JSON html form) into the shared upload input. */
async function readUpload(c: Context, config: Config): Promise<ops.UploadInput> {
  const type = mediaTypeOf(c.req.raw);
  if (type === "multipart/form-data") {
    const form = await readMultipart(c.req.raw, config.maxUploadBytes);
    const file = form.get("file");
    if (file === null || typeof file === "string") throw invalid("a file part named 'file' is required");
    const kind = formString(form, "kind");
    const dataClass = formString(form, "data_class");
    const message = formString(form, "message");
    const share = formString(form, "share");
    const baseVersion = formString(form, "base_version");
    const capabilities = capabilitiesField(form);
    let shareValue: unknown;
    if (share !== undefined) {
      try {
        shareValue = JSON.parse(share);
      } catch {
        throw invalid("share must be a JSON object");
      }
    }
    return {
      kind: kind === undefined ? undefined : ops.kindSchema.parse(kind),
      title: formString(form, "title"),
      message: message === undefined ? undefined : ops.messageSchema.parse(message),
      dataClass: dataClass === undefined ? undefined : ops.dataClassSchema.parse(dataClass),
      bytes: new Uint8Array(await file.arrayBuffer()),
      ...(share !== undefined ? { share: shareValue } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(baseVersion !== undefined ? { baseVersion } : {}),
    };
  }
  if (type === "application/json") {
    const body = htmlJsonSchema.parse(await readJson(c.req.raw, config.maxUploadBytes));
    return {
      kind: "html",
      title: body.title,
      message: body.message,
      dataClass: body.data_class,
      bytes: new TextEncoder().encode(body.html),
      ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
      ...(body.share !== undefined ? { share: body.share } : {}),
      ...(body.base_version !== undefined ? { baseVersion: body.base_version } : {}),
    };
  }
  throw new HttpError(415, "unsupported_media_type", "expected multipart/form-data or application/json");
}

/**
 * The body of a viewer-session or edit-session request: only `recheck: true` and (edit sessions)
 * `renewal: true` with the `session_ref` of the session it replaces are read (JSON, at most
 * 1 KiB); anything else in it, or no body at all, is ignored. Nothing in it can choose the
 * purpose or the permissions, and `renewal` is only a claim: core records a renewal only when
 * the reference is the person's own recent session on that copy, not renewed before.
 */
async function readSessionFlags(
  req: Request,
): Promise<{ recheck: boolean; renewal: { sessionRef: string; workingCopyId: string | null } | null }> {
  const none = { recheck: false, renewal: null };
  if (mediaTypeOf(req) !== "application/json") return none;
  const bytes = await readBodyLimited(req, 1024);
  if (bytes.byteLength === 0) return none;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as {
      recheck?: unknown;
      renewal?: unknown;
      session_ref?: unknown;
      working_copy_id?: unknown;
    } | null;
    const ref = body?.session_ref;
    const wc = body?.working_copy_id;
    return {
      recheck: body?.recheck === true,
      renewal:
        body?.renewal === true && typeof ref === "string"
          ? {
              sessionRef: ref,
              // The copy the renewing editor holds: a renewal for a copy that ended is refused.
              workingCopyId:
                typeof wc === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(wc) ? ops.canonicalId(wc) : null,
            }
          : null,
    };
  } catch {
    return none;
  }
}

function pageQuery(c: Context): { limit?: number; cursor?: string } {
  const limit = c.req.query("limit");
  const cursor = c.req.query("cursor");
  const out: { limit?: number; cursor?: string } = {};
  if (limit !== undefined) {
    if (!/^\d{1,3}$/.test(limit)) throw invalid("limit must be an integer from 1 to 100");
    out.limit = Number(limit);
  }
  if (cursor !== undefined && cursor !== "") out.cursor = cursor;
  return out;
}

export function createApp(opts: AppOptions) {
  const { config, db } = opts;
  const log = opts.log ?? console;
  const deps: CoreDeps = {
    db,
    blobs: opts.blobs,
    allowCustomerDataClass: config.allowCustomerDataClass,
    ...(opts.dws
      ? {
          viewerStore: opts.dws,
          // For re-keying a working copy right after a sharing change.
          viewerLimits: {
            maxDocuments: config.dwsMaxDocuments,
            sessionTtlMs: config.dwsSessionTtlSeconds * 1000,
          },
        }
      : {}),
  };
  const pdfProvider =
    opts.dws && config.dwsApiKeyConfigured
      ? createDwsPdfProvider({
          deps,
          client: opts.dws,
          config,
          log: { log: (l: string) => (log.log ?? console.log)(l), error: (l: string) => log.error(l) },
          ...(opts.viewerNow ? { now: opts.viewerNow } : {}),
          allowDocx: true,
        })
      : undefined;
  const viewers: ViewerProviders = {
    ...(pdfProvider
      ? { pdf: pdfProvider, pdfMarkup: pdfProvider, docx: pdfProvider, xlsx: pdfProvider }
      : {}),
  };
  const app = new Hono<AuthEnv>();

  // ---- Content hosts: before ANY other middleware ----
  // A request for the content domain is answered by the sandbox package's handler and its
  // response is returned as is: only GET/HEAD /__shim/static and /__shim/interactive answer
  // 200, everything else 404; no cookie is set, no auth runs, no user row is created. Any
  // host on the content domain (also one that is not a valid label for the template) goes
  // here, so the content domain never reaches the app. No test overrides are passed.
  const contentHandler = createContentHandler({
    appOrigin: config.appOrigin,
    contentOriginTemplate: config.contentOriginTemplate,
  });
  const contentSuffix = config.contentHostSuffix;
  const isContentHost = (host: string) => {
    let name: string;
    try {
      name = new URL(`http://${host}`).hostname;
    } catch {
      return false;
    }
    return isContentDomainHost(name, contentSuffix);
  };
  app.use("*", async (c, next) => {
    if (isContentHost(hostOf(c))) return contentHandler(c.req.raw);
    return next();
  });

  // Global response headers, also applied to error responses.
  app.use("*", async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "no-referrer");
    // no-transform: see pageHeaders (web.ts). A route that sets its own Cache-Control keeps it.
    if (!h.has("Cache-Control")) h.set("Cache-Control", "no-store, no-transform");
    if (!h.has("Content-Security-Policy"))
      h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  });

  // ---- Host enforcement: refuse *.fly.dev and any host other than APP_ORIGIN ----
  // Content hosts were already dispatched above. In cloudflare-access mode only APP_ORIGIN is
  // accepted (plus non-proxied private-IP/loopback /healthz for Fly's internal machine checks).
  // In dev mode loopback hosts are also accepted for local development and tests, while *.fly.dev
  // and foreign hosts are always rejected with 421 Misdirected Request.
  const appHost = new URL(config.appOrigin).host.toLowerCase();
  const isInternalHealthCheck = (c: Context, hostname: string) =>
    c.req.path === "/healthz" &&
    (c.req.method === "GET" || c.req.method === "HEAD") &&
    isPrivateOrLoopbackIp(hostname) &&
    c.req.header("fly-client-ip") === undefined &&
    c.req.header("cf-connecting-ip") === undefined &&
    c.req.header("cf-ray") === undefined &&
    c.req.header("x-forwarded-for") === undefined &&
    c.req.header("x-forwarded-host") === undefined;
  app.use("*", async (c, next) => {
    const rawHost = hostOf(c);
    const normalizedHost = rawHost.toLowerCase();
    const hostname = hostnameOf(rawHost);
    if (!hostname || isFlyDevHost(hostname)) {
      return c.json(errorBody("misdirected_request", "host not allowed"), 421);
    }
    if (normalizedHost === appHost) return next();
    if (isInternalHealthCheck(c, hostname)) return next();
    if (config.authMode === "dev" && isLoopbackHost(hostname)) return next();
    return c.json(errorBody("misdirected_request", "host not allowed"), 421);
  });

  app.onError((err, c) => {
    const { status, body, headers } = toErrorResponse(err);
    // A refused wait (too_many_waits, too_many_waits_for_caller) is load shedding, not a fault.
    if (status >= 500 && !(err instanceof HttpError))
      log.error(`hub: unhandled ${(err as Error).name}: ${(err as Error).message}`);
    return c.json(body, status, headers ?? {});
  });
  app.notFound((c) => {
    const auth = c.get("auth");
    const isPublicItem = config.authMode !== "cloudflare-access" && c.req.path.startsWith("/i/");
    if (
      (isPublicItem || (auth && auth.via !== "agent")) &&
      isDocumentRequest(c) &&
      !/^\/(?:api|assets|mcp|g|auth|oauth|\.well-known|device|settings\/tokens|slack|cdn-cgi)(?:\/|$)/i.test(
        c.req.path,
      )
    ) {
      const target = recoveryPath(new URL(c.req.url), config.appOrigin);
      return c.html(unavailablePage(config.brandName, target), 404, pageHeaders(config));
    }
    return c.json(NOT_FOUND_BODY, 404);
  });

  // Slack's events: authenticated by the request signature, not by sign-in, so this route
  // is registered before the sign-in middleware and skipped by it.
  const slackEvents = config.slack ? opts.slackEvents : undefined;
  if (slackEvents) app.post("/slack/events", (c) => slackEvents.handle(c.req.raw));

  app.get("/healthz", async (c) => {
    try {
      await Promise.race([
        db.$client`SELECT 1`,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000).unref()),
      ]);
      return c.json({ ok: true, version: config.appVersion, git_sha: config.gitSha });
    } catch {
      return c.json(
        {
          ok: false,
          version: config.appVersion,
          git_sha: config.gitSha,
          ...errorBody("unavailable", "database unavailable"),
        },
        503,
      );
    }
  });

  const oidcSecrets = opts.oidcSecrets ?? oidcSecretsFromEnv(process.env);
  if (opts.cliReleases) app.route("/", cliReleaseRoutes(opts.cliReleases, log, config.appOrigin));
  app.route(
    "/",
    setupGuideRoutes({
      appOrigin: config.appOrigin,
      orgName: config.orgName,
      brandName: config.brandName,
      ...(opts.cliReleases
        ? {
            getCliReleaseAvailability: () =>
              readCliReleaseAvailability(opts.cliReleases as ReadCliRelease, config.appOrigin),
          }
        : {}),
      isBrokerLoginAvailable: async () => {
        if (!mountOAuthBroker) return true;
        try {
          const org = await ensureOrg(db, { name: config.orgName });
          const overrides = await getOrgFeatureOverrides(db, org.id);
          return resolveFeatureFlags(config.features, overrides).agent_tokens;
        } catch (err) {
          log.error(
            `hub: setup guide feature lookup failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }
      },
      mcpConfigured: config.authMode !== "cloudflare-access" || config.mcpCfAccessAud !== null,
      cliConfigured: config.authMode !== "cloudflare-access" || config.cliCfAccessAud !== null,
      allowCustomerDataClass: config.allowCustomerDataClass,
      authMode: config.authMode,
      ...(config.oidc ? { oidcProvider: config.oidc.provider } : {}),
    }),
  );
  if (config.authMode === "oidc") {
    app.route(
      "/",
      oidcRoutes({
        config,
        db,
        secrets: oidcSecrets,
        ...(opts.oidcFetch ? { fetch: opts.oidcFetch } : {}),
        ...(opts.oidcKeys ? { oidcKeys: opts.oidcKeys } : {}),
        onEvent: (msg) => log.warn(`hub: ${msg}`),
      }),
    );
  }
  // Mount OAuth 2.1 broker and token management routes in OIDC and dev modes regardless of the
  // overridable startup `agent_tokens` default; every issuance/OAuth/device endpoint enforces the
  // effective per-org `agent_tokens` policy at request time (never mounted in cloudflare-access).
  const mountOAuthBroker = config.authMode === "oidc" || config.authMode === "dev";
  const allowTokenPages = mountOAuthBroker;
  if (mountOAuthBroker) {
    app.route("/", oauthBrokerRoutes({ config, db, secrets: oidcSecrets }));
  }

  // Everything else requires authentication, including unknown paths, except explicitly public
  // routes (healthz, upload ticket, Slack signature, guest tokens, OIDC/OAuth broker, device start/poll).
  const authenticator = createAuthenticator({
    config,
    db,
    oidcSecrets,
    ...(opts.accessKeys ? { accessKeys: opts.accessKeys } : {}),
    ...(opts.jwksCooldownMs !== undefined ? { jwksCooldownMs: opts.jwksCooldownMs } : {}),
    onDenied: (reason) => log.warn(`hub: credential refused (${reason})`),
  });
  app.use("*", async (c, next) => {
    if (c.req.path === "/healthz" && (c.req.method === "GET" || c.req.method === "HEAD")) return next();
    // The upload route authenticates its own single-use upload ticket. Other /api/public/ paths go
    // through the normal Hub middleware even though Cloudflare Access skips that namespace.
    if (c.req.path === PUBLISH_UPLOAD_PATH && c.req.method === "POST") return next();
    if (slackEvents && c.req.path === "/slack/events" && c.req.method === "POST") return next();
    // Isolated external guest routes authenticated solely by SHA-256 token hash.
    if (
      c.req.method === "GET" &&
      (/^\/g\/[^/]+$/.test(c.req.path) ||
        /^\/api\/guest\/[^/]+\/(item|render|content|preview)$/.test(c.req.path))
    ) {
      return next();
    }
    // Standard OIDC routes (AUTH_MODE=oidc).
    if (
      config.authMode === "oidc" &&
      ((c.req.method === "GET" && (c.req.path === "/auth/login" || c.req.path === "/auth/callback")) ||
        (c.req.method === "POST" && c.req.path === "/auth/logout"))
    ) {
      return next();
    }
    // Built-in OAuth 2.1 + PKCE broker (OIDC mode, or dev with FEATURE_AGENT_TOKENS=1).
    if (mountOAuthBroker && isOAuthBrokerPublic(c.req.path)) {
      return next();
    }
    // Public device-code start/poll endpoints (CLI login --device, gated by agent_tokens feature).
    if (
      mountOAuthBroker &&
      c.req.method === "POST" &&
      (c.req.path === "/api/device/start" || c.req.path === "/api/device/poll")
    ) {
      return next();
    }
    if (config.authMode === "dev" && isDevPublic(c.req.method, c.req.path, allowTokenPages)) return next();
    if (config.authMode === "oidc" && isBrowserShellPublic(c.req.method, c.req.path, allowTokenPages)) {
      return next();
    }
    // Malformed item navigations have no application route or identity yet.
    // Terminate here with a static response. Do not authorize any new handlers.
    if (config.authMode !== "cloudflare-access" && c.req.path.startsWith("/i/") && isDocumentRequest(c)) {
      return c.notFound();
    }
    return authenticator.middleware(c, next);
  });

  const defaultModules: readonly BridgeModule[] = [
    ...BRIDGE_MODULES,
    ...(opts.ai
      ? [
          createAiBridgeModule(opts.ai, {
            maxOutputTokens: config.ai.maxOutputTokens,
            maxInputChars: config.ai.maxInputChars,
          }),
        ]
      : []),
    ...(opts.connectors ? connectorBridgeModules(opts.connectors) : []),
  ];
  const activeModules = opts.bridgeModules ?? defaultModules;
  const ctx: ops.OpsContext = {
    config,
    deps,
    waits: opts.waits ?? new WaitService(),
    ...(config.slack && opts.slackPosts ? { slack: opts.slackPosts } : {}),
    ...(opts.renditions ? { renditions: opts.renditions } : {}),
    ...(opts.ai ? { ai: opts.ai } : {}),
    ...(opts.connectors ? { connectors: opts.connectors } : {}),
    log,
    served: servedCapabilities(activeModules),
    bridgeMethods: bridgeMethods(activeModules),
    bridge: opts.bridge ?? new BridgeService(config),
  };
  const presence = opts.presence ?? new PresenceStore();
  const principalOf = (c: Context<AuthEnv>): Principal => c.get("auth").principal;
  /**
   * A request tied to a save the browser reserved for one person (`as_user`) is refused when
   * another person is signed in now (the cookie changed in another tab), before anything is
   * looked up or saved: a lookup under someone else finds nothing and would be taken as "not
   * recorded", and a save would make a second version of the same markup (fix-editor-state).
   */
  const requireSameUser = (c: Context<AuthEnv>, asUser: string | undefined) => {
    if (asUser === undefined) return;
    const p = principalOf(c);
    if (p.kind !== "user" || p.userId !== asUser) {
      throw new HttpError(
        409,
        "account_changed",
        "another person is signed in now; nothing was looked up or saved for the person this save belongs to",
      );
    }
  };
  const orgIdOf = async (c: Context<AuthEnv>): Promise<string> => {
    const auth = c.get("auth");
    if (auth.via !== "agent") return auth.orgId;
    return (await describePrincipal(db, auth.principal)).orgId;
  };

  // ---- MCP (Streamable HTTP, stateless, Cloudflare Access OAuth) ----

  const mcp = createMcpHandler(ctx, log, opts.mcpSkills);
  app.post("/mcp", async (c) => {
    const auth = c.get("auth");
    if (auth.via !== "agent") throw unauthenticated();
    return mcp(c.req.raw, auth.principal);
  });
  app.on(["GET", "DELETE"], "/mcp", (c) =>
    c.json(errorBody("method_not_allowed", "this MCP endpoint is stateless; use POST"), 405, {
      Allow: "POST",
    }),
  );

  // ---- Dev sign-in for browsers (AUTH_MODE=dev only; absent in cloudflare-access mode) ----

  if (config.authMode === "dev") {
    // Pre-authentication, so the cross-site check is made here explicitly.
    app.post("/api/dev/session", async (c) => {
      assertSameSiteRequest(c, config);
      const body = devSessionSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
      if (!emailDomainAllowed(body.email, config.allowedEmailDomains)) {
        throw invalid(`email must be an address at ${config.allowedEmailDomains.join(", ")}`);
      }
      const auth = await authenticator.devSignIn(body.email);
      setDevCookie(c, config, auth.user.email);
      return c.json({ type: "user", user: userJson(auth.user) });
    });
    app.delete("/api/dev/session", (c) => {
      assertSameSiteRequest(c, config);
      clearDevCookie(c, config);
      return c.json({ signed_out: true });
    });
  }

  // ---- Configuration for the front end ----

  async function effectiveFeaturesFor(c: Context<AuthEnv>) {
    const overrides = await getOrgFeatureOverrides(db, await orgIdOf(c));
    return {
      defaults: config.features,
      overrides,
      effective: resolveFeatureFlags(config.features, overrides),
    };
  }

  app.get("/api/config", async (c) => {
    const { effective } = await effectiveFeaturesFor(c);
    return c.json({
      template_drafts: true,
      ...(config.templateCatalogPath ? { template_catalog: true } : {}),
      ...(config.templateDeliveriesPath ? { licensed_templates: true } : {}),
      version: config.appVersion,
      git_sha: config.gitSha,
      auth_mode: config.authMode,
      app_origin: config.appOrigin,
      org_name: config.orgName,
      brand_name: config.brandName,
      ...(config.mcpCfAccessAud || config.authMode === "oidc"
        ? { mcp_oauth_url: `${config.appOrigin}/mcp` }
        : {}),
      mcp_available:
        config.authMode === "cloudflare-access" ? config.mcpCfAccessAud !== null : effective.agent_tokens,
      cli_available:
        config.authMode === "cloudflare-access" ? config.cliCfAccessAud !== null : effective.agent_tokens,
      allowed_email_domains: config.allowedEmailDomains,
      sign_out_url: config.authMode === "cloudflare-access" ? "/cdn-cgi/access/logout" : null,
      limits: {
        max_upload_bytes: config.maxUploadBytes,
        max_html_bytes: config.maxHtmlBytes,
        max_artifact_file_bytes: config.files.maxFileBytes,
      },
      viewers: viewerStatuses(config, viewers, await loadWebEdition(config.webDist)),
      // Non-secret readiness of external read-only connectors.
      connectors: {
        linear: {
          status: effective.connectors && ctx.served.has("connector:linear") ? "ready" : "not_configured",
        },
        github: {
          status: effective.connectors && ctx.served.has("connector:github") ? "ready" : "not_configured",
        },
      },
      // People picker uses Slack directory when enabled, else Postgres org users table.
      people_search: true,
      cli_downloads_hosted: opts.cliReleases !== undefined,
      allow_customer_data_class: config.allowCustomerDataClass,
      // Data classes that support server-side inline PDF snapshots for external guest links.
      guest_previews: {
        docx: ops.guestPreviewDataClasses(ctx.renditions, "docx"),
        xlsx: ops.guestPreviewDataClasses(ctx.renditions, "xlsx"),
      },
      ai:
        effective.ai_bridge && ctx.served.has("ai") && opts.ai
          ? { status: "ready" as const, models: [...opts.ai.allowedModels] }
          : { status: "not_configured" as const, models: [] },
      // Active Hub feature flags + org admin toggleable flags (non-secret booleans).
      features: {
        presence: true,
        html_wait_controls: config.dwsHtmlWaitControls !== null,
        ...effective,
      },
    });
  });

  // Org-level feature flag inspection & runtime overrides (human-in-person org admin only).
  app.get("/api/org/features", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent")
      throw new HttpError(403, "forbidden", "agent tokens cannot manage feature flags");
    const state = await effectiveFeaturesFor(c);
    return c.json(
      {
        ...state,
        can_manage: isOrgAdmin(config, auth.user.email),
        ...templateReviewAccess(config, auth.user.email),
      },
      200,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  const featureToggleSchema = z.object({
    flag: z.string().min(1).max(64),
    enabled: z.boolean().nullable(),
  });

  const adminActorVerification = (
    auth: AuthContext,
    extra?: { requiredAgentScope?: Scope },
  ): AdminActorVerification => ({
    expectedOidcIssuer: activeOidcIssuer(config),
    ...(auth.via === "oidc" ? { expectedSessionGen: auth.user.sessionGeneration } : {}),
    isActorAllowed: (email) =>
      emailDomainAllowed(email, config.allowedEmailDomains) && isOrgAdmin(config, email),
    ...(extra?.requiredAgentScope ? { requiredAgentScope: extra.requiredAgentScope } : {}),
    ...(auth.via === "agent" && auth.principal.tokenId
      ? { requireAgentTokensEnabled: { defaults: config.features } }
      : {}),
  });

  const shareActorVerification = (auth: AuthContext) => ({
    expectedOidcIssuer: activeOidcIssuer(config),
    ...(auth.via === "oidc" ? { expectedSessionGen: auth.user.sessionGeneration } : {}),
    isActorAllowed: (email: string) => emailDomainAllowed(email, config.allowedEmailDomains),
    ...(auth.via === "agent" && auth.principal.tokenId
      ? { requireAgentTokensEnabled: { defaults: config.features } }
      : {}),
  });

  registerTemplateRoutes(app, ctx, requireSameUser, shareActorVerification);

  const deliveryPath = config.templateDeliveriesPath;
  if (deliveryPath) {
    const requireBuyer = (c: Context<AuthEnv>) => {
      const auth = c.get("auth");
      if (auth.via === "agent")
        throw new HttpError(403, "forbidden", "Sign in as a person to access licensed templates.");
      return auth;
    };
    app.get("/api/licensed-templates", async (c) => {
      const auth = requireBuyer(c);
      const [user] = licensedBuyer.parse(c.req.queries("as_user"));
      requireSameUser(c, user);
      const deliveries = await listLicensedTemplates(deliveryPath, auth.principal.userId);
      return c.json({ deliveries }, 200, { "Cache-Control": "no-store" });
    });
    app.post("/api/licensed-templates/import", async (c) => {
      const auth = requireBuyer(c);
      const parsed = licensedImport.safeParse(await readJson(c.req.raw, SMALL_JSON_BYTES));
      if (!parsed.success) throw invalid("Choose a licensed file and confirm the private import.");
      const request = parsed.data;
      requireSameUser(c, request.as_user);
      const selected = await selectLicensedFile(deliveryPath, auth.principal.userId, request);
      // Skip automatic cover generation for this import. Later owner actions on
      // the independent private item retain their normal behavior.
      const { renditions: _renditions, ...local } = ctx;
      return c.json(
        await ops.publish(
          local,
          auth.principal,
          { kind: "html", ...selected },
          undefined,
          undefined,
          shareActorVerification(auth),
        ),
        201,
      );
    });
  }

  app.post("/api/templates", async (c) => {
    const request = templateRequest.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    return c.json(await templates(config.templateCatalogPath, principalOf(c), request), 200, {
      "Cache-Control": "no-store",
    });
  });
  app.post("/api/template-copies", async (c) => {
    const { as_user, ...choice } = templateCopy.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    requireSameUser(c, as_user);
    const principal = principalOf(c);
    const selected = await templates(config.templateCatalogPath, principal, { action: "prepare", ...choice });
    if (!("template" in selected) || !selected.content_base64) throw invalid("Choose a reviewed template.");
    return c.json(
      await ops.publish(
        ctx,
        principal,
        {
          title: selected.template.title,
          message: `From template ${choice.template_id} v${choice.version}`,
          kind: "html",
          bytes: Buffer.from(selected.content_base64, "base64"),
        },
        undefined,
        undefined,
        shareActorVerification(c.get("auth")),
      ),
      201,
    );
  });

  app.put("/api/org/features", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent")
      throw new HttpError(403, "forbidden", "agent tokens cannot manage feature flags");
    const body = featureToggleSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    const overrides = await setOrgFeatureFlag(db, principalOf(c), body.flag, body.enabled, {
      isAdmin: isOrgAdmin(config, auth.user.email),
      actorVerification: adminActorVerification(auth),
    });
    return c.json(
      {
        defaults: config.features,
        overrides,
        effective: resolveFeatureFlags(config.features, overrides),
        can_manage: true,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  // Org-admin Slack identity bindings (binds (slack_team_id, slack_user_id) -> verified Hub user_id).
  const slackBindingSchema = z.object({
    user_id: z.string().min(1).max(64),
    slack_user_id: z.string().trim().min(1).max(64),
  });

  app.put("/api/org/slack-bindings", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent")
      throw new HttpError(403, "forbidden", "agent tokens cannot manage Slack user bindings");
    if (!isOrgAdmin(config, auth.user.email))
      throw new HttpError(403, "forbidden", "organization admin access required");
    if (!config.slack) throw new HttpError(404, "not_found", "Slack integration is not configured");
    const body = slackBindingSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    const targetUserId = normalizeId(body.user_id, "user");
    if (!targetUserId) throw new HttpError(400, "invalid", "invalid user_id");
    const bound = await bindSlackUser(db, {
      orgId: auth.orgId,
      userId: targetUserId,
      slackTeamId: config.slack.teamId,
      slackUserId: body.slack_user_id,
      actorUserId: auth.user.id,
      requireOidcVerified: config.authMode === "oidc",
      expectedOidcIssuer: activeOidcIssuer(config),
      ...(auth.via === "oidc" ? { actorExpectedSessionGen: auth.user.sessionGeneration } : {}),
      actorExpectedOidcIssuer: activeOidcIssuer(config),
      isActorAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains) && isOrgAdmin(config, e),
    });
    return c.json(
      {
        user_id: bound.userId,
        slack_team_id: bound.slackTeamId,
        slack_user_id: bound.slackUserId,
        created_at: bound.createdAt.toISOString(),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.delete("/api/org/slack-bindings/:userId", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent")
      throw new HttpError(403, "forbidden", "agent tokens cannot manage Slack user bindings");
    if (!isOrgAdmin(config, auth.user.email))
      throw new HttpError(403, "forbidden", "organization admin access required");
    if (!config.slack) throw new HttpError(404, "not_found", "Slack integration is not configured");
    const targetUserId = normalizeId(c.req.param("userId"), "user");
    if (!targetUserId) throw new HttpError(400, "invalid", "invalid userId");
    const removed = await unbindSlackUser(db, {
      orgId: auth.orgId,
      userId: targetUserId,
      slackTeamId: config.slack.teamId,
      actorUserId: auth.user.id,
      ...(auth.via === "oidc" ? { actorExpectedSessionGen: auth.user.sessionGeneration } : {}),
      actorExpectedOidcIssuer: activeOidcIssuer(config),
      isActorAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains) && isOrgAdmin(config, e),
    });
    return c.json({ removed }, 200, { "Cache-Control": "no-store" });
  });

  // ---- Scoped agent bearer tokens & CLI device-code login (gated by agent_tokens) ----

  const DEFAULT_DIRECT_TOKEN_DAYS = 90;
  const createTokenSchema = z.object({
    name: z.string().trim().min(1).max(80),
    scopes: z.array(z.enum(SCOPES)).min(1),
    kind: z.enum(["delegated", "service"]).default("delegated"),
    expires_in_days: z.number().int().min(1).max(365).optional(),
  });

  if (mountOAuthBroker) {
    // Listing & revoking remain available to humans even when agent_tokens is disabled,
    // so owners can audit and revoke existing credentials immediately.
    app.get("/api/tokens", async (c) => {
      const auth = c.get("auth");
      if (auth.via === "agent") {
        throw new HttpError(403, "forbidden", "only a person can list agent tokens");
      }
      const tokens = await listAgentTokens(db, auth.principal);
      return c.json(
        {
          tokens: tokens.map((t) => ({
            id: t.id,
            name: t.name,
            agent_id: t.agentId,
            kind: t.agentKind,
            scopes: t.scopes,
            expires_at: t.expiresAt ? t.expiresAt.toISOString() : null,
            revoked_at: t.revokedAt ? t.revokedAt.toISOString() : null,
            last_used_at: t.lastUsedAt ? t.lastUsedAt.toISOString() : null,
            created_at: t.createdAt.toISOString(),
          })),
        },
        200,
        { "Cache-Control": "no-store" },
      );
    });

    app.post("/api/tokens", async (c) => {
      const auth = c.get("auth");
      if (auth.via === "agent") {
        throw new HttpError(403, "forbidden", "only a person can create agent tokens");
      }
      const { effective } = await effectiveFeaturesFor(c);
      if (!effective.agent_tokens) {
        throw new HttpError(403, "feature_disabled", "agent tokens are disabled for this organization");
      }
      const body = createTokenSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
      if (body.kind === "service" && body.scopes.includes("audit")) {
        throw invalid("service agent tokens cannot be granted the audit scope");
      }
      if (body.scopes.includes("audit") && !isOrgAdmin(config, auth.user.email)) {
        throw new HttpError(403, "forbidden", "only organisation administrators can grant the audit scope");
      }
      const days = body.expires_in_days ?? DEFAULT_DIRECT_TOKEN_DAYS;
      const expiresAt = new Date(Date.now() + days * 86_400_000);
      const created = await createAgentToken(db, auth.principal, {
        name: body.name,
        scopes: body.scopes as Scope[],
        kind: body.kind,
        issuedOidcIssuer: activeOidcIssuer(config),
        expiresAt,
        ...(auth.via === "oidc" ? { expectedSessionGen: auth.user.sessionGeneration } : {}),
        isEmailAllowed: (e) =>
          emailDomainAllowed(e, config.allowedEmailDomains) &&
          (!body.scopes.includes("audit") || isOrgAdmin(config, e)),
        requireAgentTokensEnabled: { defaults: config.features },
      });
      return c.json(
        {
          token: created.rawToken,
          id: created.tokenId,
          agent_id: created.agentId,
          kind: created.kind,
          scopes: created.scopes,
          expires_at: created.expiresAt ? created.expiresAt.toISOString() : null,
        },
        201,
        { "Cache-Control": "no-store" },
      );
    });

    app.delete("/api/tokens/:id", async (c) => {
      const auth = c.get("auth");
      if (auth.via === "agent") {
        throw new HttpError(403, "forbidden", "only a person can revoke agent tokens");
      }
      const tokenId = normalizeId(c.req.param("id"), "token");
      if (!tokenId) throw invalid("invalid token id");
      await revokeAgentToken(db, auth.principal, tokenId);
      return c.json({ revoked: true }, 200, { "Cache-Control": "no-store" });
    });
  }

  const deviceStartSchema = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
  });
  const devicePollSchema = z.object({
    device_code: z.string().min(16).max(256),
  });
  const deviceResolveSchema = z.object({
    user_code: z.string().trim().min(1).max(32),
    decision: z.enum(["approve", "deny"]),
  });

  if (mountOAuthBroker) {
    app.post("/api/device/start", async (c) => {
      const org = await ensureOrg(db, { name: config.orgName });
      const overrides = await getOrgFeatureOverrides(db, org.id);
      const effective = resolveFeatureFlags(config.features, overrides);
      if (!effective.agent_tokens) {
        throw new HttpError(403, "feature_disabled", "device login is disabled for this organization");
      }
      const hasBody =
        c.req.header("content-length") !== "0" &&
        (c.req.header("content-type") !== undefined || c.req.header("content-length") !== undefined);
      const raw = hasBody ? await readJson(c.req.raw, SMALL_JSON_BYTES) : {};
      const body = deviceStartSchema.parse(raw);
      const started = await startDeviceLogin(db, {
        orgId: org.id,
        ...(body.name ? { name: body.name } : {}),
        ...(body.scopes ? { scopes: body.scopes } : {}),
      });
      return c.json(
        {
          device_code: started.deviceCode,
          user_code: started.userCode,
          verification_uri: `${config.appOrigin}/device`,
          verification_uri_complete: `${config.appOrigin}/device?code=${encodeURIComponent(started.userCode)}`,
          expires_in: started.expiresInSeconds,
          interval: started.intervalSeconds,
          scopes: started.scopes,
        },
        200,
        { "Cache-Control": "no-store" },
      );
    });

    app.post("/api/device/poll", async (c) => {
      const org = await ensureOrg(db, { name: config.orgName });
      const overrides = await getOrgFeatureOverrides(db, org.id);
      const effective = resolveFeatureFlags(config.features, overrides);
      if (!effective.agent_tokens) {
        throw new HttpError(403, "feature_disabled", "device login is disabled for this organization");
      }
      const body = devicePollSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
      const res = await pollDeviceCode(db, {
        orgId: org.id,
        deviceCode: body.device_code,
        expectedOidcIssuer: activeOidcIssuer(config),
        isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
        isAdminAllowed: (e) => isOrgAdmin(config, e),
        requireAgentTokensEnabled: { defaults: config.features },
      });
      if (res.status === "disabled") {
        throw new HttpError(403, "feature_disabled", "device login is disabled for this organization");
      }
      if (res.status === "pending") {
        return c.json({ status: "pending", interval: res.intervalSeconds }, 200, {
          "Cache-Control": "no-store",
        });
      }
      if (res.status === "approved") {
        return c.json(
          {
            status: "approved",
            token: res.rawToken,
            token_id: res.tokenId,
            agent_id: res.agentId,
            name: res.name,
            scopes: res.scopes,
            acts_for: res.actsFor,
          },
          200,
          { "Cache-Control": "no-store" },
        );
      }
      return c.json({ status: res.status }, 200, { "Cache-Control": "no-store" });
    });

    app.get("/api/device/lookup", async (c) => {
      const auth = c.get("auth");
      if (auth.via === "agent") {
        throw new HttpError(403, "forbidden", "only a person can inspect a device login code");
      }
      const { effective } = await effectiveFeaturesFor(c);
      if (!effective.agent_tokens) {
        throw new HttpError(403, "feature_disabled", "device login is disabled for this organization");
      }
      const code = c.req.query("code") ?? "";
      const view = await lookupDeviceCodeForUser(db, auth.principal, code);
      return c.json(
        {
          id: view.id,
          user_code: view.userCode,
          name: view.name,
          scopes: view.scopes,
          status: view.status,
          expires_at: view.expiresAt.toISOString(),
        },
        200,
        { "Cache-Control": "no-store" },
      );
    });

    app.post("/api/device/resolve", async (c) => {
      const auth = c.get("auth");
      if (auth.via === "agent") {
        throw new HttpError(403, "forbidden", "only a person can approve or deny a device login");
      }
      const { effective } = await effectiveFeaturesFor(c);
      if (!effective.agent_tokens) {
        throw new HttpError(403, "feature_disabled", "device login is disabled for this organization");
      }
      const body = deviceResolveSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
      const view = await resolveDeviceCode(db, auth.principal, body.user_code, body.decision, {
        isAdmin: isOrgAdmin(config, auth.user.email),
        expectedOidcIssuer: activeOidcIssuer(config),
        ...(auth.via === "oidc" ? { expectedSessionGen: auth.user.sessionGeneration } : {}),
        isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
      });
      return c.json(
        {
          id: view.id,
          user_code: view.userCode,
          name: view.name,
          scopes: view.scopes,
          status: view.status,
          expires_at: view.expiresAt.toISOString(),
        },
        200,
        { "Cache-Control": "no-store" },
      );
    });
  }

  app.get("/api/me", async (c) => {
    const d = await describePrincipal(db, principalOf(c));
    if (d.type === "user") return c.json({ type: "user", user: userJson(d.user) });
    return c.json({
      type: "agent",
      agent: { id: d.agent.id, kind: d.agent.kind, name: d.agent.name },
      scopes: d.scopes,
      token_id: d.tokenId,
      acts_for: d.actsFor ? userJson(d.actsFor) : null,
    });
  });

  // ---- Items ----

  app.post(PUBLISH_UPLOAD_PATH, async (c) => c.json(await publishUpload(ctx, c.req.raw), 201));

  app.post("/api/items", async (c) => {
    const upload = await readUpload(c, config);
    return c.json(
      await ops.publish(
        ctx,
        principalOf(c),
        upload,
        undefined,
        undefined,
        shareActorVerification(c.get("auth")),
      ),
      201,
    );
  });

  app.get("/api/dashboard", async (c) => {
    return c.json(await ops.dashboard(ctx, principalOf(c)));
  });

  app.get("/api/items", async (c) => {
    const includeParam = c.req.query("include");
    if (includeParam !== undefined && includeParam !== "" && includeParam !== "summary") {
      throw invalid("include must be summary");
    }
    return c.json(
      await ops.list(ctx, principalOf(c), {
        ...pageQuery(c),
        query: c.req.query("q"),
        kind: c.req.query("kind"),
        data_class: c.req.query("data_class"),
        collection_id: c.req.query("collection_id"),
        owner_email: c.req.query("owner"),
        scope: c.req.query("scope"),
        sort: c.req.query("sort"),
        dir: c.req.query("dir"),
        include_summary: includeParam === "summary",
      }),
    );
  });

  app.get("/api/search", async (c) => {
    const includeParam = c.req.query("include");
    if (includeParam !== undefined && includeParam !== "" && includeParam !== "summary") {
      throw invalid("include must be summary");
    }
    return c.json(
      await ops.search(ctx, principalOf(c), {
        ...pageQuery(c),
        query: c.req.query("q"),
        kind: c.req.query("kind"),
        data_class: c.req.query("data_class"),
        collection_id: c.req.query("collection_id"),
        owner_email: c.req.query("owner"),
        scope: c.req.query("scope"),
        sort: c.req.query("sort"),
        dir: c.req.query("dir"),
        include_summary: includeParam === "summary",
      }),
    );
  });

  // ---- Collections (flat sets) ----

  app.get("/api/collections", async (c) => {
    return c.json(await ops.listOrgCollections(ctx, principalOf(c)));
  });

  app.post("/api/collections", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(await ops.createOrgCollection(ctx, principalOf(c), body), 201);
  });

  app.delete("/api/collections/:id", async (c) => {
    return c.json(await ops.deleteOrgCollection(ctx, principalOf(c), ops.canonicalId(c.req.param("id"))));
  });

  app.get("/api/items/:id/collections", async (c) => {
    return c.json(await ops.getItemCollections(ctx, principalOf(c), ops.canonicalId(c.req.param("id"))));
  });

  app.put("/api/items/:id/collections", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.updateItemCollections(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), body),
    );
  });

  app.get("/api/items/:id", async (c) => {
    return c.json(await ops.get(ctx, principalOf(c), ops.canonicalId(c.req.param("id"))));
  });

  app.patch("/api/items/:id", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.rename(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), body, {
        actorVerification: shareActorVerification(c.get("auth")),
      }),
    );
  });

  app.delete("/api/items/:id", async (c) => {
    await deleteItem(deps, principalOf(c), ops.canonicalId(c.req.param("id")), {
      actorVerification: shareActorVerification(c.get("auth")),
    });
    ctx.slack?.kick(); // its Slack thread replies are replaced
    return c.json({ deleted: true });
  });

  app.get("/api/items/:id/versions", async (c) => {
    const versions = await listVersions(deps, principalOf(c), ops.canonicalId(c.req.param("id")));
    return c.json({ versions: versions.map(ops.versionJson) });
  });

  app.post("/api/items/:id/versions", async (c) => {
    const upload = await readUpload(c, config);
    return c.json(
      await ops.update(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), upload, {
        actorVerification: shareActorVerification(c.get("auth")),
      }),
      201,
    );
  });

  app.get("/api/items/:id/versions/:versionId/content", async (c) => {
    const download = c.req.query("download") === "1";
    const { item, read } = await ops.read(
      ctx,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("versionId")),
      download ? "download" : "open",
    );
    const headers: Record<string, string> = {
      ...CONTENT_SECURITY_HEADERS,
      "Content-Type": SERVED_MEDIA_TYPE[item.kind],
      "Content-Length": String(read.bytes.byteLength),
    };
    if (download) headers["Content-Disposition"] = contentDisposition("attachment", item.title, item.kind);
    else if (item.kind === "pdf")
      headers["Content-Disposition"] = contentDisposition("inline", item.title, item.kind);
    else if (item.kind !== "html") {
      headers["Content-Disposition"] = contentDisposition("attachment", item.title, item.kind);
    }
    return c.body(read.bytes as Uint8Array<ArrayBuffer>, 200, headers);
  });

  // Read-only same-origin inline PDF preview for OSS deployments (or customer-class PDFs when
  // DWS is unavailable). Refuses non-PDF kinds so HTML/Office bytes can never be framed on APP_ORIGIN.
  app.get("/api/items/:id/versions/:versionId/pdf-inline", async (c) => {
    const { item, read } = await ops.read(
      ctx,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("versionId")),
      "open",
    );
    if (item.kind !== "pdf") {
      throw invalid("inline browser preview is only available for pdf items");
    }
    return c.body(read.bytes as Uint8Array<ArrayBuffer>, 200, {
      "Content-Type": "application/pdf",
      "Content-Length": String(read.bytes.byteLength),
      "Content-Disposition": contentDisposition("inline", item.title, "pdf"),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; object-src 'self'; frame-ancestors 'self'",
      "X-Frame-Options": "SAMEORIGIN",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
  });

  /**
   * The Markdown rendition of one version (`:versionId` may be `current`), as JSON:
   * `{item_id, rendition}` with the same `rendition` as MCP `get` (ops.RenditionJson). Built on
   * first read; a delivered rendition is audited as item.open. Agent tokens only, GET only.
   */
  app.get("/api/items/:id/versions/:versionId/markdown", async (c) => {
    // Hono answers HEAD with the GET handler: that would build, and audit a read nobody got.
    if (c.req.method !== "GET") {
      return c.json(errorBody("method_not_allowed", "use GET"), 405, { Allow: "GET" });
    }
    // For agent tokens (MCP get's twin, used by hub get --markdown). A browser session's GET
    // passes no same-origin check, and a first read may send the version to a metered producer.
    if (c.get("auth").via !== "agent") {
      throw new HttpError(403, "forbidden", "the Markdown route is for agent tokens");
    }
    const versionId = ops.canonicalId(c.req.param("versionId"));
    const body = await ops.markdown(
      ctx,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      versionId === "current" ? null : versionId,
      // A reader that disconnects before the answer is not audited as having read the Markdown.
      c.req.raw.signal,
    );
    return c.json(body, 200, {
      "Cache-Control": "no-store",
      "X-Rendition-Status": body.rendition.status,
    });
  });

  /**
   * Binary renditions of one version (`:versionId` may be `current`):
   * - `/pdf`: PDF snapshot (HTML, DOCX, XLSX -> PDF via DWS build; optional HTML wait controls)
   * - `/cover`: first-page PNG cover thumbnail (HTML, PDF, DOCX, XLSX -> PNG)
   * Refuses HEAD (405) so probes never trigger a metered build or audit a read nobody received.
   */
  const serveBinaryRendition = async (
    c: Context<AuthEnv>,
    itemId: string,
    versionId: string,
    kind: ops.BinaryRenditionKind,
    cachedOnly = false,
  ) => {
    if (c.req.method !== "GET") {
      return c.json(errorBody("method_not_allowed", "use GET"), 405, { Allow: "GET" });
    }
    if (cachedOnly) {
      const answer = await ops.cachedBinaryRendition(
        ctx,
        principalOf(c),
        itemId,
        versionId === "current" ? null : versionId,
        kind,
        c.req.raw.signal,
      );
      if (answer.status === "missing") {
        return new Response(null, {
          status: 204,
          headers: {
            "Cache-Control": "private, max-age=30",
          },
        });
      }
      return new Response(answer.bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: {
          "Content-Type": answer.mediaType,
          "Content-Length": String(answer.bytes.byteLength),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
          // Always no-store on image bytes so browser cache never bypasses per-load access checks or leaks across accounts.
          "Cache-Control": "no-store",
        },
      });
    }
    const answer = await ops.binaryRendition(
      ctx,
      principalOf(c),
      itemId,
      versionId === "current" ? null : versionId,
      kind,
      c.req.raw.signal,
    );
    if (answer.status === "ready") {
      return new Response(answer.bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: {
          "Content-Type": answer.mediaType,
          "Content-Length": String(answer.bytes.byteLength),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
        },
      });
    }
    const statusMap = {
      pending: 202,
      refused: 403,
      unsupported: 501,
      not_configured: 501,
      failed: 503,
    } as const;
    return c.json(
      {
        item_id: answer.itemId,
        version_id: answer.versionId,
        status: answer.status,
        reason: answer.reason,
        retry_after: answer.retryAfter,
      },
      statusMap[answer.status],
      { "Cache-Control": "no-store" },
    );
  };

  app.get("/api/items/:id/versions/:versionId/pdf", (c) =>
    serveBinaryRendition(
      c,
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("versionId")),
      "pdf",
    ),
  );
  app.get("/api/items/:id/versions/:versionId/cover", (c) => {
    const cachedParam = c.req.query("cached");
    if (cachedParam !== undefined && cachedParam !== "0" && cachedParam !== "1") {
      throw invalid("cached must be 0 or 1");
    }
    return serveBinaryRendition(
      c,
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("versionId")),
      "cover",
      cachedParam === "1",
    );
  });

  /** An html version prepared for the sandbox; `:versionId` may be `current`. Audited as item.open. */
  app.get("/api/items/:id/versions/:versionId/render", async (c) => {
    const versionId = ops.canonicalId(c.req.param("versionId"));
    const body = await ops.render(
      ctx,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      versionId === "current" ? null : versionId,
      c.req.header("X-Hub-Comment-Anchors") === "1",
      shareActorVerification(c.get("auth")),
      c.req.raw.signal,
    );
    return c.json(body, 200, { "Cache-Control": "no-store" });
  });

  /**
   * A bridge call of the page a render mounted: people in the web app only.
   * Steps 1 (the sign-in and rule (d)) is the middleware's, step 2 (no agent token) is here,
   * before anything else is looked at or read; ops.bridgeCall makes steps 3 to 13. The answer is
   * sent with exactly the text it was measured as (never through c.json).
   */
  app.post("/api/items/:id/versions/:versionId/bridge", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent") {
      throw new HttpError(403, "forbidden", "the bridge is for people signed in to the web app");
    }
    const r = await ops.bridgeCall(ctx, auth.principal, {
      itemId: ops.canonicalId(c.req.param("id")),
      versionId: ops.canonicalId(c.req.param("versionId")),
      request: c.req.raw,
    });
    return new Response(r.body, { status: r.status, headers: r.headers });
  });

  /**
   * Bridge `files.add` endpoint: people in the web app only. Enforces admission
   * before buffering the request body and streams the upload outside any DB transaction.
   */
  app.post("/api/items/:id/versions/:versionId/bridge/files", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent") {
      throw new HttpError(403, "forbidden", "the bridge is for people signed in to the web app");
    }
    const r = await ops.bridgeAddFile(ctx, auth.principal, {
      itemId: ops.canonicalId(c.req.param("id")),
      versionId: ops.canonicalId(c.req.param("versionId")),
      request: c.req.raw,
    });
    return new Response(r.body, { status: r.status, headers: r.headers });
  });

  /**
   * Bridge `files.get` endpoint: people in the web app only, GET only. Streams
   * bytes while holding bridge file concurrency slots and the deadline timer until completion.
   */
  app.get("/api/items/:id/versions/:versionId/bridge/files/:fileId", async (c) => {
    if (c.req.method !== "GET") {
      return c.json(errorBody("method_not_allowed", "use GET"), 405, { Allow: "GET" });
    }
    const auth = c.get("auth");
    if (auth.via === "agent") {
      throw new HttpError(403, "forbidden", "the bridge is for people signed in to the web app");
    }
    return ops.bridgeGetFile(ctx, auth.principal, {
      itemId: ops.canonicalId(c.req.param("id")),
      versionId: ops.canonicalId(c.req.param("versionId")),
      fileId: ops.canonicalId(c.req.param("fileId")),
      request: c.req.raw,
    });
  });

  // ---- Hub Files tab (independent of current `files` capability approval) ----

  /** Lists an item's stored files (editor+, zero uploader identity). Works even after revocation. */
  app.get("/api/items/:id/files", async (c) => {
    return c.json(
      await ops.listFiles(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), pageQuery(c)),
      200,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  /**
   * Downloads one stored file as an attachment (editor+, GET only). Always served as
   * `application/octet-stream` with `Content-Disposition: attachment`, `nosniff`, `no-store`,
   * `sandbox` CSP and `same-origin` CORP (never active content or inline).
   */
  app.get("/api/items/:id/files/:fileId/content", async (c) => {
    if (c.req.method !== "GET") {
      return c.json(errorBody("method_not_allowed", "use GET"), 405, { Allow: "GET" });
    }
    const file = await ops.readFile(
      ctx,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("fileId")),
      c.req.raw.signal,
    );
    return c.body(file.bytes as Uint8Array<ArrayBuffer>, 200, {
      ...CONTENT_SECURITY_HEADERS,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": contentDispositionForFilename(file.name),
      "Content-Length": String(file.bytes.byteLength),
    });
  });

  /**
   * Deletes one stored file (people in person, editor+). Core refuses agent tokens before
   * reading the item, locks the item row first and verifies rank after lock, and purges
   * unreferenced blobs after commit.
   */
  app.delete("/api/items/:id/files/:fileId", async (c) => {
    return c.json(
      await ops.removeFile(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("fileId")),
      ),
    );
  });

  // ---- Artifact state HTTP API (independent of current `state` capability approval) ----

  /** Lists an item's shared state entries (viewer+, keyset paginated by key). */
  app.get("/api/items/:id/state", async (c) => {
    const q = pageQuery(c);
    const prefix = c.req.query("prefix");
    return c.json(
      await ops.listState(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), {
        ...(prefix !== undefined ? { prefix } : {}),
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
        ...(q.limit !== undefined ? { limit: q.limit } : {}),
      }),
      200,
      { "Cache-Control": "no-store" },
    );
  });

  /** Reads one artifact state key (viewer+). Returns `{ value: null, version: 0 }` if unset. */
  app.get("/api/items/:id/state/:key", async (c) => {
    return c.json(
      await ops.getState(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), c.req.param("key")),
      200,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  /** Sets one artifact state key (editor+; publish scope for agents). Supports `if_version`. */
  app.put("/api/items/:id/state/:key", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.setState(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), c.req.param("key"), body),
      200,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  /** Deletes one artifact state key (editor+; publish scope for agents). Optional `?if_version=N`. */
  app.delete("/api/items/:id/state/:key", async (c) => {
    const rawIfVersion = c.req.query("if_version");
    let ifVersion: number | undefined;
    if (rawIfVersion !== undefined && rawIfVersion !== "") {
      if (!/^\d+$/.test(rawIfVersion)) throw invalid("if_version must be a non-negative integer");
      ifVersion = Number(rawIfVersion);
    }
    return c.json(
      await ops.deleteState(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        c.req.param("key"),
        ifVersion,
      ),
      200,
      { "Cache-Control": "no-store" },
    );
  });
  /**
   * A DWS Viewer session for one pdf, xlsx or docx version (`:versionId` may be `current`), for the person
   * signed in to the web app. Always `view`: nothing in the request can ask for more. The body
   * may carry `{ "recheck": true }` after the browser failed to load the document (see
   * ViewerSessionRequest.recheck). Access is
   * checked first (the standard 404); the allowed `item.open` row is written once the session
   * exists, with the provider in its detail. Agent tokens are refused: they read bytes
   * through the content route, and every session costs a DWS credit.
   */
  app.post("/api/items/:id/versions/:versionId/viewer-session", async (c) => {
    if (c.get("auth").via === "agent") {
      throw new HttpError(403, "forbidden", "viewer sessions are for people signed in to the web app");
    }
    const provider = sessionProvider(viewers);
    if (!provider || !(await loadWebEdition(config.webDist)).nutrientViewers) {
      throw new HttpError(503, "viewer_not_configured", "the document viewer is not configured");
    }
    const versionId = ops.canonicalId(c.req.param("versionId"));
    const grant = await provider.openSession({
      principal: principalOf(c),
      itemId: ops.canonicalId(c.req.param("id")),
      versionId: versionId === "current" ? null : versionId,
      purpose: "view",
      recheck: (await readSessionFlags(c.req.raw)).recheck,
      actorVerification: shareActorVerification(c.get("auth")),
    });
    return c.json(
      {
        kind: grant.kind,
        item_id: grant.itemId,
        version_id: grant.versionId,
        session: grant.session,
        expires_at: grant.expiresAt.toISOString(),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  // ---- PDF markup ----
  // People in the web app only: an agent token gets 403 before anything is read, as for the
  // viewer session. Core checks the role (editor or owner) and audits every refusal.
  const effectivePdfMarkup = async () =>
    viewers.pdfMarkup && (await loadWebEdition(config.webDist)).nutrientViewers
      ? viewers.pdfMarkup
      : undefined;
  const requireMarkup = async (c: Context<AuthEnv>) => {
    if (c.get("auth").via === "agent") {
      throw new HttpError(403, "forbidden", "PDF markup is for people signed in to the web app");
    }
    const markup = await effectivePdfMarkup();
    if (!markup) throw new HttpError(503, "viewer_not_configured", "the PDF viewer is not configured");
    return markup;
  };
  const workingCopyJson = (w: WorkingCopyView) => ({
    id: w.id,
    base_version_id: w.baseVersionId,
    base_version_number: w.baseVersionNumber,
    current_version_id: w.currentVersionId,
    current_version_number: w.currentVersionNumber,
    stale: w.stale,
    created_at: w.createdAt.toISOString(),
    created_by_user_id: w.createdByUserId,
    last_saved_at: iso(w.lastSavedAt),
    saves: w.saves,
  });

  /**
   * An edit session on the item's working copy: `read`, `write`, `download` for an editor or
   * owner, created from the current version when there is none. The body may carry
   * `{ "recheck": true }` after the editor failed to load, as for the viewer session.
   */
  const editSessionJson = (
    grant: Awaited<ReturnType<NonNullable<typeof viewers.pdfMarkup>["openEditSession"]>>,
  ) => ({
    item_id: grant.itemId,
    created: grant.created,
    working_copy: workingCopyJson(grant.workingCopy),
    session_ref: grant.sessionRef,
    renewal: grant.renewal,
    session: grant.session,
    expires_at: grant.expiresAt.toISOString(),
  });
  app.post("/api/items/:id/edit-session", async (c) => {
    const markup = await requireMarkup(c);
    const flags = await readSessionFlags(c.req.raw);
    const grant = await markup.openEditSession({
      principal: principalOf(c),
      itemId: ops.canonicalId(c.req.param("id")),
      recheck: flags.recheck,
      renewal: flags.renewal,
      actorVerification: shareActorVerification(c.get("auth")),
    });
    return c.json(editSessionJson(grant), 200, { "Cache-Control": "no-store" });
  });

  /**
   * A renewal of an edit session on one working copy (fix-editor-state): `{ "session_ref" }` of
   * the session it replaces. Only for that copy: when it is no longer the item's live copy the
   * answer is 409 working_copy_gone and nothing is created. A route of its own, so a hub from
   * before it answers 404 instead of opening a new copy during a rolling deploy.
   */
  app.post("/api/items/:id/working-copy/:workingCopyId/renewal", async (c) => {
    const markup = await requireMarkup(c);
    const wc = ops.canonicalId(c.req.param("workingCopyId"));
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(wc)) throw invalid("invalid working copy id");
    const body = (await readJson(c.req.raw, SMALL_JSON_BYTES)) as { session_ref?: unknown } | null;
    const ref = body?.session_ref;
    if (typeof ref !== "string" || ref.length > 100) throw invalid("session_ref is required");
    const grant = await markup.openEditSession({
      principal: principalOf(c),
      itemId: ops.canonicalId(c.req.param("id")),
      renewal: { sessionRef: ref, workingCopyId: wc },
      actorVerification: shareActorVerification(c.get("auth")),
    });
    return c.json(editSessionJson(grant), 200, { "Cache-Control": "no-store" });
  });

  /**
   * The item's working copy as the hub records it: editor or owner, people only, no call to
   * DWS. The open editor asks every 20 s and on focus, naming its copy (`working_copy_id`), to
   * learn whether it ended (and why) or its base moved; the item page asks once to show that
   * markup is in progress.
   */
  app.get("/api/items/:id/working-copy", async (c) => {
    try {
      return await workingCopyStatus(c);
    } catch (err) {
      // This route's own refusals say so (`answered_by`), the same for a missing item and one
      // the caller cannot open, so an editor can tell them from a hub without the route (a
      // rolling deploy), which it must not take for lost access.
      const r = toErrorResponse(err);
      if (r.status !== 403 && r.status !== 404) throw err;
      const body = r.body as { error: Record<string, unknown> };
      return c.json(
        { error: { ...body.error, answered_by: "working-copy-status" } },
        r.status,
        r.headers ?? {},
      );
    }
  });
  const workingCopyStatus = async (c: Context<AuthEnv>) => {
    if (c.get("auth").via === "agent") await requireMarkup(c); // an agent token: 403 before anything is read
    const markup = await effectivePdfMarkup();
    const saveId = c.req.query("save_id");
    // Without a provider only a question about a save is answered: an open editor's poll (no
    // save_id) from a page loaded on a hub with the viewer keeps its 503 and asks again, so a
    // mixed deploy never tells it that its live copy is gone (Codex round 1). Before the other
    // checks, so such a hub answers 503 to every request without save_id.
    if (!markup && saveId === undefined) await requireMarkup(c);
    const asked = ops.canonicalId(c.req.query("working_copy_id"));
    if (asked !== undefined && !/^[A-Za-z0-9_-]{1,100}$/.test(asked))
      throw invalid("invalid working_copy_id");
    requireSameUser(c, ops.canonicalId(c.req.query("as_user")));
    const principal = principalOf(c);
    const itemId = ops.canonicalId(c.req.param("id")) ?? "";
    // A database read only. Without a markup provider (the viewer switched off, or a hub of a
    // mixed deploy) it still answers what was asked about a copy and a save, so a page can confirm
    // a save that recorded (C113 for the save route); it reports no working
    // copy, since none can be opened here. The copy's liveness is read under the DWS provider,
    // the only one markup has, so a copy still live elsewhere is never reported ended.
    const s = markup
      ? await markup.status(principal, itemId, asked ?? null, saveId ?? null)
      : await getWorkingCopyStatus(deps, principal, itemId, {
          provider: DWS_VIEWER_PROVIDER,
          workingCopyId: asked ?? null,
          saveId: saveId ?? null,
        });
    const shown = markup ? s : { ...s, workingCopy: null, startedBy: null, lastOpenedAt: null };
    return c.json(
      {
        working_copy: shown.workingCopy ? workingCopyJson(shown.workingCopy) : null,
        started_by: shown.startedBy,
        last_opened_at: iso(shown.lastOpenedAt),
        asked: s.asked
          ? {
              id: s.asked.id,
              live: s.asked.live,
              end_reason: s.asked.endReason,
              ...(s.asked.save
                ? {
                    save: {
                      save_id: s.asked.save.saveId,
                      recorded: s.asked.save.recorded
                        ? { version_id: s.asked.save.recorded.id, number: s.asked.save.recorded.number }
                        : null,
                    },
                  }
                : {}),
            }
          : null,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  };

  /**
   * Saves the working copy as a new version. `over_version_id` saves a stale copy over the
   * item's current version, which it must name; 409 `working_copy_stale` names it.
   * `/working-copy/saves` requires `save_id` and is what the web app sends: a hub from before
   * save ids answers it 404, so during a rolling deploy a browser never repeats a save to a hub
   * that would save it a second time. `/working-copy/save` stays for older pages; `save_id` is
   * optional there.
   */
  const saveJson = (saved: SavedWorkingCopy) => ({
    version: ops.versionJson(saved.version),
    working_copy: workingCopyJson(saved.workingCopy),
    already_saved: saved.alreadySaved,
  });
  const saveRoute = (requireSaveId: boolean) => async (c: Context<AuthEnv>) => {
    if (c.get("auth").via === "agent") await requireMarkup(c); // an agent token: 403 before anything is read
    const body = saveWorkingCopySchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    if (requireSaveId && !body.save_id) throw invalid("save_id is required");
    requireSameUser(c, body.as_user);
    if (!(await effectivePdfMarkup()) && body.save_id) {
      // Markup cannot be saved here, but a repeat of a save that recorded (on another hub, or
      // before the viewer was switched off) is still told its version, not a refusal that says
      // nothing about it.
      const done = await findRecordedWorkingCopySave(
        deps,
        principalOf(c),
        ops.canonicalId(c.req.param("id")) ?? "",
        {
          workingCopyId: body.working_copy_id,
          saveId: body.save_id,
        },
      );
      if (done) return c.json(saveJson(done), 200);
    }
    const markup = await requireMarkup(c);
    // The request's signal: a client that goes away stops a save that has not recorded yet, so
    // it gives its lease back instead of recording after nobody is waiting (core bounds the
    // rest with WORKING_COPY_SAVE_DEADLINE_MS).
    const saved = await markup.save(
      principalOf(c),
      ops.canonicalId(c.req.param("id")) ?? "",
      {
        workingCopyId: body.working_copy_id,
        overVersionId: ops.canonicalId(body.over_version_id) ?? null,
        message: body.message ?? null,
        saveId: body.save_id ?? null,
      },
      {
        signal: c.req.raw.signal,
        actorVerification: shareActorVerification(c.get("auth")),
      },
    );
    // 200 when save_id named a save that had already recorded: nothing was saved this time.
    return c.json(saveJson(saved), saved.alreadySaved ? 200 : 201);
  };
  app.post("/api/items/:id/working-copy/saves", saveRoute(true));
  app.post("/api/items/:id/working-copy/save", saveRoute(false));

  /**
   * Compares two PDF versions' annotation state: marks added, removed and changed, and form
   * values. Viewer or above, audited as `version.compare`. A version with no saved state uses the
   * state recorded for it, else is read from its cached copy at DWS when one is stored (and that
   * state recorded); nothing is uploaded to DWS.
   */
  const compareRate = opts.compareRate ?? new PerCallerRate(COMPARES_PER_WINDOW, COMPARE_WINDOW_MS);
  app.get("/api/items/:id/compare", async (c) => {
    // Hono answers HEAD with the GET handler: that would spend an allowance, read the provider
    // and audit a comparison nobody received (wave-1 review), as the Markdown route also refuses.
    if (c.req.method !== "GET") {
      return c.json(errorBody("method_not_allowed", "use GET"), 405, { Allow: "GET" });
    }
    const from = ops.canonicalId(c.req.query("from"));
    const to = ops.canonicalId(c.req.query("to"));
    if (!from || !to) throw invalid("from and to must name two versions");
    const who = principalOf(c);
    const retryAfter = compareRate.take(who.kind === "user" ? `u:${who.userId}` : `a:${who.agentId}`);
    if (retryAfter > 0)
      throw new HttpError(429, "too_many_compares", "too many comparisons; try again in a moment", {
        "Retry-After": String(retryAfter),
      });
    const r = await compareVersions(deps, principalOf(c), ops.canonicalId(c.req.param("id")), from, to, {
      ...(opts.dws ? { store: opts.dws } : {}),
    });
    const side = (x: VersionComparison["from"]) => ({
      version_id: x.versionId,
      number: x.number,
      source: x.source,
    });
    const ann = (a: AnnotationSummary) => ({
      name: a.name,
      type: a.type,
      page_index: a.pageIndex,
      creator_name: a.creatorName,
      text: a.text,
    });
    return c.json({
      item_id: r.itemId,
      from: side(r.from),
      to: side(r.to),
      comparable: r.comparable,
      added: r.added.map(ann),
      removed: r.removed.map(ann),
      changed: r.changed.map((a) => ({ ...ann(a), fields: a.fields })),
      unchanged: r.unchanged,
      matched_by_content: r.matchedByContent,
      form_fields: r.formFields,
      omitted: r.omitted,
    });
  });

  /** Discards the working copy and its unsaved markup (question 4: any editor or owner). */
  app.delete("/api/items/:id/working-copy/:workingCopyId", async (c) => {
    const markup = await requireMarkup(c);
    await markup.discard(
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("workingCopyId")),
      { actorVerification: shareActorVerification(c.get("auth")) },
    );
    return c.json({ discarded: true });
  });

  /** The owner's interactive opt-in. Core refuses every agent token and every non-owner. */
  // Post an existing item to a Slack channel. 409 slack_post_refused with the reason.
  app.post("/api/items/:id/slack-posts", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.postToSlack(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        body,
        shareActorVerification(c.get("auth")),
      ),
      201,
    );
  });

  app.put("/api/items/:id/render-mode", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.setRenderMode(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        body,
        shareActorVerification(c.get("auth")),
      ),
    );
  });

  // The owner approves or revokes the page's capabilities.
  // The body is read only after an agent token has been refused (check 1 is first).
  app.put("/api/items/:id/capabilities", async (c) => {
    const readBody = () => readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.setCapabilities(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        readBody,
        shareActorVerification(c.get("auth")),
      ),
    );
  });

  app.post("/api/items/:id/restore", async (c) => {
    const body = restoreSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    const version = await restoreVersion(
      deps,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      body.version_id,
      {
        ...(body.message !== undefined ? { message: body.message } : {}),
        actorVerification: shareActorVerification(c.get("auth")),
      },
    );
    return c.json({ version: ops.versionJson(version) }, 201);
  });

  // ---- Sharing ----

  // The share dialog's people picker: Slack directory when configured, falling back
  // to registered users in Postgres strictly scoped to the caller's organisation. People only;
  // not audited; rate-limited per person.
  const peopleRate =
    opts.peopleRate ?? new PerCallerRate(PEOPLE_SEARCHES_PER_WINDOW, PEOPLE_SEARCH_WINDOW_MS);
  app.get("/api/people", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent") throw new HttpError(403, "forbidden", "agent tokens cannot search people");
    const query = (c.req.query("q") ?? "").trim();
    if (query.length > PEOPLE_QUERY_MAX) throw invalid(`q must be at most ${PEOPLE_QUERY_MAX} characters`);
    const retryAfter = peopleRate.take(auth.principal.userId);
    if (retryAfter > 0)
      throw new HttpError(429, "too_many_searches", "too many searches; try again in a moment", {
        "Retry-After": String(retryAfter),
      });
    if (query.normalize("NFKC").length < PEOPLE_QUERY_MIN) {
      return c.json({ available: true, people: [] }, 200, { "Cache-Control": "no-store" });
    }
    if (slackEvents && config.slack) {
      // A sweep never rejects; a slow one is not waited for, and the answer comes from what is cached.
      await Promise.race([
        slackEvents.directory.ensureSwept(),
        new Promise((resolve) => setTimeout(resolve, PEOPLE_SWEEP_WAIT_MS).unref()),
      ]);
      const foldedQ = query.normalize("NFKC").toLowerCase();
      const allSlackMembers = slackEvents.directory.members();
      const candidateSlackIds: string[] = [];
      const candidateEmails: string[] = [];
      for (const m of allSlackMembers) {
        const slackEmail = slackEvents.nutrientEmail(m);
        if (!slackEmail) continue;
        if (
          m.realName.normalize("NFKC").toLowerCase().includes(foldedQ) ||
          m.displayName.normalize("NFKC").toLowerCase().includes(foldedQ) ||
          slackEmail.normalize("NFKC").toLowerCase().includes(foldedQ)
        ) {
          candidateSlackIds.push(m.id);
          candidateEmails.push(slackEmail);
        }
      }
      const { bySlackUserId, protectedEmails, revokedSlackUserIds } = await listSlackTeamIdentityBindings(
        db,
        auth.orgId,
        config.slack.teamId,
        { slackUserIds: candidateSlackIds, emails: candidateEmails, emailQuery: query },
      );
      const candidateIdSet = new Set([...candidateSlackIds, ...bySlackUserId.keys()]);
      const candidateMembers = allSlackMembers.filter((m) => candidateIdSet.has(m.id));
      const requireBinding = config.authMode === "oidc";
      const slackMatches = searchPeople(
        candidateMembers,
        slackEvents.nutrientEmail,
        query,
        PEOPLE_RESULTS_MAX,
        {
          boundUsers: bySlackUserId,
          protectedEmails,
          revokedSlackUserIds,
          isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
          requireBinding,
        },
      );
      if (requireBinding) {
        // On OIDC deployments, also include registered org users not yet bound in Slack (each
        // carrying their immutable Hub user_id so sharing never relies on mutable Slack emails).
        const seenIds = new Set(
          slackMatches.map((p) => p.user_id).filter((id): id is string => typeof id === "string"),
        );
        const orgUsers = await searchOrgUsers(
          db,
          auth.orgId,
          query,
          PEOPLE_RESULTS_MAX,
          config.allowedEmailDomains,
        );
        const merged = [...slackMatches];
        for (const u of orgUsers) {
          if (merged.length >= PEOPLE_RESULTS_MAX) break;
          if (seenIds.has(u.userId)) continue;
          seenIds.add(u.userId);
          merged.push({ email: u.email, name: u.name, user_id: u.userId });
        }
        return c.json({ available: true, people: merged }, 200, { "Cache-Control": "no-store" });
      }
      return c.json({ available: true, people: slackMatches }, 200, { "Cache-Control": "no-store" });
    }
    const orgPeople = await searchOrgUsers(
      db,
      auth.orgId,
      query,
      PEOPLE_RESULTS_MAX,
      config.allowedEmailDomains,
    );
    return c.json(
      {
        available: true,
        people: orgPeople.map((p) => ({ email: p.email, name: p.name, user_id: p.userId })),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.get("/api/items/:id/grants", async (c) => {
    return c.json(
      ops.sharingJson(await listGrants(deps, principalOf(c), ops.canonicalId(c.req.param("id")))),
    );
  });

  /** Several sharing changes at once (the same operation as the MCP `share` tool). */
  app.post("/api/items/:id/share", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.share(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        body,
        shareActorVerification(c.get("auth")),
      ),
    );
  });

  app.put("/api/items/:id/grants", async (c) => {
    const body = grantSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    const id = ops.canonicalId(c.req.param("id"));
    const p = body.principal;
    const actorVerification = shareActorVerification(c.get("auth"));
    if (p.type === "user") {
      ops.assertShareableEmail(config, p.email);
      const r = await setGrantForEmail(deps, principalOf(c), id, {
        email: p.email,
        role: body.role,
        actorVerification,
      });
      return c.json({ before: r.before, after: r.after, user_id: r.userId, invited: r.invited });
    }
    const principalId = p.type === "agent" ? p.id : await orgIdOf(c);
    const r = await setGrant(deps, principalOf(c), id, {
      principalType: p.type,
      principalId,
      role: body.role,
      actorVerification,
    });
    return c.json({ before: r.before, after: r.after });
  });

  app.delete("/api/items/:id/grants", async (c) => {
    const body = ungrantSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    const id = ops.canonicalId(c.req.param("id"));
    const p = body.principal;
    const actorVerification = shareActorVerification(c.get("auth"));
    const removed =
      p.type === "user"
        ? await removeGrantForEmail(deps, principalOf(c), id, { email: p.email, actorVerification })
        : await removeGrant(deps, principalOf(c), id, {
            principalType: p.type,
            principalId: p.type === "agent" ? p.id : await orgIdOf(c),
            actorVerification,
          });
    return c.json({ removed });
  });

  app.put("/api/items/:id/link", async (c) => {
    const body = linkSchema.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    const r = await setLinkMode(deps, principalOf(c), ops.canonicalId(c.req.param("id")), {
      ...body,
      actorVerification: shareActorVerification(c.get("auth")),
    });
    return c.json({ link: { mode: r.mode, role: r.role } });
  });

  app.get("/api/items/:id/audit", async (c) => {
    const views = c.req.query("views");
    if (views !== undefined && views !== "show" && views !== "hide")
      throw invalid("views must be show or hide");
    const page = await listItemAuditEvents(deps, principalOf(c), ops.canonicalId(c.req.param("id")), {
      ...pageQuery(c),
      hideViews: views === "hide",
    });
    // Additive for the web app: who a sharing event was about (see subjects.ts).
    const subjects = await resolveSubjects(db, await orgIdOf(c), page.entries);
    return c.json({
      events: page.entries.map((e, i) => ({ ...ops.auditEventJson(e), subject: subjects[i] ?? null })),
      next_cursor: page.nextCursor,
    });
  });

  // ---- Comments (the same operations as the MCP `comments` and `wait` tools) ----

  app.get("/api/items/:id/comments", async (c) => {
    return c.json(
      await ops.listComments(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), {
        ...pageQuery(c),
        status: c.req.query("status"),
        thread_id: ops.canonicalId(c.req.query("thread_id")),
      }),
    );
  });

  /**
   * Numbers and the caller's own role, never text: what the Comments tab polls while it is visible, to
   * list again (audited) only when something changed. Not audited when allowed.
   */
  app.get("/api/items/:id/comments/activity", async (c) => {
    return c.json(
      await ops.getCommentActivity(ctx, principalOf(c), ops.canonicalId(c.req.param("id"))),
      200,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  app.get("/api/items/:id/versions/:versionId/comment-anchors", async (c) => {
    return c.json(
      await ops.getCommentAnchors(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("versionId")),
      ),
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.post("/api/items/:id/comments", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.startCommentThread(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), body),
      201,
    );
  });

  /**
   * Blocks until there is feedback on the item for the caller, up to `timeout_seconds` (1–50,
   * default 30). The client's disconnect (the request's signal) ends the wait.
   */
  app.get("/api/items/:id/comments/wait", async (c) => {
    const timeout = c.req.query("timeout_seconds");
    if (timeout !== undefined && !/^\d{1,3}$/.test(timeout)) {
      throw invalid("timeout_seconds must be an integer from 1 to 50");
    }
    const since = c.req.query("since");
    return c.json(
      await ops.waitForComments(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        {
          ...(since !== undefined && since !== "" ? { since } : {}),
          ...(timeout !== undefined ? { timeoutSeconds: Number(timeout) } : {}),
        },
        c.req.raw.signal,
      ),
    );
  });

  app.post("/api/items/:id/comments/:threadId/replies", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.replyToComment(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("threadId")),
        body,
      ),
      201,
    );
  });

  app.put("/api/items/:id/comments/:threadId/resolved", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.setCommentResolved(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("threadId")),
        body,
      ),
    );
  });

  app.put("/api/items/:id/comments/:threadId/comments/:commentId", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.changeComment(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("threadId")),
        ops.canonicalId(c.req.param("commentId")),
        body,
      ),
    );
  });

  app.delete("/api/items/:id/comments/:threadId", async (c) => {
    return c.json(
      await ops.removeThread(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("threadId")),
      ),
    );
  });

  app.delete("/api/items/:id/comments/:threadId/comments/:commentId", async (c) => {
    return c.json(
      await ops.removeComment(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("threadId")),
        ops.canonicalId(c.req.param("commentId")),
      ),
    );
  });

  // ---- Version approvals / sign-offs ----

  const versionAlertChange = z.union([
    z.object({ muted: z.boolean(), as_user: ops.entityIdSchema.optional() }).strict(),
    z
      .object({
        dismiss_version_id: ops.entityIdSchema.refine((id) => normalizeId(id) !== null),
        as_user: ops.entityIdSchema.optional(),
      })
      .strict(),
  ]);
  app.post("/api/items/:id/version-alerts", async (c) => {
    const body = versionAlertChange.parse(await readJson(c.req.raw, SMALL_JSON_BYTES));
    requireSameUser(c, body.as_user);
    await updateVersionAlerts(
      deps,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      "muted" in body ? { muted: body.muted } : { dismissVersionId: body.dismiss_version_id },
    );
    return c.json({ ok: true });
  });

  app.get("/api/items/:id/approvals", async (c) => {
    const versionId = ops.canonicalId(c.req.query("version_id"));
    const summaryParam = c.req.query("summary");
    const summaryOnly = summaryParam === "1" || summaryParam === "true";
    return c.json(
      await ops.listItemApprovals(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), {
        ...(versionId ? { versionId } : {}),
        ...(summaryOnly ? { summaryOnly: true } : {}),
      }),
    );
  });

  app.post("/api/items/:id/approvals", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.requestItemApproval(ctx, principalOf(c), ops.canonicalId(c.req.param("id")), body),
      201,
    );
  });

  app.post("/api/items/:id/approvals/:approvalId/decide", async (c) => {
    const body = await readJson(c.req.raw, SMALL_JSON_BYTES);
    return c.json(
      await ops.decideItemApproval(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("approvalId")),
        body,
      ),
    );
  });

  app.delete("/api/items/:id/approvals/:approvalId", async (c) => {
    return c.json(
      await ops.cancelItemApproval(
        ctx,
        principalOf(c),
        ops.canonicalId(c.req.param("id")),
        ops.canonicalId(c.req.param("approvalId")),
      ),
    );
  });

  // ---- Invited external guests ----

  const guestInviteSchema = z.strictObject({
    email: z.string().trim().min(3).max(254),
    display_name: z.string().trim().max(120).optional(),
    expires_in_days: z.number().int().min(1).max(90).optional(),
    allow_download: z.boolean().optional(),
    watermark_text: z.string().trim().max(120).nullable().optional(),
  });
  const pinnedInviteSchema = guestInviteSchema.extend({ version_id: ops.entityIdSchema });

  const guestInviteJson = (inv: Awaited<ReturnType<typeof getGuestInviteState>>["invites"][number]) => ({
    id: inv.id,
    item_id: inv.itemId,
    ...(inv.pinnedVersionId
      ? { pinned_version_id: inv.pinnedVersionId, pinned_version_number: inv.pinnedVersionNumber }
      : {}),
    ...(inv.canResume !== undefined ? { can_resume: inv.canResume } : {}),
    email: inv.email,
    display_name: inv.displayName,
    allow_download: inv.allowDownload,
    watermark_text: inv.watermarkText,
    status: inv.status,
    expires_at: inv.expiresAt.toISOString(),
    revoked_at: inv.revokedAt ? inv.revokedAt.toISOString() : null,
    created_at: inv.createdAt.toISOString(),
    last_accessed_at: inv.lastAccessedAt ? inv.lastAccessedAt.toISOString() : null,
  });

  app.get("/api/items/:id/guests", async (c) => {
    const state = await getGuestInviteState(deps, principalOf(c), ops.canonicalId(c.req.param("id")));
    return c.json({
      invites: state.invites.map(guestInviteJson),
      pinnable_version_id: state.pinnableVersionId,
    });
  });

  const inviteGuest = (pin: boolean) => async (c: Context<AuthEnv>) => {
    const { effective } = await effectiveFeaturesFor(c);
    if (!effective.guest_links) {
      throw new HttpError(403, "feature_disabled", "external guest links are disabled for this organisation");
    }
    const raw = await readJson(c.req.raw, SMALL_JSON_BYTES);
    const body = pin ? pinnedInviteSchema.parse(raw) : guestInviteSchema.parse(raw);
    const created = await createGuestInvite(
      deps,
      principalOf(c),
      ops.canonicalId(c.req.param("id")) ?? "",
      {
        email: body.email,
        ...("version_id" in body && typeof body.version_id === "string"
          ? { pinnedVersionId: body.version_id }
          : {}),
        displayName: body.display_name,
        expiresInDays: body.expires_in_days,
        allowDownload: body.allow_download,
        watermarkText: body.watermark_text,
        actorVerification: shareActorVerification(c.get("auth")),
      },
      {
        canPreview: (item) => ops.hasGuestPdfPreview(ctx.renditions, item.kind, item.dataClass),
      },
    );
    return c.json(
      {
        invite: guestInviteJson(created.invite),
        url: `${config.appOrigin}/g/${encodeURIComponent(created.token)}`,
      },
      201,
      { "Cache-Control": "no-store" },
    );
  };
  // A pre-pin server would discard an unfamiliar JSON field and create a latest
  // link. A separate route fails closed when a stale server receives this request.
  app.post("/api/items/:id/guests", inviteGuest(false));
  app.post("/api/items/:id/guests/pinned", inviteGuest(true));

  app.post("/api/items/:id/guests/:inviteId/resume", async (c) => {
    const { effective } = await effectiveFeaturesFor(c);
    if (!effective.guest_links) throw new HttpError(403, "feature_disabled", "guest links are disabled");
    const invite = await resumeGuestInvite(
      deps,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("inviteId")),
      shareActorVerification(c.get("auth")),
    );
    return c.json({ invite: guestInviteJson(invite) });
  });

  app.delete("/api/items/:id/guests/:inviteId", async (c) => {
    const revoked = await revokeGuestInvite(
      deps,
      principalOf(c),
      ops.canonicalId(c.req.param("id")),
      ops.canonicalId(c.req.param("inviteId")),
      { actorVerification: shareActorVerification(c.get("auth")) },
    );
    return c.json({ invite: guestInviteJson(revoked) });
  });

  // Isolated public guest endpoints: strictly scoped to ONE invited item; zero org directory,
  // zero owner info, zero comments, zero internal connectors, static-only HTML rendering.
  app.get("/api/guest/:token/item", async (c) => {
    const access = await resolveGuestAccess(deps, c.req.param("token"), { auditOpen: false });
    return c.json(
      {
        item: {
          id: access.item.id,
          title: access.item.title,
          kind: access.item.kind,
          version_id: access.item.versionId,
          version_number: access.item.versionNumber,
          updated_at: access.item.updatedAt.toISOString(),
        },
        guest: {
          email: access.email,
          display_name: access.displayName,
          allow_download: access.allowDownload,
          watermark_text: access.watermarkText,
          expires_at: access.expiresAt.toISOString(),
        },
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  // Guests can see only the selected version. Recheck the link after the worker finishes,
  // including on refusal, before returning either the preview or its fallback card.
  async function prepareGuestHtml(rawToken: string, signal: AbortSignal) {
    let versionId: string | undefined;
    let release: (() => void) | undefined;
    let html: string | undefined;
    let unavailable: HttpError | undefined;
    try {
      // Retain the version for reauthorization, not the blob, while the worker runs.
      const { orgId, item, source } = await readGuestVersionBytes(deps, rawToken, {
        forDownload: false,
        async beforeRead(access, size) {
          if (access.item.kind !== "html") throw invalid("guest render is for html items only");
          versionId = access.item.versionId;
          release = await reservePreviewInput(size, signal);
        },
      }).then(({ access, bytes }) => ({
        orgId: access.orgId,
        item: access.item,
        source: new TextDecoder().decode(bytes),
      }));
      const prepared = await prepareHubHtml(source, { mode: "static" }, signal, {
        orgId,
        itemId: item.id,
        versionId: item.versionId,
        dataClass: item.dataClass,
        audience: "guest",
      });
      html = prepared.html;
    } catch (err) {
      if (err instanceof HtmlRenderError) unavailable = ops.renderUnavailable(ctx, err);
      else if (!(err instanceof StaticSanitiseError)) throw err;
    } finally {
      release?.();
    }
    const access = await resolveGuestAccess(deps, rawToken, { auditOpen: false });
    if (access.item.versionId !== versionId) throw new NotFoundError("guest link");
    return { access, html, unavailable };
  }

  app.get("/api/guest/:token/render", async (c) => {
    const { access, html, unavailable } = await prepareGuestHtml(c.req.param("token"), c.req.raw.signal);
    if (unavailable) throw unavailable;
    if (html === undefined) throw ops.CANNOT_RENDER_STATIC;
    return c.json(
      {
        version_id: access.item.versionId,
        render_mode: "static" as const,
        html,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.get("/api/guest/:token/content", async (c) => {
    const wantsDownload = c.req.query("download") === "1";
    const data = await readGuestVersionBytes(deps, c.req.param("token"), { forDownload: wantsDownload });
    // HTML is never served inline on the app origin (only as download attachment when allowed).
    if (data.access.item.kind === "html" && !wantsDownload) {
      throw invalid("html guest items open via /g/:token or /api/guest/:token/render");
    }
    if (!wantsDownload && data.access.item.kind !== "pdf" && !data.access.allowDownload) {
      throw new HttpError(403, "forbidden", "downloading is disabled for this guest link");
    }
    const disposition = contentDisposition(
      wantsDownload ? "attachment" : "inline",
      data.access.item.title,
      data.access.item.kind,
    );
    const isInlinePdf = !wantsDownload && data.access.item.kind === "pdf";
    return new Response(data.bytes as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        "Content-Type": data.mediaType,
        "Content-Length": String(data.bytes.byteLength),
        "Content-Disposition": disposition,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
        ...(isInlinePdf
          ? {
              "Content-Security-Policy": "default-src 'none'; object-src 'self'; frame-ancestors 'self'",
              "X-Frame-Options": "SAMEORIGIN",
              "Cross-Origin-Resource-Policy": "same-origin",
            }
          : {}),
      },
    });
  });

  app.get("/api/guest/:token/preview", async (c) => {
    const { access, answer } = await ops.guestPdfPreview(ctx, c.req.param("token"), {
      auditOpen: true,
      signal: c.req.raw.signal,
    });
    if (answer.status === "ready") {
      return new Response(answer.bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Length": String(answer.bytes.byteLength),
          "Content-Disposition": contentDisposition("inline", access.item.title, "pdf"),
          "Content-Security-Policy": "default-src 'none'; object-src 'self'; frame-ancestors 'self'",
          "X-Frame-Options": "SAMEORIGIN",
          "Cross-Origin-Resource-Policy": "same-origin",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        },
      });
    }
    const statusMap = {
      pending: 202,
      refused: 403,
      unsupported: 501,
      not_configured: 501,
      failed: 503,
    } as const;
    return c.json(
      {
        status: answer.status,
        reason: answer.reason,
        retry_after: answer.retryAfter,
      },
      statusMap[answer.status],
      { "Cache-Control": "no-store" },
    );
  });

  app.get("/g/:token", async (c) => {
    const rawToken = c.req.param("token");
    let access = await resolveGuestAccess(deps, rawToken, { auditOpen: false });
    let staticHtml: string | undefined;
    let retryHtml = false;
    let previewStatus: GuestPreviewStatus | undefined;
    if (access.item.kind === "html") {
      const prepared = await prepareGuestHtml(rawToken, c.req.raw.signal);
      access = prepared.access;
      staticHtml = prepared.html;
      retryHtml = prepared.unavailable?.status === 503;
    } else if (
      (access.item.kind === "docx" || access.item.kind === "xlsx") &&
      ops.hasGuestPdfPreview(ctx.renditions, access.item.kind, access.item.dataClass)
    ) {
      const { access: liveAccess, answer } = await ops.guestPdfPreview(ctx, rawToken, {
        auditOpen: false,
        includeBytes: false,
        signal: c.req.raw.signal,
      });
      access = liveAccess;
      previewStatus =
        answer.status === "ready" ? "ready" : answer.status === "pending" ? "pending" : "unavailable";
    }
    const html = renderGuestPage({
      access,
      rawToken,
      brandName: config.brandName,
      showAttribution: config.guestAttribution,
      retryHtml,
      ...(staticHtml !== undefined ? { staticHtml } : {}),
      ...(previewStatus !== undefined ? { previewStatus } : {}),
    });
    return c.body(html, 200, {
      ...guestPageHeaders(),
      "Content-Type": "text/html; charset=utf-8",
    });
  });

  // ---- Live multi-user presence (hub-side only, outside sandbox) ----

  const presenceBodySchema = z.object({
    mode: z.enum(["viewing", "editing"]).optional(),
  });

  app.get("/api/items/:id/presence", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent") {
      throw new HttpError(403, "forbidden", "presence is for people signed in to the web app");
    }
    const item = await getItem(deps, auth.principal, ops.canonicalId(c.req.param("id")));
    return c.json({ item_id: item.id, viewers: presence.list(auth.orgId, item.id) }, 200, {
      "Cache-Control": "no-store",
    });
  });

  app.post("/api/items/:id/presence", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent") {
      throw new HttpError(403, "forbidden", "presence is for people signed in to the web app");
    }
    const raw = await readJson(c.req.raw, SMALL_JSON_BYTES).catch(() => ({}));
    const parsed = presenceBodySchema.parse(raw ?? {});
    const item = await getItem(deps, auth.principal, ops.canonicalId(c.req.param("id")));
    const requested: PresenceMode = parsed.mode ?? "viewing";
    // Only editors/owners may advertise editing mode.
    const effectiveMode: PresenceMode =
      requested === "editing" && (item.role === "editor" || item.role === "owner") ? "editing" : "viewing";
    const viewersList = presence.heartbeat(auth.orgId, item.id, {
      userId: auth.user.id,
      name: auth.user.displayName,
      email: auth.user.email,
      role: item.role,
      mode: effectiveMode,
    });
    return c.json({ item_id: item.id, viewers: viewersList }, 200, { "Cache-Control": "no-store" });
  });

  app.delete("/api/items/:id/presence", async (c) => {
    const auth = c.get("auth");
    if (auth.via === "agent") {
      throw new HttpError(403, "forbidden", "presence is for people signed in to the web app");
    }
    presence.leave(auth.orgId, ops.canonicalId(c.req.param("id")), auth.user.id);
    return c.body(null, 204);
  });

  // ---- The web app: pages and their assets (see web.ts) ----

  const page = async (c: Context<AuthEnv>) => {
    const [result, webEdition] = await Promise.all([loadPage(config), loadWebEdition(config.webDist)]);
    const headers = pageHeaders(config, {
      pdfViewer: viewers.pdf !== undefined && webEdition.nutrientViewers,
    });
    if (result.status === 200) {
      return c.body(result.html, 200, { ...headers, "Content-Type": "text/html; charset=utf-8" });
    }
    return c.body(result.text, result.status, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
  };
  const pageRoutes = allowTokenPages ? [...PAGE_ROUTES, ...TOKEN_PAGE_ROUTES] : [...PAGE_ROUTES];
  for (const route of pageRoutes) {
    app.get(route, async (c) => {
      if (route === "/i/:id" || route === "/i/:id/") {
        const rawId = c.req.param("id");
        const id = rawId ? normalizeId(rawId, "item") : null;
        const url = new URL(c.req.url);
        const versions = url.searchParams.getAll("v");
        const version = versions[0];
        const versionId = version ? normalizeId(version, "version") : null;
        // Never silently change an invalid revision link into a request for latest.
        if (!id || versions.length > 1 || (versions.length === 1 && !versionId)) return c.notFound();
        if (url.pathname !== `/i/${id}` || (versionId && versionId !== version)) {
          const params = new URLSearchParams();
          if (versionId) params.set("v", versionId);
          if (url.searchParams.get("panel") === "comments") params.set("panel", "comments");
          if (url.searchParams.get("diagnostics") === "1") params.set("diagnostics", "1");
          const query = params.toString();
          return c.redirect(`/i/${id}${query ? `?${query}` : ""}`, 308);
        }
      }
      return page(c);
    });
  }

  const serveFile = async (
    c: Context<AuthEnv>,
    root: string,
    rawPath: string,
    cache: string,
  ): Promise<Response> => {
    const file = await resolveStaticFile(root, rawPath);
    if (!file) return c.json(NOT_FOUND_BODY, 404);
    const bytes = await readFile(file.path);
    return c.body(new Uint8Array(bytes), 200, {
      "Content-Type": file.type,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": cache,
      "Cross-Origin-Resource-Policy": "same-origin",
    });
  };
  app.get("/assets/*", async (c) => {
    // The raw (still percent-encoded) path: resolveStaticFile refuses anything encoded.
    const raw = new URL(c.req.url).pathname;
    if (!raw.startsWith("/assets/")) return c.json(NOT_FOUND_BODY, 404);
    const rel = raw.slice("/assets/".length);
    return await serveFile(c, join(config.webDist, "assets"), rel, ASSET_CACHE);
  });
  for (const icon of FAVICONS) {
    app.get(icon, (c) => serveFile(c, config.webDist, icon.slice(1), "public, max-age=3600"));
  }

  // The CLI Access audience is checked on this prefix by the global authenticator.
  // Route the same API handlers here so both transports use exactly the same authorization.
  for (const route of [...app.routes]) {
    if (
      route.path.startsWith("/api/") &&
      !["/api/dev/", "/api/guest/", "/api/public/"].some((prefix) => route.path.startsWith(prefix))
    ) {
      app.on(route.method, `/api/cli${route.path.slice("/api".length)}`, route.handler);
    }
  }

  return app;
}

export type HubApp = ReturnType<typeof createApp>;
