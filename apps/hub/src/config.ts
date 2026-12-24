// Configuration, parsed and validated from the environment. `loadConfig` throws ConfigError
// with every problem listed; server.ts prints it and exits before listening.

import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AI_GATEWAY_DEFAULT_BASE_URL,
  AI_GATEWAY_DEFAULT_MODEL,
  AI_GATEWAY_DEFAULT_MODELS,
  AI_MODEL_NAME_PATTERN,
  type FeatureFlagMap,
  isSafeGitHubAllowlistEntry,
} from "@artifact-hub/core";
import { BRIDGE_FILE_MAX_BYTES, contentOriginFor } from "@artifact-hub/sandbox";
import { z } from "zod";

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

function splitPathSegments(p: string): string[] {
  return (sep === "\\" ? p.split(/[\\/]+/) : p.split(sep)).filter(Boolean);
}

/**
 * Resolves the physical destination of `targetPath` using top-down platform-native component
 * traversal (following each symlink BEFORE resolving subsequent `..` segments, including
 * yet-to-be-created subdirectories and dangling symlinks), so BLOB_ROOT cannot escape
 * BLOB_VOLUME_ROOT through a nested or relative symlink. Returns `null` on symlink loops or
 * unreadable ancestors.
 */
function resolvePhysicalPath(targetPath: string): string | null {
  // Never call path.resolve() before walking symlinks: path.resolve() lexically collapses
  // `symlink/..` BEFORE following `symlink`, whereas the OS kernel follows `symlink` first.
  const raw = isAbsolute(targetPath) ? targetPath : `${process.cwd()}${sep}${targetPath}`;
  const root = parse(raw).root;
  let current = root;
  const queue = splitPathSegments(raw.slice(root.length));
  let symlinkHops = 0;
  let missingTail = false;

  while (queue.length > 0) {
    const seg = queue.shift() as string;
    if (seg === ".") continue;
    if (seg === "..") {
      current = dirname(current);
      // Walking back up may re-enter an existing directory after a missing segment.
      if (missingTail) {
        try {
          const backSt = lstatSync(current);
          if (backSt.isSymbolicLink() || !backSt.isDirectory()) return null;
          missingTail = false;
        } catch {
          // Still missing.
        }
      }
      continue;
    }
    const candidate = join(current, seg);
    if (missingTail) {
      current = candidate;
      continue;
    }
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        missingTail = true;
        current = candidate;
        continue;
      }
      // Reject ENOTDIR (existing non-directory ancestor), EACCES, etc.
      return null;
    }
    if (st.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > 40) return null;
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(candidate);
      } catch {
        return null;
      }
      if (isAbsolute(linkTarget)) {
        const targetRoot = parse(linkTarget).root;
        current = targetRoot;
        queue.unshift(...splitPathSegments(linkTarget.slice(targetRoot.length)));
      } else {
        queue.unshift(...splitPathSegments(linkTarget));
      }
      continue;
    }
    // Every existing intermediate ancestor AND any existing final root must be a directory.
    if (!st.isDirectory()) return null;
    current = candidate;
  }
  return current;
}

function isPhysicalPathInside(physVol: string, physBlob: string): boolean {
  const rel = relative(physVol, physBlob);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const MiB = 1024 * 1024;

// A DNS name: labels of letters, digits and hyphens, at least one dot, no leading dot or @.
const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MANAGED_ORIGIN = /^https:\/\/nhub-([0-9a-f]{24})\.fly\.dev$/;
const MANAGED_VERCEL_ORIGIN = /^https:\/\/nhub-([0-9a-f]{24})\.vercel\.app$/;
// The provider prefix, account, installation, separator and ULID must fit in one 63-character DNS label.
const MANAGED_CLOUDFLARE_ORIGIN =
  /^https:\/\/nhub-([0-9a-f]{24})\.([a-z0-9](?:[a-z0-9-]{0,9}[a-z0-9])?)\.workers\.dev$/;
const MANAGED_TEMPLATE = "https://{label}.avelyn.app";
const MANAGED_ITEM = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** The managed Worker binds each installation's shim to its exact parent origin. */
export function itemContentOrigin(config: Config, itemId: string): string {
  if (!config.managedFly) return contentOriginFor(config.contentOriginTemplate, itemId);
  const id = itemId.toLowerCase();
  if (!MANAGED_ITEM.test(id)) throw new Error("Managed rendering requires a canonical ULID");
  // The generic label builder removes hyphens, which would alias distinct Workers accounts.
  if (config.blobDriver === "r2")
    return MANAGED_TEMPLATE.replace("{label}", config.managedFly.labelPrefix + id);
  return contentOriginFor(config.contentOriginTemplate, config.managedFly.labelPrefix + id);
}

export function managedContentHostAllowed(config: Config, host: string): boolean {
  if (!config.managedFly) return true;
  const prefix = config.managedFly.labelPrefix;
  const suffix = `.${config.contentHostSuffix}`;
  return (
    host.startsWith(prefix) &&
    host.endsWith(suffix) &&
    MANAGED_ITEM.test(host.slice(prefix.length, -suffix.length))
  );
}

/**
 * Default CSP `connect-src` sources for Nutrient DWS Document Engine when `DWS_API_KEY` is set
 * without an explicit `DWS_DOCUMENT_ENGINE_ORIGINS` pin. Matches `isAllowedNutrientDocumentEngineOrigin`.
 */
export const DEFAULT_DWS_DOCUMENT_ENGINE_CSP_SOURCES: readonly string[] = [
  "https://*.nutrient.io",
  "https://*.nutrient-powered.io",
];

const NUTRIENT_ENGINE_HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:nutrient\.io|nutrient-powered\.io)$/;

/**
 * Strict fail-closed validator for auto-discovered Nutrient DWS Document Engine origins when
 * `DWS_DOCUMENT_ENGINE_ORIGINS` is omitted. Accepts only canonical HTTPS origins on default
 * port 443 under `*.nutrient.io` or `*.nutrient-powered.io`.
 */
export function isAllowedNutrientDocumentEngineOrigin(origin: string): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (
    u.origin !== origin ||
    u.protocol !== "https:" ||
    u.port !== "" ||
    u.username !== "" ||
    u.password !== ""
  ) {
    return false;
  }
  return NUTRIENT_ENGINE_HOST.test(u.hostname.toLowerCase());
}

const positiveInt = (fallback: number) =>
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be a positive integer")
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n > 0, "must be a positive integer")
    .optional()
    .transform((v) => v ?? fallback);

/** As positiveInt, but 0 is allowed (used where 0 means "off"). */
const nonNegativeInt = (fallback: number) =>
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be a non-negative integer")
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n), "must be a non-negative integer")
    .optional()
    .transform((v) => v ?? fallback);

/** Longest PURGE_INTERVAL_SECONDS: one day. */
const MAX_PURGE_INTERVAL_SECONDS = 86_400;
/** The default of DWS_MAX_WORKING_COPIES, as core's DEFAULT_MAX_WORKING_COPIES. */
const DEFAULT_MAX_WORKING_COPIES = 2;

/** DWS_SESSION_TTL_SECONDS bounds: one minute to one day. */
const MIN_DWS_SESSION_TTL_SECONDS = 60;
const MAX_DWS_SESSION_TTL_SECONDS = 86_400;

/**
 * DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS bounds: at least 10 minutes (longer than an upload's
 * 3-minute lease and its 60-second timeout), at most 30 days.
 */
const MIN_UNKNOWN_DOCUMENT_AGE_SECONDS = 600;
/** Largest SLACK_UNFURL_MAX_MEMBERS (core's checkItemAudience takes at most 5000 emails). */
const MAX_SLACK_UNFURL_MEMBERS = 5000;
const MAX_UNKNOWN_DOCUMENT_AGE_SECONDS = 30 * 86_400;
/** Longest BRIDGE_CALL_DEADLINE_SECONDS: under the broker's 25 s (BRIDGE_BROKER_DEADLINE_MS). */
const MAX_BRIDGE_CALL_DEADLINE_SECONDS = 20;
/** Longest BRIDGE_RATE_WINDOW_SECONDS and BRIDGE_WRITE_RATE_WINDOW_SECONDS: a day. */
const MAX_BRIDGE_RATE_WINDOW_SECONDS = 86_400;
/** The most seconds whose milliseconds are a safe whole number. */
const MAX_BRIDGE_SECONDS_AS_MS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
/**
 * ARTIFACT_STATE_MAX_VALUE_BYTES bounds (`state`): at most 32768, so a stored value
 * always fits a call (BRIDGE_MESSAGE_MAX_CHARS) and an answer (BRIDGE_ANSWER_MAX_BYTES).
 */
const MIN_STATE_VALUE_BYTES = 64;
const MAX_STATE_VALUE_BYTES = 32_768;
/**
 * Upper bound on AI_MAX_OUTPUT_TOKENS: ~65 KiB at ~4 bytes/token, aligned with
 * BRIDGE_ANSWER_MAX_BYTES so defaults and operator overrides stay bounded.
 */
const MAX_AI_OUTPUT_TOKENS = 16_384;

/** A comma-separated list of origins (each scheme://host[:port], nothing else). */
const originList = (name: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((v, ctx) => {
        const out: string[] = [];
        for (const raw of v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)) {
          let u: URL;
          try {
            u = new URL(raw);
          } catch {
            ctx.addIssue({ code: "custom", message: `${name} must list origins such as https://host` });
            return z.NEVER;
          }
          if (
            (u.protocol !== "https:" && u.protocol !== "http:") ||
            u.pathname !== "/" ||
            u.search ||
            u.hash ||
            u.username ||
            u.password ||
            u.hostname.includes("*")
          ) {
            ctx.addIssue({
              code: "custom",
              message: `${name} must list origins (scheme, host, optional port; no path, no wildcard)`,
            });
            return z.NEVER;
          }
          if (!out.includes(u.origin)) out.push(u.origin);
        }
        if (out.length === 0) {
          ctx.addIssue({
            code: "custom",
            message: `${name} must list at least one origin such as https://host`,
          });
          return z.NEVER;
        }
        return out;
      })
      .optional(),
  );

const urlOrigin = (name: string) =>
  z
    .string()
    .trim()
    .url(`${name} must be a URL`)
    .transform((v, ctx) => {
      const u = new URL(v);
      if (u.protocol !== "https:" && u.protocol !== "http:") {
        ctx.addIssue({ code: "custom", message: `${name} must be http(s)` });
        return z.NEVER;
      }
      if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) {
        ctx.addIssue({ code: "custom", message: `${name} must be an origin (scheme, host, optional port)` });
        return z.NEVER;
      }
      return u.origin;
    });

/**
 * The classes a DWS data-class list may name (DWS_RENDITIONS_DATA_CLASSES, DWS_OFFICE_DATA_CLASSES).
 * Customer is never one of them.
 */
const DWS_SENDABLE_CLASSES = ["working", "confidential"] as const;
type DwsSendableClass = (typeof DWS_SENDABLE_CLASSES)[number];

/**
 * One comma-separated list of the data classes whose bytes may go to DWS for one purpose. Each
 * purpose has its own list, never the PDF viewer's: DWS_RENDITIONS_DATA_CLASSES and
 * DWS_OFFICE_DATA_CLASSES (XLSX and DOCX viewing). Both are read by this one function so they keep
 * the same rules and the same start-up errors. Unset: working only. Set, it must name one or more
 * of working and confidential; an empty or unknown value stops the start, and customer is refused
 * however it is written.
 */
const dwsDataClassList = (name: string) =>
  z
    .string()
    .optional()
    .transform((v, ctx): DwsSendableClass[] => {
      if (v === undefined) return ["working"];
      const names = v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (names.some((s) => s.toLowerCase() === "customer")) {
        ctx.addIssue({
          code: "custom",
          message: `${name} may not name customer: customer items are never sent to DWS (C2)`,
        });
        return z.NEVER;
      }
      if (
        names.length === 0 ||
        !names.every((s) => (DWS_SENDABLE_CLASSES as readonly string[]).includes(s))
      ) {
        ctx.addIssue({
          code: "custom",
          message: `${name} must list one or more of: ${DWS_SENDABLE_CLASSES.join(", ")}`,
        });
        return z.NEVER;
      }
      return DWS_SENDABLE_CLASSES.filter((c) => names.includes(c));
    });

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const versionMetaString = (name: string, fallback: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .max(64, `${name} must be at most 64 characters`)
      .refine((v) => {
        for (let i = 0; i < v.length; i += 1) {
          const code = v.charCodeAt(i);
          if (code <= 0x1f || code === 0x7f) return false;
        }
        return true;
      }, `${name} must not contain control characters`)
      .optional()
      .transform((v) => v ?? fallback),
  );

const gitShaString = versionMetaString("GIT_SHA", "dev").transform((v) =>
  /^[0-9a-fA-F]{7,40}$/.test(v) ? v.slice(0, 7).toLowerCase() : v,
);

const aiGatewayBaseUrl = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .transform((v, ctx): string => {
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "AI_GATEWAY_BASE_URL must be an http(s) URL without credentials, query or fragment",
        });
        return z.NEVER;
      }
      if (
        (u.protocol !== "https:" && u.protocol !== "http:") ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
      ) {
        ctx.addIssue({
          code: "custom",
          message: "AI_GATEWAY_BASE_URL must be an http(s) URL without credentials, query or fragment",
        });
        return z.NEVER;
      }
      return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    })
    .optional(),
);

const aiGatewayModels = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .transform((v, ctx): string[] => {
      const parts = v.split(",").map((s) => s.trim());
      if (parts.length === 0 || parts.some((p) => !AI_MODEL_NAME_PATTERN.test(p))) {
        ctx.addIssue({
          code: "custom",
          message: "AI_GATEWAY_MODELS must be a comma-separated list of valid model names",
        });
        return z.NEVER;
      }
      const out: string[] = [];
      for (const p of parts) if (!out.includes(p)) out.push(p);
      return out;
    })
    .optional()
    .transform((v) => v ?? [...AI_GATEWAY_DEFAULT_MODELS]),
);

/** The built web app, when WEB_DIST is not set: `apps/web/dist`, resolved from this package. */
export const DEFAULT_WEB_DIST = fileURLToPath(new URL("../../web/dist", import.meta.url));

interface ContentTemplate {
  template: string;
  protocol: "http:" | "https:";
  /** The host after `{label}.`, e.g. `hubcontent.localhost`. */
  suffixHost: string;
  /** "" for the scheme's default port. */
  port: string;
}

// Parsed with the sandbox package's own template parser (through contentOriginFor), so the
// hub accepts exactly the templates the content handler and the browser client use.
const contentTemplate = z
  .string({ error: "CONTENT_ORIGIN_TEMPLATE is required" })
  .trim()
  .min(1, "CONTENT_ORIGIN_TEMPLATE is required")
  .transform((v, ctx): ContentTemplate => {
    let probe: URL;
    try {
      probe = new URL(contentOriginFor(v, "probe"));
    } catch {
      ctx.addIssue({
        code: "custom",
        message:
          "CONTENT_ORIGIN_TEMPLATE must look like http(s)://{label}.<domain>[:port]: lower case, {label} as the whole first label, no path",
      });
      return z.NEVER;
    }
    return {
      template: v,
      protocol: probe.protocol as "http:" | "https:",
      suffixHost: probe.hostname.slice("probe.".length),
      port: probe.port,
    };
  });

/** A key whose value this slice never reads: only whether it is set. The value is dropped here. */
const presence = z.preprocess((v) => typeof v === "string" && v.trim() !== "", z.boolean());

const LINEAR_TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,19}$/;

/** LINEAR_API_KEY: validated for control chars / line breaks and reduced to presence (value dropped here). */
const linearApiKeyPresence = z
  .string()
  .optional()
  .transform((v, ctx): boolean => {
    if (v === undefined || v.trim() === "") return false;
    const trimmed = v.trim();
    for (let i = 0; i < trimmed.length; i += 1) {
      const code = trimmed.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        ctx.addIssue({
          code: "custom",
          message: "LINEAR_API_KEY must not contain control characters or line breaks",
        });
        return z.NEVER;
      }
    }
    return true;
  });

/**
 * LINEAR_API_URL: optional GraphQL endpoint URL (default https://api.linear.app/graphql),
 * validated as an http(s) URL without embedded credentials, query, or fragment; only its protocol
 * is kept for the production https check (the URL itself never enters Config).
 */
const linearApiUrlState = z
  .string()
  .optional()
  .transform((v, ctx): { protocol: "http:" | "https:" } | null => {
    if (v === undefined) return null;
    const trimmed = v.trim();
    if (trimmed === "") return null;
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      ctx.addIssue({ code: "custom", message: "LINEAR_API_URL must be a valid http(s) URL" });
      return z.NEVER;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      ctx.addIssue({ code: "custom", message: "LINEAR_API_URL must be an http(s) URL" });
      return z.NEVER;
    }
    if (u.username || u.password) {
      ctx.addIssue({ code: "custom", message: "LINEAR_API_URL must not contain embedded credentials" });
      return z.NEVER;
    }
    if (u.search || u.hash) {
      ctx.addIssue({ code: "custom", message: "LINEAR_API_URL must not contain a query string or fragment" });
      return z.NEVER;
    }
    return { protocol: u.protocol };
  });

/**
 * LINEAR_ALLOWED_TEAMS: optional comma-separated uppercase Linear team keys. Fails closed on
 * empty or invalid entries without echoing any value; reduced to presence here.
 */
const linearAllowedTeamsPresence = z
  .string()
  .optional()
  .transform((v, ctx): boolean => {
    if (v === undefined) return false;
    const parts = v.split(",");
    if (v.trim() === "" || parts.length === 0) {
      ctx.addIssue({
        code: "custom",
        message:
          "LINEAR_ALLOWED_TEAMS must be a comma-separated list of uppercase team keys matching ^[A-Z][A-Z0-9]{0,19}$",
      });
      return z.NEVER;
    }
    for (const part of parts) {
      const key = part.trim();
      if (!key || !LINEAR_TEAM_KEY_PATTERN.test(key)) {
        ctx.addIssue({
          code: "custom",
          message:
            "LINEAR_ALLOWED_TEAMS must be a comma-separated list of uppercase team keys matching ^[A-Z][A-Z0-9]{0,19}$",
        });
        return z.NEVER;
      }
    }
    return true;
  });

/** GITHUB_TOKEN: validated for control chars / line breaks and reduced to presence (value dropped here). */
const githubTokenPresence = z
  .string()
  .optional()
  .transform((v, ctx): boolean => {
    if (v === undefined || v.trim() === "") return false;
    const trimmed = v.trim();
    for (let i = 0; i < trimmed.length; i += 1) {
      const code = trimmed.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        ctx.addIssue({
          code: "custom",
          message: "GITHUB_TOKEN must not contain control characters or line breaks",
        });
        return z.NEVER;
      }
    }
    return true;
  });

/** GITHUB_API_URL: optional REST API base URL (default https://api.github.com). */
const githubApiUrlState = z
  .string()
  .optional()
  .transform((v, ctx): { protocol: "http:" | "https:" } | null => {
    if (v === undefined) return null;
    const trimmed = v.trim();
    if (trimmed === "") return null;
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      ctx.addIssue({ code: "custom", message: "GITHUB_API_URL must be a valid http(s) URL" });
      return z.NEVER;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      ctx.addIssue({ code: "custom", message: "GITHUB_API_URL must be an http(s) URL" });
      return z.NEVER;
    }
    if (u.username || u.password) {
      ctx.addIssue({ code: "custom", message: "GITHUB_API_URL must not contain embedded credentials" });
      return z.NEVER;
    }
    if (u.search || u.hash) {
      ctx.addIssue({ code: "custom", message: "GITHUB_API_URL must not contain a query string or fragment" });
      return z.NEVER;
    }
    return { protocol: u.protocol };
  });

/** GITHUB_ALLOWED_REPOS: optional comma-separated `owner/repo` or `owner/*` allowlist entries. */
const githubAllowedReposPresence = z
  .string()
  .optional()
  .transform((v, ctx): boolean => {
    if (v === undefined) return false;
    const parts = v.split(",");
    if (v.trim() === "" || parts.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "GITHUB_ALLOWED_REPOS must be a comma-separated list of owner/repo or owner/* entries",
      });
      return z.NEVER;
    }
    for (const part of parts) {
      const entry = part.trim();
      if (!entry || !isSafeGitHubAllowlistEntry(entry)) {
        ctx.addIssue({
          code: "custom",
          message: "GITHUB_ALLOWED_REPOS must be a comma-separated list of owner/repo or owner/* entries",
        });
        return z.NEVER;
      }
    }
    return true;
  });

function parseHttpUrl(v: string): URL | null {
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

const lastTwoLabels = (host: string) => host.split(".").slice(-2).join(".");
const isDotSuffix = (host: string, of: string) => host === of || host.endsWith(`.${of}`);

/**
 * True for a host the hub answers as the content domain: the template's suffix host itself or
 * any name under it. app.ts dispatches such hosts to the shim before authentication or any API
 * route. A trailing dot is ignored.
 */
export function isContentDomainHost(hostname: string, contentSuffixHost: string): boolean {
  return isDotSuffix(hostname.toLowerCase().replace(/\.$/, ""), contentSuffixHost);
}

const PLACEHOLDER_SECRET_MARKERS = [
  "change-me",
  "replace-me",
  "replace-with",
  "placeholder",
  "changeme",
  "your-secret",
];

function isPlaceholderSecret(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (PLACEHOLDER_SECRET_MARKERS.some((m) => lower.includes(m))) return true;
  return new Set(raw).size < 8;
}

export function isOrgAdmin(config: Pick<Config, "adminEmails">, email: string): boolean {
  if (config.adminEmails.includes("*")) return true;
  return config.adminEmails.includes(email.trim().toLowerCase());
}

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_VERSION: versionMetaString("APP_VERSION", "0.0.0-dev"),
  GIT_SHA: gitShaString,
  DATABASE_URL: z
    .string()
    .trim()
    .min(1, "DATABASE_URL is required")
    .refine((v) => /^postgres(ql)?:\/\//.test(v), "DATABASE_URL must be a postgres:// URL"),
  // Required in production (an ephemeral container filesystem would silently lose every
  // artifact); defaults to fs elsewhere. See crossFieldIssues.
  BLOB_DRIVER: z.preprocess(
    emptyToUndefined,
    z
      .enum(["fs", "s3", "storage2", "vercel", "r2"], {
        error: "BLOB_DRIVER must be fs, s3, storage2, vercel or r2",
      })
      .optional(),
  ),
  BLOB_ROOT: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  // Optional container volume root (set by docker-compose.selfhost.yml) so BLOB_ROOT cannot point outside persistent storage.
  BLOB_VOLUME_ROOT: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  // The S3 driver's variables (the names Fly stages for Tigris). The store itself is built from
  // the environment by core's s3BlobStoreFromEnv; here only presence and the shape of the
  // non-secret ones are checked, and the two secrets are reduced to "set or not".
  AWS_ACCESS_KEY_ID: presence,
  AWS_SECRET_ACCESS_KEY: presence,
  AWS_ENDPOINT_URL_S3: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  AWS_REGION: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  BUCKET_NAME: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  // Nutrient Platform Document Storage 2.0 adapter seam. API key is reduced to presence only.
  STORAGE2_ENDPOINT: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  STORAGE2_API_KEY: presence,
  STORAGE2_TENANT_ID: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  // Explicit operator gate enabling the `customer` data class after Security & Legal sign-off.
  ALLOW_CUSTOMER_DATA_CLASS: z
    .enum(["0", "1"], { error: "ALLOW_CUSTOMER_DATA_CLASS must be 0 or 1" })
    .default("0"),
  APP_ORIGIN: urlOrigin("APP_ORIGIN"),
  ALLOW_DIRECT_FLY_ORIGIN: z.enum(["0", "1"]).default("0"),
  MANAGED_FLY_RENDERER: z.enum(["0", "1"]).default("0"),
  MANAGED_VERCEL_RENDERER: z.enum(["0", "1"]).default("0"),
  MANAGED_CLOUDFLARE_RENDERER: z.enum(["0", "1"]).default("0"),
  GITHUB_ALLOWED_EMAILS: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((s) => s.split(",").map((e) => e.trim().toLowerCase()))
      .refine(
        (emails) => emails.every((e) => !e.includes("*") && z.email().safeParse(e).success),
        "GITHUB_ALLOWED_EMAILS must list exact email addresses",
      )
      .optional(),
  ),
  AUTH_MODE: z.enum(["cloudflare-access", "oidc", "dev"]),
  CF_ACCESS_ISSUER: z.preprocess(emptyToUndefined, urlOrigin("CF_ACCESS_ISSUER").optional()),
  CF_ACCESS_AUD: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  MCP_CF_ACCESS_AUD: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  CLI_CF_ACCESS_AUD: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  // Standard OIDC / OAuth2 browser sign-in (AUTH_MODE=oidc).
  OIDC_PROVIDER: z.enum(["oidc", "github"]).default("oidc"),
  OIDC_ISSUER: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((v, ctx): string => {
        if (v !== v.trim()) {
          ctx.addIssue({
            code: "custom",
            message: "OIDC_ISSUER must not contain leading or trailing whitespace",
          });
          return z.NEVER;
        }
        if (v.length > 512) {
          ctx.addIssue({
            code: "custom",
            message: "OIDC_ISSUER must be at most 512 characters",
          });
          return z.NEVER;
        }
        if (/\p{Cc}/u.test(v)) {
          ctx.addIssue({
            code: "custom",
            message: "OIDC_ISSUER must not contain control characters",
          });
          return z.NEVER;
        }
        let u: URL;
        try {
          u = new URL(v);
        } catch {
          ctx.addIssue({ code: "custom", message: "OIDC_ISSUER must be a URL" });
          return z.NEVER;
        }
        if (
          (u.protocol !== "https:" && u.protocol !== "http:") ||
          u.username ||
          u.password ||
          u.search ||
          u.hash ||
          v.includes("?") ||
          v.includes("#")
        ) {
          ctx.addIssue({
            code: "custom",
            message: "OIDC_ISSUER must be an http(s) URL without credentials, query, or fragment",
          });
          return z.NEVER;
        }
        // Preserve the validated issuer identifier verbatim (OIDC Discovery 1.0 §4.3 exact
        // string comparison allows trailing slashes and explicit default ports).
        return v;
      })
      .optional(),
  ),
  OIDC_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  // Secrets are validated for presence/length here and dropped; read via oidcSecretsFromEnv().
  OIDC_CLIENT_SECRET: presence,
  OIDC_TOKEN_AUTH_METHOD: z.preprocess(
    emptyToUndefined,
    z.enum(["auto", "client_secret_post", "client_secret_basic"]).default("auto"),
  ),
  TRUSTED_PROXY_HEADER: z.preprocess(
    emptyToUndefined,
    z.enum(["none", "x-forwarded-for", "cf-connecting-ip", "fly-client-ip", "x-real-ip"]).default("none"),
  ),
  OIDC_SCOPES: z
    .preprocess(emptyToUndefined, z.string().trim().min(1).optional())
    .transform((v) => v ?? "openid email profile"),
  SESSION_SECRET: z
    .string()
    .optional()
    .transform((v, ctx): boolean => {
      if (v === undefined || v.trim() === "") return false;
      const trimmed = v.trim();
      if (trimmed.length < 32) {
        ctx.addIssue({
          code: "custom",
          message: "SESSION_SECRET must be at least 32 characters",
        });
        return z.NEVER;
      }
      if (isPlaceholderSecret(trimmed)) {
        ctx.addIssue({
          code: "custom",
          message: "SESSION_SECRET must be a freshly generated secret, not an example placeholder",
        });
        return z.NEVER;
      }
      return true;
    }),
  ADMIN_EMAILS: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((v) =>
        v
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e.length > 0),
      )
      .refine(
        (list) => list.every((e) => e === "*" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)),
        "ADMIN_EMAILS must be a comma-separated list of email addresses",
      )
      .optional(),
  ),
  ALLOWED_EMAIL_DOMAINS: z
    .string()
    .transform((v) =>
      v
        .split(",")
        .map((d) => d.trim().toLowerCase())
        .filter((d) => d.length > 0),
    )
    .refine((list) => list.length > 0, "ALLOWED_EMAIL_DOMAINS must list at least one domain")
    .refine(
      (list) => (list.length === 1 && list[0] === "*") || list.every((d) => DOMAIN.test(d)),
      "ALLOWED_EMAIL_DOMAINS must be bare domains such as nutrient.io (no @, no wildcards)",
    ),
  ORG_NAME: z.string().trim().min(1, "ORG_NAME is required"),
  BRAND_NAME: z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).max(64, "BRAND_NAME must be at most 64 characters").optional(),
  ),
  // Edition/environment feature-flag defaults (overridable per org in DB).
  FEATURE_DWS_UPGRADE_CTA: z.enum(["0", "1"]).default("0"),
  FEATURE_GUEST_LINKS: z.enum(["0", "1"]).default("1"),
  FEATURE_GUEST_ATTRIBUTION: z.enum(["0", "1"]).default("1"),
  FEATURE_CONNECTORS: z.enum(["0", "1"]).default("1"),
  FEATURE_AI_BRIDGE: z.enum(["0", "1"]).default("1"),
  FEATURE_SELF_HOST_ONBOARDING: z.enum(["0", "1"]).default("1"),
  FEATURE_AGENT_TOKENS: z.preprocess(emptyToUndefined, z.enum(["0", "1"]).optional()),
  MAX_UPLOAD_BYTES: positiveInt(100 * MiB),
  MAX_HTML_BYTES: positiveInt(5 * MiB),
  MCP_MAX_INLINE_BYTES: positiveInt(25 * MiB),
  PORT: positiveInt(3000).refine((n) => n <= 65535, "PORT must be at most 65535"),
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  MIGRATE_ON_START: z.enum(["0", "1"]).default("0"),
  // Seconds between general blob purge runs in each hub process (apps/hub/src/purge-schedule.ts); 0 disables them.
  PURGE_INTERVAL_SECONDS: nonNegativeInt(600).refine(
    (n) => n <= MAX_PURGE_INTERVAL_SECONDS,
    `PURGE_INTERVAL_SECONDS must be at most ${MAX_PURGE_INTERVAL_SECONDS} (0 disables the scheduled purge)`,
  ),
  CONTENT_ORIGIN_TEMPLATE: contentTemplate,
  WEB_DIST: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  // The value is read only by core's dwsViewerClientFromEnv (server.ts), never into the config.
  DWS_API_KEY: presence,
  // The DWS API base URL; default https://api.nutrient.io. Only its shape is checked here.
  DWS_API_URL: z.preprocess(emptyToUndefined, urlOrigin("DWS_API_URL").optional()),
  // Optional pinned Document Engine origins DWS sessions may point the browser at (the token's
  // server_url). When omitted with DWS_API_KEY set, the hub auto-validates sessions fail-closed
  // against HTTPS *.nutrient.io and *.nutrient-powered.io origins.
  DWS_DOCUMENT_ENGINE_ORIGINS: originList("DWS_DOCUMENT_ENGINE_ORIGINS"),
  // Most DWS documents the hub keeps stored (the Free plan allows 10); least recently opened go first.
  DWS_MAX_DOCUMENTS: positiveInt(8),
  // Most PDF working copies (markup in progress, never evicted) at once; part of DWS_MAX_DOCUMENTS.
  // Unset: 2, or one below DWS_MAX_DOCUMENTS when that is lower.
  DWS_MAX_WORKING_COPIES: positiveInt(0),
  DWS_SESSION_TTL_SECONDS: positiveInt(3600).refine(
    (n) => n >= MIN_DWS_SESSION_TTL_SECONDS && n <= MAX_DWS_SESSION_TTL_SECONDS,
    `DWS_SESSION_TTL_SECONDS must be from ${MIN_DWS_SESSION_TTL_SECONDS} to ${MAX_DWS_SESSION_TTL_SECONDS}`,
  ),
  // "1" declares the DWS account dedicated to this hub: the scheduled reconciliation may then
  // delete documents DWS stores that no hub row knows (older than the minimum age below).
  // Default off: the same account is shared with the spike scripts and the live check.
  DWS_ACCOUNT_DEDICATED: z.enum(["0", "1"], { error: "DWS_ACCOUNT_DEDICATED must be 0 or 1" }).default("0"),
  DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS: positiveInt(1800).refine(
    (n) => n >= MIN_UNKNOWN_DOCUMENT_AGE_SECONDS && n <= MAX_UNKNOWN_DOCUMENT_AGE_SECONDS,
    `DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS must be from ${MIN_UNKNOWN_DOCUMENT_AGE_SECONDS} to ${MAX_UNKNOWN_DOCUMENT_AGE_SECONDS}`,
  ),
  // Turns on Markdown and PDF renditions of PDF, DOCX and XLSX items through DWS's build endpoint
  // (core's DwsBuildProducer), with DWS_API_KEY. Defaults to enabled ("1") whenever DWS_API_KEY
  // is set and DWS_RENDITIONS is unset; set DWS_RENDITIONS=0 to disable explicitly.
  DWS_RENDITIONS: z.preprocess(
    emptyToUndefined,
    z.enum(["0", "1"], { error: "DWS_RENDITIONS must be 0 or 1" }).optional(),
  ),
  // The data classes DWS receives for a rendition (above); default working only. Not the PDF
  // viewer's list, which covers opening a PDF, not renditions.
  DWS_RENDITIONS_DATA_CLASSES: dwsDataClassList("DWS_RENDITIONS_DATA_CLASSES"),
  // Opt-in Document Engine HTML wait controls forwarded on HTML -> PDF/cover builds.
  DWS_HTML_WAIT_CONTROLS: z.enum(["0", "1"], { error: "DWS_HTML_WAIT_CONTROLS must be 0 or 1" }).default("0"),
  DWS_HTML_WAIT_UNTIL: z.preprocess(
    emptyToUndefined,
    z.enum(["load", "domcontentloaded", "networkidle0", "networkidle2"]).optional(),
  ),
  DWS_HTML_WAIT_MS: z.preprocess(
    emptyToUndefined,
    z.coerce
      .number()
      .int("DWS_HTML_WAIT_MS must be an integer")
      .min(0, "DWS_HTML_WAIT_MS must be 0 to 30000")
      .max(30_000, "DWS_HTML_WAIT_MS must be 0 to 30000")
      .optional(),
  ),
  DWS_HTML_WAIT_SELECTOR: z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).max(200, "DWS_HTML_WAIT_SELECTOR must be at most 200 characters").optional(),
  ),
  // The data classes an XLSX or DOCX version may be copied to DWS for viewing: its own list, never
  // the PDF viewer's (D20 is about PDFs). Default working only; confidential only when named;
  // customer never. Unset means the default; a value that is empty or names anything else
  // is a configuration error.
  DWS_OFFICE_DATA_CLASSES: dwsDataClassList("DWS_OFFICE_DATA_CLASSES"),
  // Slack. The two secrets are read only by core's slackFromEnv (server.ts),
  // never into the config; here they are reduced to "set or not".
  SLACK_BOT_TOKEN: presence,
  SLACK_SIGNING_SECRET: presence,
  // The workspace id (T…), not a secret. Events from any other workspace are dropped.
  SLACK_TEAM_ID: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .regex(/^[TE][A-Z0-9]{2,30}$/, "SLACK_TEAM_ID must be a Slack workspace id such as T0123ABCD")
      .optional(),
  ),
  // The Slack Web API base URL; default https://slack.com/api. Tests point it at a fake Slack.
  SLACK_API_URL: z.preprocess(
    emptyToUndefined,
    z.string().trim().url("SLACK_API_URL must be a URL").optional(),
  ),
  // Conversations with more members always get the restricted card.
  SLACK_UNFURL_MAX_MEMBERS: positiveInt(1000).refine(
    (n) => n <= MAX_SLACK_UNFURL_MEMBERS,
    `SLACK_UNFURL_MAX_MEMBERS must be at most ${MAX_SLACK_UNFURL_MEMBERS}`,
  ),
  // The bridge's bounds ("The bounds"), in memory in each process.
  BRIDGE_RATE_MAX_CALLS: positiveInt(200),
  // A rate's window is a bound on load, so a day is ample; and a refusal tells the page the time
  // left in it as retry_after_ms, a whole number the wire caps at 2^53 - 1: an unbounded window
  // turned the refusal into a general 500.
  BRIDGE_RATE_WINDOW_SECONDS: positiveInt(10).refine(
    (n) => n <= MAX_BRIDGE_RATE_WINDOW_SECONDS,
    `BRIDGE_RATE_WINDOW_SECONDS must be at most ${MAX_BRIDGE_RATE_WINDOW_SECONDS} (a day)`,
  ),
  BRIDGE_WRITE_RATE_MAX_CALLS: positiveInt(60),
  // As BRIDGE_RATE_WINDOW_SECONDS.
  BRIDGE_WRITE_RATE_WINDOW_SECONDS: positiveInt(60).refine(
    (n) => n <= MAX_BRIDGE_RATE_WINDOW_SECONDS,
    `BRIDGE_WRITE_RATE_WINDOW_SECONDS must be at most ${MAX_BRIDGE_RATE_WINDOW_SECONDS} (a day)`,
  ),
  // Compared in milliseconds, which must stay a safe whole number.
  BRIDGE_RENDER_MAX_AGE_SECONDS: positiveInt(86_400).refine(
    (n) => n <= MAX_BRIDGE_SECONDS_AS_MS,
    `BRIDGE_RENDER_MAX_AGE_SECONDS must be at most ${MAX_BRIDGE_SECONDS_AS_MS} (its milliseconds a safe whole number)`,
  ),
  BRIDGE_MAX_IN_FLIGHT_PER_ITEM: positiveInt(30),
  BRIDGE_MAX_IN_FLIGHT: positiveInt(100),
  BRIDGE_MAX_FILE_IN_FLIGHT: positiveInt(4),
  // At most 20, so the hub has answered a call it admitted before the broker gives up (25 s).
  BRIDGE_CALL_DEADLINE_SECONDS: positiveInt(20).refine(
    (n) => n <= MAX_BRIDGE_CALL_DEADLINE_SECONDS,
    `BRIDGE_CALL_DEADLINE_SECONDS must be at most ${MAX_BRIDGE_CALL_DEADLINE_SECONDS}`,
  ),
  // The limits of `state`: one value, the keys of an item, the sum of an item's bytes.
  ARTIFACT_STATE_MAX_VALUE_BYTES: positiveInt(16_384).refine(
    (n) => n >= MIN_STATE_VALUE_BYTES && n <= MAX_STATE_VALUE_BYTES,
    `ARTIFACT_STATE_MAX_VALUE_BYTES must be from ${MIN_STATE_VALUE_BYTES} to ${MAX_STATE_VALUE_BYTES}`,
  ),
  ARTIFACT_STATE_MAX_KEYS: positiveInt(500),
  ARTIFACT_STATE_MAX_TOTAL_BYTES: positiveInt(262_144),
  // The limits of `files`: one file, the count per item, the total bytes per item.
  // Unset ARTIFACT_FILES_MAX_FILE_BYTES defaults to min(10 MiB, MAX_UPLOAD_BYTES); setting it above
  // BRIDGE_FILE_MAX_BYTES or MAX_UPLOAD_BYTES is refused in crossFieldIssues.
  ARTIFACT_FILES_MAX_FILE_BYTES: z
    .string()
    .trim()
    .regex(/^\d+$/, "must be a positive integer")
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n > 0, "must be a positive integer")
    .optional(),
  ARTIFACT_FILES_MAX_FILES: positiveInt(200),
  ARTIFACT_FILES_MAX_TOTAL_BYTES: positiveInt(100 * MiB),
  // AI Gateway (`ai` bridge capability).
  // AI_GATEWAY_API_KEY is read ONLY by core's aiGatewayFromEnv (server.ts), never into Config.
  AI_GATEWAY_API_KEY: presence,
  AI_GATEWAY_BASE_URL: aiGatewayBaseUrl,
  AI_GATEWAY_MODELS: aiGatewayModels,
  AI_GATEWAY_DEFAULT_MODEL: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .regex(AI_MODEL_NAME_PATTERN, "AI_GATEWAY_DEFAULT_MODEL must be a valid model name")
      .optional(),
  ),
  AI_RATE_MAX_CALLS: positiveInt(20),
  AI_RATE_WINDOW_SECONDS: positiveInt(60).refine(
    (n) => n <= MAX_BRIDGE_RATE_WINDOW_SECONDS,
    `AI_RATE_WINDOW_SECONDS must be at most ${MAX_BRIDGE_RATE_WINDOW_SECONDS} (a day)`,
  ),
  AI_MAX_IN_FLIGHT_PER_ITEM: positiveInt(3),
  AI_MAX_IN_FLIGHT: positiveInt(20),
  AI_DAILY_TOKEN_BUDGET_PER_ITEM: positiveInt(200_000),
  AI_MAX_OUTPUT_TOKENS: positiveInt(2048).refine(
    (n) => n <= MAX_AI_OUTPUT_TOKENS,
    `AI_MAX_OUTPUT_TOKENS must be at most ${MAX_AI_OUTPUT_TOKENS}`,
  ),
  AI_MAX_INPUT_CHARS: positiveInt(32_768),
  // External read-only connector: Linear. Credentials and endpoint URL are read only
  // by core's linearConnectorFromEnv (server.ts), never stored in Config.
  LINEAR_API_KEY: linearApiKeyPresence,
  LINEAR_API_URL: linearApiUrlState,
  LINEAR_ALLOWED_TEAMS: linearAllowedTeamsPresence,
  // External read-only connector: GitHub. Credentials and URL are read only by core's
  // githubConnectorFromEnv (server.ts), never stored in Config.
  GITHUB_TOKEN: githubTokenPresence,
  GITHUB_API_URL: githubApiUrlState,
  GITHUB_ALLOWED_REPOS: githubAllowedReposPresence,
  // External connector bounds, in memory per process.
  CONNECTOR_RATE_MAX_CALLS: positiveInt(30),
  CONNECTOR_RATE_WINDOW_SECONDS: positiveInt(60).refine(
    (n) => n <= MAX_BRIDGE_RATE_WINDOW_SECONDS,
    `CONNECTOR_RATE_WINDOW_SECONDS must be at most ${MAX_BRIDGE_RATE_WINDOW_SECONDS} (a day)`,
  ),
  CONNECTOR_MAX_IN_FLIGHT_PER_ITEM: positiveInt(4),
  CONNECTOR_MAX_IN_FLIGHT: positiveInt(20),
});

type Fields = z.infer<typeof schema>;
type Issue = { path: keyof Fields; message: string };

/**
 * Checks across variables. Each runs when the variables it reads parsed, so a config with
 * several problems reports them all at once (zod would skip object-level refinements as soon
 * as any single field failed). Messages never include a value.
 */
function crossFieldIssues(
  c: Partial<Fields>,
  resolvePhysical: (targetPath: string) => string | null,
  raw: { APP_ORIGIN: string | undefined; CONTENT_ORIGIN_TEMPLATE: string | undefined },
): { issues: Issue[]; validatedPhysicalBlobRoot: string | null; managedFly: Config["managedFly"] } {
  const issues: Issue[] = [];
  let validatedPhysicalBlobRoot: string | null = null;
  const production = c.NODE_ENV === "production";
  let managedFly: Config["managedFly"] = null;
  const rawAppOrigin = raw.APP_ORIGIN;
  const vercel = c.MANAGED_VERCEL_RENDERER === "1";
  const worker = c.MANAGED_CLOUDFLARE_RENDERER === "1";
  if (c.MANAGED_FLY_RENDERER === "1" || vercel || worker) {
    const pattern = worker ? MANAGED_CLOUDFLARE_ORIGIN : vercel ? MANAGED_VERCEL_ORIGIN : MANAGED_ORIGIN;
    const match = pattern.exec(rawAppOrigin ?? "");
    const install = match?.[1];
    if (
      !production ||
      c.AUTH_MODE !== "oidc" ||
      c.OIDC_PROVIDER !== "github" ||
      (worker && vercel) ||
      (vercel || worker
        ? c.MANAGED_FLY_RENDERER !== "0" || c.ALLOW_DIRECT_FLY_ORIGIN !== "0"
        : c.ALLOW_DIRECT_FLY_ORIGIN !== "1") ||
      !install ||
      raw.CONTENT_ORIGIN_TEMPLATE !== MANAGED_TEMPLATE
    ) {
      issues.push({
        path: worker
          ? "MANAGED_CLOUDFLARE_RENDERER"
          : vercel
            ? "MANAGED_VERCEL_RENDERER"
            : "MANAGED_FLY_RENDERER",
        message: worker
          ? "requires production GitHub sign-in, an exact managed Workers URL and the managed content template"
          : vercel
            ? "requires production GitHub sign-in, the exact managed Vercel URL and the managed content template"
            : "requires direct production GitHub sign-in, an exact managed Fly URL and the managed content template",
      });
    }
    const allowed = c.GITHUB_ALLOWED_EMAILS;
    const domains = c.ALLOWED_EMAIL_DOMAINS;
    if (
      !allowed?.length ||
      !domains ||
      domains.includes("*") ||
      !allowed.every((e) => domains.includes(e.slice(e.lastIndexOf("@") + 1))) ||
      !c.ADMIN_EMAILS?.length ||
      !c.ADMIN_EMAILS.every((e) => allowed.includes(e))
    ) {
      issues.push({
        path: "GITHUB_ALLOWED_EMAILS",
        message:
          "requires exact users from explicit ALLOWED_EMAIL_DOMAINS including all ADMIN_EMAILS and at least one admin",
      });
    } else if (install) {
      // Keep the original renderer origins immutable. This generation
      // serves the updated static comment helper with its own CSP hash.
      const provider = worker ? `x${match?.[2]}` : vercel ? "u" : "y";
      managedFly = { labelPrefix: `${provider}${install}i`, allowedEmails: allowed };
    }
  } else if (c.GITHUB_ALLOWED_EMAILS) {
    issues.push({ path: "GITHUB_ALLOWED_EMAILS", message: "requires MANAGED_FLY_RENDERER=1" });
  }
  // Check the literal origin before URL normalization can erase a port or path.
  if (
    c.ALLOW_DIRECT_FLY_ORIGIN === "1" &&
    (!production ||
      c.AUTH_MODE !== "oidc" ||
      !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.fly\.dev\/?$/i.test(rawAppOrigin?.trim() ?? ""))
  ) {
    issues.push({
      path: "ALLOW_DIRECT_FLY_ORIGIN",
      message: "requires production, AUTH_MODE=oidc and APP_ORIGIN=https://<app>.fly.dev without a port",
    });
  }
  // HARD RULE: the dev header login can never be enabled in production.
  if (c.AUTH_MODE === "dev" && production) {
    issues.push({ path: "AUTH_MODE", message: "AUTH_MODE=dev is not allowed when NODE_ENV=production" });
  }
  if (c.AUTH_MODE === "cloudflare-access") {
    // Only when the field itself parsed (an invalid URL is already reported by the field).
    if ("CF_ACCESS_ISSUER" in c && !c.CF_ACCESS_ISSUER) {
      issues.push({
        path: "CF_ACCESS_ISSUER",
        message: "CF_ACCESS_ISSUER is required when AUTH_MODE=cloudflare-access",
      });
    }
    if ("CF_ACCESS_AUD" in c && !c.CF_ACCESS_AUD) {
      issues.push({
        path: "CF_ACCESS_AUD",
        message: "CF_ACCESS_AUD is required when AUTH_MODE=cloudflare-access",
      });
    }
  }
  if (c.AUTH_MODE === "oidc") {
    if (c.OIDC_PROVIDER !== "github" && "OIDC_ISSUER" in c && !c.OIDC_ISSUER) {
      issues.push({
        path: "OIDC_ISSUER",
        message: "OIDC_ISSUER is required when AUTH_MODE=oidc",
      });
    }
    if ("OIDC_CLIENT_ID" in c && !c.OIDC_CLIENT_ID) {
      issues.push({
        path: "OIDC_CLIENT_ID",
        message: "OIDC_CLIENT_ID is required when AUTH_MODE=oidc",
      });
    }
    if ("SESSION_SECRET" in c && !c.SESSION_SECRET) {
      issues.push({
        path: "SESSION_SECRET",
        message: "SESSION_SECRET is required when AUTH_MODE=oidc (at least 32 characters)",
      });
    }
    if (c.OIDC_PROVIDER === "github" && "OIDC_CLIENT_SECRET" in c && !c.OIDC_CLIENT_SECRET) {
      issues.push({
        path: "OIDC_CLIENT_SECRET",
        message: "OIDC_CLIENT_SECRET is required when OIDC_PROVIDER=github",
      });
    }
    if (production && c.OIDC_ISSUER && !c.OIDC_ISSUER.startsWith("https://")) {
      issues.push({
        path: "OIDC_ISSUER",
        message: "OIDC_ISSUER must be https in production",
      });
    }
  }
  if (production && c.ADMIN_EMAILS?.includes("*")) {
    issues.push({
      path: "ADMIN_EMAILS",
      message: "ADMIN_EMAILS=* is not allowed in production",
    });
  }
  if (c.ALLOWED_EMAIL_DOMAINS?.includes("*") && c.AUTH_MODE !== undefined && c.AUTH_MODE !== "oidc") {
    issues.push({
      path: "ALLOWED_EMAIL_DOMAINS",
      message: "ALLOWED_EMAIL_DOMAINS=* is only allowed when AUTH_MODE=oidc",
    });
  }
  if (
    c.MCP_CF_ACCESS_AUD &&
    (c.AUTH_MODE !== "cloudflare-access" || c.MCP_CF_ACCESS_AUD === c.CF_ACCESS_AUD)
  ) {
    issues.push({
      path: "MCP_CF_ACCESS_AUD",
      message:
        "MCP_CF_ACCESS_AUD requires cloudflare-access auth and an audience distinct from CF_ACCESS_AUD",
    });
  }
  if (
    c.CLI_CF_ACCESS_AUD &&
    (c.AUTH_MODE !== "cloudflare-access" ||
      c.CLI_CF_ACCESS_AUD === c.CF_ACCESS_AUD ||
      c.CLI_CF_ACCESS_AUD === c.MCP_CF_ACCESS_AUD)
  ) {
    issues.push({
      path: "CLI_CF_ACCESS_AUD",
      message: "CLI_CF_ACCESS_AUD requires cloudflare-access auth and a distinct audience",
    });
  }
  if (production) {
    if (c.APP_ORIGIN && !c.APP_ORIGIN.startsWith("https://")) {
      issues.push({ path: "APP_ORIGIN", message: "APP_ORIGIN must be https in production" });
    }
    if (c.APP_ORIGIN) {
      const appHost = new URL(c.APP_ORIGIN).hostname.toLowerCase().replace(/\.$/, "");
      if (c.ALLOW_DIRECT_FLY_ORIGIN !== "1" && (appHost === "fly.dev" || appHost.endsWith(".fly.dev"))) {
        issues.push({
          path: "APP_ORIGIN",
          message: "APP_ORIGIN must not use a fly.dev domain in production",
        });
      }
    }
    if (c.CF_ACCESS_ISSUER && !c.CF_ACCESS_ISSUER.startsWith("https://")) {
      issues.push({ path: "CF_ACCESS_ISSUER", message: "CF_ACCESS_ISSUER must be https in production" });
    }
    if (c.CONTENT_ORIGIN_TEMPLATE && c.CONTENT_ORIGIN_TEMPLATE.protocol !== "https:") {
      issues.push({
        path: "CONTENT_ORIGIN_TEMPLATE",
        message: "CONTENT_ORIGIN_TEMPLATE must be https in production",
      });
    }
  }
  // The content origins must be a different site from the app: an artifact on a same-site
  // origin would share cookies scoped to the registrable domain and count as same-site for
  // SameSite cookies. The checks below are an approximation of "same registrable domain",
  // NOT a public-suffix-list check: one host may not be the other or a dot-suffix of it,
  // and the last two labels may not be equal (which also rejects two different
  // registrable domains under a multi-label public suffix such as co.uk; use separate
  // top-level domains there). Every pair a public-suffix check calls same-site is refused:
  // a registrable domain has at least two labels, and both hosts end with it. The app host's
  // trailing dot (`hub.example.com.`, kept by URL; the template parser refuses one) is dropped
  // first, so it cannot hide the shared labels.
  if (c.APP_ORIGIN && c.CONTENT_ORIGIN_TEMPLATE) {
    const appHost = new URL(c.APP_ORIGIN).hostname.replace(/\.$/, "");
    const content = c.CONTENT_ORIGIN_TEMPLATE.suffixHost;
    if (isDotSuffix(appHost, content) || isDotSuffix(content, appHost)) {
      issues.push({
        path: "CONTENT_ORIGIN_TEMPLATE",
        message:
          "CONTENT_ORIGIN_TEMPLATE must be a different site from APP_ORIGIN (one host contains the other)",
      });
    } else if (lastTwoLabels(appHost) === lastTwoLabels(content)) {
      issues.push({
        path: "CONTENT_ORIGIN_TEMPLATE",
        message:
          "CONTENT_ORIGIN_TEMPLATE must be a different site from APP_ORIGIN (the last two host labels are the same)",
      });
    }
  }
  // Undefined when BLOB_DRIVER itself failed to parse (already reported) or is missing in production.
  const driver = "BLOB_DRIVER" in c ? (c.BLOB_DRIVER ?? (production ? undefined : "fs")) : undefined;
  // HARD RULE: production names its blob driver explicitly.
  if ("BLOB_DRIVER" in c && c.BLOB_DRIVER === undefined && production) {
    issues.push({
      path: "BLOB_DRIVER",
      message: "BLOB_DRIVER is required when NODE_ENV=production (fs or s3)",
    });
  }
  if (driver === "fs" && "BLOB_ROOT" in c && !c.BLOB_ROOT) {
    issues.push({ path: "BLOB_ROOT", message: "BLOB_ROOT is required when BLOB_DRIVER=fs" });
  }
  if (driver === "fs" && c.BLOB_ROOT && c.BLOB_VOLUME_ROOT) {
    const physVol = resolvePhysical(c.BLOB_VOLUME_ROOT);
    const physBlob = resolvePhysical(c.BLOB_ROOT);
    const physicalInside = physVol !== null && physBlob !== null && isPhysicalPathInside(physVol, physBlob);
    if (!physicalInside) {
      issues.push({
        path: "BLOB_ROOT",
        message:
          "BLOB_ROOT must resolve physically at or inside BLOB_VOLUME_ROOT (the mounted persistent volume)",
      });
    } else {
      validatedPhysicalBlobRoot = physBlob;
    }
  }
  if (driver === "s3") {
    for (const key of [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_ENDPOINT_URL_S3",
      "AWS_REGION",
      "BUCKET_NAME",
    ] as const) {
      if (key in c && !c[key]) {
        issues.push({ path: key, message: `${key} is required when BLOB_DRIVER=s3` });
      }
    }
    if (c.AWS_ENDPOINT_URL_S3) {
      const endpoint = parseHttpUrl(c.AWS_ENDPOINT_URL_S3);
      if (!endpoint) {
        issues.push({ path: "AWS_ENDPOINT_URL_S3", message: "AWS_ENDPOINT_URL_S3 must be an http(s) URL" });
      } else if (production && endpoint.protocol !== "https:") {
        issues.push({
          path: "AWS_ENDPOINT_URL_S3",
          message: "AWS_ENDPOINT_URL_S3 must be https in production",
        });
      }
    }
  }
  if (driver === "storage2") {
    for (const key of ["STORAGE2_ENDPOINT", "STORAGE2_API_KEY"] as const) {
      if (key in c && !c[key]) {
        issues.push({ path: key, message: `${key} is required when BLOB_DRIVER=storage2` });
      }
    }
    if (c.STORAGE2_ENDPOINT) {
      const endpoint = parseHttpUrl(c.STORAGE2_ENDPOINT);
      if (!endpoint) {
        issues.push({ path: "STORAGE2_ENDPOINT", message: "STORAGE2_ENDPOINT must be an http(s) URL" });
      } else if (production && endpoint.protocol !== "https:") {
        issues.push({
          path: "STORAGE2_ENDPOINT",
          message: "STORAGE2_ENDPOINT must be https in production",
        });
      }
    }
  }
  if (c.DWS_RENDITIONS === "1" && c.DWS_API_KEY === false) {
    issues.push({ path: "DWS_RENDITIONS", message: "DWS_RENDITIONS=1 requires DWS_API_KEY" });
  }
  if (
    typeof c.DWS_MAX_WORKING_COPIES === "number" &&
    c.DWS_MAX_WORKING_COPIES > 0 &&
    typeof c.DWS_MAX_DOCUMENTS === "number" &&
    c.DWS_MAX_WORKING_COPIES >= c.DWS_MAX_DOCUMENTS
  ) {
    // Working copies are never evicted, so they must leave room for the viewer's cached copies.
    issues.push({
      path: "DWS_MAX_WORKING_COPIES",
      message: "DWS_MAX_WORKING_COPIES must be below DWS_MAX_DOCUMENTS",
    });
  }
  if (production) {
    if (c.DWS_API_URL && !c.DWS_API_URL.startsWith("https://")) {
      issues.push({ path: "DWS_API_URL", message: "DWS_API_URL must be https in production" });
    }
    if (c.DWS_DOCUMENT_ENGINE_ORIGINS?.some((o) => !o.startsWith("https://"))) {
      issues.push({
        path: "DWS_DOCUMENT_ENGINE_ORIGINS",
        message: "DWS_DOCUMENT_ENGINE_ORIGINS must be https in production",
      });
    }
  }
  // Slack: both secrets or neither, and the workspace with them.
  if ("SLACK_BOT_TOKEN" in c && "SLACK_SIGNING_SECRET" in c && c.SLACK_BOT_TOKEN !== c.SLACK_SIGNING_SECRET) {
    const missing = c.SLACK_BOT_TOKEN ? "SLACK_SIGNING_SECRET" : "SLACK_BOT_TOKEN";
    issues.push({
      path: missing,
      message: `${missing} is required when ${missing === "SLACK_BOT_TOKEN" ? "SLACK_SIGNING_SECRET" : "SLACK_BOT_TOKEN"} is set`,
    });
  }
  if ((c.SLACK_BOT_TOKEN || c.SLACK_SIGNING_SECRET) && "SLACK_TEAM_ID" in c && !c.SLACK_TEAM_ID) {
    issues.push({
      path: "SLACK_TEAM_ID",
      message: "SLACK_TEAM_ID is required when the Slack secrets are set",
    });
  }
  if (production && c.SLACK_API_URL && !c.SLACK_API_URL.startsWith("https://")) {
    issues.push({ path: "SLACK_API_URL", message: "SLACK_API_URL must be https in production" });
  }
  if (production && c.AI_GATEWAY_BASE_URL && !c.AI_GATEWAY_BASE_URL.startsWith("https://")) {
    issues.push({ path: "AI_GATEWAY_BASE_URL", message: "AI_GATEWAY_BASE_URL must be https in production" });
  }
  if (
    c.AI_GATEWAY_DEFAULT_MODEL &&
    c.AI_GATEWAY_MODELS &&
    !c.AI_GATEWAY_MODELS.includes(c.AI_GATEWAY_DEFAULT_MODEL)
  ) {
    issues.push({
      path: "AI_GATEWAY_DEFAULT_MODEL",
      message: "AI_GATEWAY_DEFAULT_MODEL must be included in AI_GATEWAY_MODELS",
    });
  }
  // Linear connector: LINEAR_API_KEY required when any Linear var is set; https in production.
  if (production && c.LINEAR_API_URL && c.LINEAR_API_URL.protocol !== "https:") {
    issues.push({ path: "LINEAR_API_URL", message: "LINEAR_API_URL must be https in production" });
  }
  const anyLinear = c.LINEAR_API_KEY === true || Boolean(c.LINEAR_API_URL) || c.LINEAR_ALLOWED_TEAMS === true;
  if (anyLinear && "LINEAR_API_KEY" in c && !c.LINEAR_API_KEY) {
    issues.push({ path: "LINEAR_API_KEY", message: "LINEAR_API_KEY is required when Linear is configured" });
  }
  // GitHub connector: GITHUB_TOKEN required when any GitHub var is set; https in production.
  if (production && c.GITHUB_API_URL && c.GITHUB_API_URL.protocol !== "https:") {
    issues.push({ path: "GITHUB_API_URL", message: "GITHUB_API_URL must be https in production" });
  }
  const anyGitHub = c.GITHUB_TOKEN === true || Boolean(c.GITHUB_API_URL) || c.GITHUB_ALLOWED_REPOS === true;
  if (anyGitHub && "GITHUB_TOKEN" in c && !c.GITHUB_TOKEN) {
    issues.push({ path: "GITHUB_TOKEN", message: "GITHUB_TOKEN is required when GitHub is configured" });
  }
  if (
    c.MAX_HTML_BYTES !== undefined &&
    c.MAX_UPLOAD_BYTES !== undefined &&
    c.MAX_HTML_BYTES > c.MAX_UPLOAD_BYTES
  ) {
    issues.push({ path: "MAX_HTML_BYTES", message: "MAX_HTML_BYTES must not exceed MAX_UPLOAD_BYTES" });
  }
  if (
    c.ARTIFACT_FILES_MAX_FILE_BYTES !== undefined &&
    c.ARTIFACT_FILES_MAX_FILE_BYTES > BRIDGE_FILE_MAX_BYTES
  ) {
    issues.push({
      path: "ARTIFACT_FILES_MAX_FILE_BYTES",
      message: `ARTIFACT_FILES_MAX_FILE_BYTES must not exceed ${BRIDGE_FILE_MAX_BYTES} (the bridge file limit)`,
    });
  }
  if (
    c.ARTIFACT_FILES_MAX_FILE_BYTES !== undefined &&
    c.MAX_UPLOAD_BYTES !== undefined &&
    c.ARTIFACT_FILES_MAX_FILE_BYTES > c.MAX_UPLOAD_BYTES
  ) {
    issues.push({
      path: "ARTIFACT_FILES_MAX_FILE_BYTES",
      message: "ARTIFACT_FILES_MAX_FILE_BYTES must not exceed MAX_UPLOAD_BYTES",
    });
  }
  return { issues, validatedPhysicalBlobRoot, managedFly };
}

export interface Config {
  nodeEnv: "development" | "test" | "production";
  /** Build/release version (APP_VERSION, default "0.0.0-dev"). */
  appVersion: string;
  /** Short commit SHA or build marker (GIT_SHA, default "dev"). */
  gitSha: string;
  databaseUrl: string;
  blobDriver: "fs" | "s3" | "storage2" | "vercel" | "r2";
  /** The filesystem driver's root; null with s3/storage2. */
  blobRoot: string | null;
  /**
   * For logging only, with the s3 driver: the bucket name and the endpoint's host. The store is
   * built from the environment by `s3BlobStoreFromEnv`; the keys never enter the config.
   */
  s3: { bucket: string; endpointHost: string } | null;
  /** For logging only, with the storage2 driver. API key never enters Config. */
  storage2: { endpointHost: string; tenantId: string | null } | null;
  /** Explicit gate enabling `customer` data class after Security & Legal sign-off (default false). */
  allowCustomerDataClass: boolean;
  /** Normalised origin, e.g. https://hub.example.com (no trailing slash). */
  appOrigin: string;
  /** Only for a direct, production OIDC deployment on its exact Fly hostname. */
  allowDirectFlyOrigin: boolean;
  managedFly: { labelPrefix: string; allowedEmails: readonly string[] } | null;
  /** Single reverse-proxy client-IP header trusted when immediate peer is private/loopback (`none` by default). */
  trustedProxyHeader: "none" | "x-forwarded-for" | "cf-connecting-ip" | "fly-client-ip" | "x-real-ip";
  authMode: "cloudflare-access" | "oidc" | "dev";
  /** Normalised origin of the Access team domain; set when authMode is cloudflare-access. */
  cfAccessIssuer: string | null;
  cfAccessAud: string | null;
  mcpCfAccessAud: string | null;
  cliCfAccessAud: string | null;
  /** Standard OIDC / GitHub OAuth settings; set when authMode is oidc (secrets never enter Config). */
  oidc: {
    provider: "oidc" | "github";
    issuer: string | null;
    clientId: string;
    scopes: string;
    clientSecretConfigured: boolean;
    tokenAuthMethod: "auto" | "client_secret_post" | "client_secret_basic";
  } | null;
  /** Whether SESSION_SECRET is set (min 32 chars). Value never enters Config. */
  sessionSecretConfigured: boolean;
  /** Lower-cased, exact domains (or `["*"]` when AUTH_MODE=oidc explicitly allows any domain). */
  allowedEmailDomains: string[];
  /** Lower-cased admin emails permitted to change org-wide feature flags (fail-closed in production). */
  adminEmails: string[];
  orgName: string;
  brandName: string;
  /** FEATURE_GUEST_ATTRIBUTION: show subtle "Powered by NuDocs Hub" footer on /g/:token guest pages (default true). */
  guestAttribution: boolean;
  /** Default feature flags from env (overridable per org via org_feature_flags). */
  features: FeatureFlagMap;
  maxUploadBytes: number;
  maxHtmlBytes: number;
  /** Largest version the MCP `download` tool returns inline; bigger ones must use the HTTP content URL. */
  mcpMaxInlineBytes: number;
  port: number;
  host: string;
  migrateOnStart: boolean;
  /** Seconds between scheduled general blob purge runs (1..86400); 0 when disabled. Default 600. */
  purgeIntervalSeconds: number;
  /** e.g. `http://{label}.hubcontent.localhost:3000`; one origin per artifact (sandbox package). */
  contentOriginTemplate: string;
  /** The template as a CSP source matching every content origin, e.g. `http://*.hubcontent.localhost:3000`. */
  contentFrameSrc: string;
  /** The content domain: the host after `{label}.`, e.g. `hubcontent.localhost`. */
  contentHostSuffix: string;
  /** Absolute path of the built web app (index.html, assets/). May not exist. */
  webDist: string;
  /** Whether DWS_API_KEY is set. The value itself is never read into the config. */
  dwsApiKeyConfigured: boolean;
  /** For logging only: the DWS API host (default api.nutrient.io). The client is built from the environment. */
  dwsApiHost: string;
  /**
   * Optional pinned Document Engine origins (https://…) the PDF viewer's sessions may point at.
   * Empty when omitted: auto-discovers and validates HTTPS `*.nutrient.io` / `*.nutrient-powered.io` origins.
   */
  dwsDocumentEngineOrigins: string[];
  /** DWS_MAX_DOCUMENTS (default 8). */
  dwsMaxDocuments: number;
  /** DWS_SESSION_TTL_SECONDS (default 3600). */
  dwsSessionTtlSeconds: number;
  /**
   * DWS_MAX_WORKING_COPIES: PDF working copies at once, within dwsMaxDocuments. Default 2,
   * or one below DWS_MAX_DOCUMENTS when that is lower (0: markup is refused as `limit`).
   */
  dwsMaxWorkingCopies: number;
  /** DWS_ACCOUNT_DEDICATED=1: unknown DWS documents may be deleted by the reconciliation. Default false. */
  dwsAccountDedicated: boolean;
  /** DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS (default 1800): younger unknown documents are never deleted. */
  dwsUnknownDocumentMinAgeSeconds: number;
  /**
   * DWS_RENDITIONS: PDF, DOCX and XLSX renditions are built through DWS (apps/hub/src/renditions.ts).
   * Defaults to true when DWS_API_KEY is configured and DWS_RENDITIONS is unset; set DWS_RENDITIONS=0
   * to opt out. HTML renditions are always made locally.
   */
  dwsRenditions: boolean;
  /**
   * DWS_RENDITIONS_DATA_CLASSES: the classes the DWS rendition producer receives. Default
   * ["working"]; confidential only when named; never customer. Its own list, not the viewer's.
   */
  dwsRenditionDataClasses: DwsSendableClass[];
  /** Opt-in HTML wait controls forwarded on HTML -> PDF/cover builds when enabled. */
  dwsHtmlWaitControls: {
    waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
    waitMs?: number;
    waitForSelector?: string;
  } | null;
  /**
   * DWS_OFFICE_DATA_CLASSES: the classes whose XLSX and DOCX versions may be copied to DWS for
   * viewing (default ["working"]). Never customer. PDF keeps the PDF viewer's list (dws-viewer.ts).
   */
  dwsOfficeDataClasses: DwsSendableClass[];
  /**
   * Slack: set when SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET are both set (their
   * values are never read into the config); null otherwise, and /slack/events does not exist.
   */
  slack: { teamId: string; apiHost: string; unfurlMaxMembers: number } | null;
  /**
   * The bridge's bounds ("The bounds"): calls of one render per window, and of one
   * render to methods that write; the oldest render a call may name; calls in flight for one item
   * and in the process; the deadline of one call, counted from its place in the process.
   */
  bridge: {
    rateMaxCalls: number;
    rateWindowSeconds: number;
    writeRateMaxCalls: number;
    writeRateWindowSeconds: number;
    renderMaxAgeSeconds: number;
    maxInFlightPerItem: number;
    maxInFlight: number;
    maxFileInFlight: number;
    callDeadlineSeconds: number;
  };
  /**
   * The limits of `state`: ARTIFACT_STATE_MAX_VALUE_BYTES (a value, in UTF-8 bytes
   * of its JSON text), ARTIFACT_STATE_MAX_KEYS (keys of an item), ARTIFACT_STATE_MAX_TOTAL_BYTES
   * (the sum of an item's keys' bytes). Handed to the methods as StateLimits (bridge.ts).
   */
  state: {
    maxValueBytes: number;
    maxKeys: number;
    maxTotalBytes: number;
  };
  /**
   * The limits of `files`: ARTIFACT_FILES_MAX_FILE_BYTES (aligned with
   * BRIDGE_FILE_MAX_BYTES and MAX_UPLOAD_BYTES), ARTIFACT_FILES_MAX_FILES, and
   * ARTIFACT_FILES_MAX_TOTAL_BYTES.
   */
  files: {
    maxFileBytes: number;
    maxFiles: number;
    maxTotalBytes: number;
  };
  /**
   * AI Gateway settings (`ai` bridge capability). `configured` records only whether
   * AI_GATEWAY_API_KEY is set; the key itself never enters Config.
   */
  ai: {
    configured: boolean;
    apiHost: string;
    models: string[];
    defaultModel: string;
    rateMaxCalls: number;
    rateWindowSeconds: number;
    maxInFlightPerItem: number;
    maxInFlight: number;
    dailyTokenBudgetPerItem: number;
    maxOutputTokens: number;
    maxInputChars: number;
  };
  /**
   * Whether the read-only Linear connector environment variables are configured.
   * API key, endpoint URL, and team allowlist never enter Config.
   */
  linearConfigured: boolean;
  githubConfigured: boolean;
  /**
   * External connector bounds, in memory per process: per-artifact connector rate
   * limit and per-artifact / process concurrency caps.
   */
  connector: {
    rateMaxCalls: number;
    rateWindowSeconds: number;
    maxInFlightPerItem: number;
    maxInFlight: number;
  };
}

export interface LoadConfigOptions {
  /** Only the prebuilt serverless entry point supplies the private Blob adapter. */
  vercelRuntime?: boolean;
  /** Only the Cloudflare Worker can supply the private bucket binding. */
  cloudflareRuntime?: boolean;
  /** Test seam to verify single-pass physical path resolution for BLOB_VOLUME_ROOT containment. */
  resolvePhysicalPath?: (targetPath: string) => string | null;
}

/** Parses the environment. Throws ConfigError listing every problem (never echoing values). */
export function loadConfig(env: Record<string, string | undefined>, opts?: LoadConfigOptions): Config {
  const issues: string[] = [];
  const format = (key: string, message: string) =>
    key && !message.includes(key) ? `${key}: ${message}` : message;
  const values: Partial<Fields> = {};
  for (const key of Object.keys(schema.shape) as (keyof Fields)[]) {
    const field = schema.shape[key] as z.ZodType;
    const parsed = field.safeParse(env[key]);
    if (parsed.success) (values as Record<string, unknown>)[key] = parsed.data;
    else for (const i of parsed.error.issues) issues.push(format(key, i.message));
  }
  const resolvePhysical = opts?.resolvePhysicalPath ?? resolvePhysicalPath;
  const cross = crossFieldIssues(values, resolvePhysical, {
    APP_ORIGIN: env.APP_ORIGIN,
    CONTENT_ORIGIN_TEMPLATE: env.CONTENT_ORIGIN_TEMPLATE,
  });
  for (const i of cross.issues) issues.push(format(i.path, i.message));
  if (
    (values.BLOB_DRIVER === "vercel") !== !!opts?.vercelRuntime ||
    (values.MANAGED_VERCEL_RENDERER === "1") !== !!opts?.vercelRuntime
  ) {
    issues.push("BLOB_DRIVER=vercel and MANAGED_VERCEL_RENDERER=1 require the managed Vercel entry point");
  }
  if (
    (values.BLOB_DRIVER === "r2") !== !!opts?.cloudflareRuntime ||
    (values.MANAGED_CLOUDFLARE_RENDERER === "1") !== !!opts?.cloudflareRuntime
  ) {
    issues.push("BLOB_DRIVER=r2 and MANAGED_CLOUDFLARE_RENDERER=1 require the Cloudflare Worker entry point");
  }
  if (issues.length > 0) throw new ConfigError(issues);
  const c = values as Fields;
  const blobDriver = c.BLOB_DRIVER ?? "fs";
  // When BLOB_VOLUME_ROOT containment is active, reuse the exact single-pass physical path
  // validated above so storage writes can never diverge via a second filesystem resolution.
  const resolvedBlobRoot =
    blobDriver === "fs"
      ? c.BLOB_VOLUME_ROOT
        ? (cross.validatedPhysicalBlobRoot as string)
        : (c.BLOB_ROOT as string)
      : null;
  return {
    nodeEnv: c.NODE_ENV,
    appVersion: c.APP_VERSION,
    gitSha: c.GIT_SHA,
    databaseUrl: c.DATABASE_URL,
    blobDriver,
    blobRoot: resolvedBlobRoot,
    s3:
      blobDriver === "s3"
        ? {
            bucket: c.BUCKET_NAME as string,
            endpointHost: (parseHttpUrl(c.AWS_ENDPOINT_URL_S3 as string) as URL).host,
          }
        : null,
    storage2:
      blobDriver === "storage2"
        ? {
            endpointHost: (parseHttpUrl(c.STORAGE2_ENDPOINT as string) as URL).host,
            tenantId: c.STORAGE2_TENANT_ID ?? null,
          }
        : null,
    allowCustomerDataClass: c.ALLOW_CUSTOMER_DATA_CLASS === "1",
    appOrigin: c.APP_ORIGIN,
    allowDirectFlyOrigin: c.ALLOW_DIRECT_FLY_ORIGIN === "1",
    managedFly: cross.managedFly,
    trustedProxyHeader: c.TRUSTED_PROXY_HEADER,
    authMode: c.AUTH_MODE,
    cfAccessIssuer: c.CF_ACCESS_ISSUER ?? null,
    cfAccessAud: c.CF_ACCESS_AUD ?? null,
    mcpCfAccessAud: c.MCP_CF_ACCESS_AUD ?? null,
    cliCfAccessAud: c.CLI_CF_ACCESS_AUD ?? null,
    oidc:
      c.AUTH_MODE === "oidc"
        ? {
            provider: c.OIDC_PROVIDER,
            issuer: c.OIDC_ISSUER ?? null,
            clientId: c.OIDC_CLIENT_ID as string,
            scopes: c.OIDC_SCOPES,
            clientSecretConfigured: c.OIDC_CLIENT_SECRET,
            tokenAuthMethod: c.OIDC_TOKEN_AUTH_METHOD,
          }
        : null,
    sessionSecretConfigured: c.SESSION_SECRET,
    allowedEmailDomains: c.ALLOWED_EMAIL_DOMAINS,
    adminEmails: c.ADMIN_EMAILS ?? (c.NODE_ENV === "development" && c.AUTH_MODE === "dev" ? ["*"] : []),
    orgName: c.ORG_NAME,
    brandName: c.BRAND_NAME ?? "NuDocs Hub",
    guestAttribution: c.FEATURE_GUEST_ATTRIBUTION === "1",
    features: {
      dws_upgrade_cta: c.FEATURE_DWS_UPGRADE_CTA === "1",
      guest_links: c.FEATURE_GUEST_LINKS === "1",
      connectors: c.FEATURE_CONNECTORS === "1",
      ai_bridge: c.FEATURE_AI_BRIDGE === "1",
      self_host_onboarding: c.FEATURE_SELF_HOST_ONBOARDING === "1",
      agent_tokens:
        c.FEATURE_AGENT_TOKENS !== undefined ? c.FEATURE_AGENT_TOKENS === "1" : c.AUTH_MODE === "oidc",
    },
    maxUploadBytes: c.MAX_UPLOAD_BYTES,
    maxHtmlBytes: c.MAX_HTML_BYTES,
    mcpMaxInlineBytes: c.MCP_MAX_INLINE_BYTES,
    port: c.PORT,
    host: c.HOST,
    migrateOnStart: c.MIGRATE_ON_START === "1",
    purgeIntervalSeconds: c.PURGE_INTERVAL_SECONDS,
    contentOriginTemplate: c.CONTENT_ORIGIN_TEMPLATE.template,
    contentFrameSrc: `${c.CONTENT_ORIGIN_TEMPLATE.protocol}//*.${c.CONTENT_ORIGIN_TEMPLATE.suffixHost}${
      c.CONTENT_ORIGIN_TEMPLATE.port ? `:${c.CONTENT_ORIGIN_TEMPLATE.port}` : ""
    }`,
    contentHostSuffix: c.CONTENT_ORIGIN_TEMPLATE.suffixHost,
    webDist: c.WEB_DIST ? resolve(c.WEB_DIST) : DEFAULT_WEB_DIST,
    dwsApiKeyConfigured: c.DWS_API_KEY,
    dwsApiHost: new URL(c.DWS_API_URL ?? "https://api.nutrient.io").host,
    dwsDocumentEngineOrigins: c.DWS_DOCUMENT_ENGINE_ORIGINS ?? [],
    dwsMaxDocuments: c.DWS_MAX_DOCUMENTS,
    dwsSessionTtlSeconds: c.DWS_SESSION_TTL_SECONDS,
    dwsMaxWorkingCopies:
      c.DWS_MAX_WORKING_COPIES > 0
        ? c.DWS_MAX_WORKING_COPIES
        : Math.min(DEFAULT_MAX_WORKING_COPIES, Math.max(0, c.DWS_MAX_DOCUMENTS - 1)),
    dwsAccountDedicated: c.DWS_ACCOUNT_DEDICATED === "1",
    dwsUnknownDocumentMinAgeSeconds: c.DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS,
    dwsRenditions: c.DWS_RENDITIONS !== undefined ? c.DWS_RENDITIONS === "1" : c.DWS_API_KEY,
    dwsRenditionDataClasses: c.DWS_RENDITIONS_DATA_CLASSES,
    dwsHtmlWaitControls:
      c.DWS_HTML_WAIT_CONTROLS === "1"
        ? {
            waitUntil: c.DWS_HTML_WAIT_UNTIL ?? "networkidle0",
            ...(c.DWS_HTML_WAIT_MS !== undefined ? { waitMs: c.DWS_HTML_WAIT_MS } : {}),
            ...(c.DWS_HTML_WAIT_SELECTOR !== undefined ? { waitForSelector: c.DWS_HTML_WAIT_SELECTOR } : {}),
          }
        : null,
    dwsOfficeDataClasses: c.DWS_OFFICE_DATA_CLASSES,
    slack:
      c.SLACK_BOT_TOKEN && c.SLACK_SIGNING_SECRET && c.SLACK_TEAM_ID
        ? {
            teamId: c.SLACK_TEAM_ID,
            apiHost: new URL(c.SLACK_API_URL ?? "https://slack.com/api").host,
            unfurlMaxMembers: c.SLACK_UNFURL_MAX_MEMBERS,
          }
        : null,
    bridge: {
      rateMaxCalls: c.BRIDGE_RATE_MAX_CALLS,
      rateWindowSeconds: c.BRIDGE_RATE_WINDOW_SECONDS,
      writeRateMaxCalls: c.BRIDGE_WRITE_RATE_MAX_CALLS,
      writeRateWindowSeconds: c.BRIDGE_WRITE_RATE_WINDOW_SECONDS,
      renderMaxAgeSeconds: c.BRIDGE_RENDER_MAX_AGE_SECONDS,
      maxInFlightPerItem: c.BRIDGE_MAX_IN_FLIGHT_PER_ITEM,
      maxInFlight: c.BRIDGE_MAX_IN_FLIGHT,
      maxFileInFlight: c.BRIDGE_MAX_FILE_IN_FLIGHT,
      callDeadlineSeconds: c.BRIDGE_CALL_DEADLINE_SECONDS,
    },
    state: {
      maxValueBytes: c.ARTIFACT_STATE_MAX_VALUE_BYTES,
      maxKeys: c.ARTIFACT_STATE_MAX_KEYS,
      maxTotalBytes: c.ARTIFACT_STATE_MAX_TOTAL_BYTES,
    },
    files: {
      maxFileBytes: c.ARTIFACT_FILES_MAX_FILE_BYTES ?? Math.min(10 * MiB, c.MAX_UPLOAD_BYTES),
      maxFiles: c.ARTIFACT_FILES_MAX_FILES,
      maxTotalBytes: c.ARTIFACT_FILES_MAX_TOTAL_BYTES,
    },
    ai: {
      configured: c.AI_GATEWAY_API_KEY,
      apiHost: new URL(c.AI_GATEWAY_BASE_URL ?? AI_GATEWAY_DEFAULT_BASE_URL).host,
      models: c.AI_GATEWAY_MODELS,
      defaultModel:
        c.AI_GATEWAY_DEFAULT_MODEL ??
        (c.AI_GATEWAY_MODELS.includes(AI_GATEWAY_DEFAULT_MODEL)
          ? AI_GATEWAY_DEFAULT_MODEL
          : (c.AI_GATEWAY_MODELS[0] as string)),
      rateMaxCalls: c.AI_RATE_MAX_CALLS,
      rateWindowSeconds: c.AI_RATE_WINDOW_SECONDS,
      maxInFlightPerItem: c.AI_MAX_IN_FLIGHT_PER_ITEM,
      maxInFlight: c.AI_MAX_IN_FLIGHT,
      dailyTokenBudgetPerItem: c.AI_DAILY_TOKEN_BUDGET_PER_ITEM,
      maxOutputTokens: c.AI_MAX_OUTPUT_TOKENS,
      maxInputChars: c.AI_MAX_INPUT_CHARS,
    },
    linearConfigured: c.LINEAR_API_KEY,
    githubConfigured: c.GITHUB_TOKEN,
    connector: {
      rateMaxCalls: c.CONNECTOR_RATE_MAX_CALLS,
      rateWindowSeconds: c.CONNECTOR_RATE_WINDOW_SECONDS,
      maxInFlightPerItem: c.CONNECTOR_MAX_IN_FLIGHT_PER_ITEM,
      maxInFlight: c.CONNECTOR_MAX_IN_FLIGHT,
    },
  };
}
