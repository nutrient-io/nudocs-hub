import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FsBlobStore } from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_WEB_DIST,
  isAllowedNutrientDocumentEngineOrigin,
  loadConfig,
} from "../src/config.js";
import { baseEnv } from "./helpers.js";

function errorOf(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error("expected loadConfig to throw");
}

/**
 * The problems loadConfig refused env for, or null when it accepted it: a case asserts on the
 * refusal itself, so when its bound is gone it fails on its own assertion, naming its variable,
 * not in a helper.
 */
function issuesOf(env: Record<string, string | undefined>): string[] | null {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.issues;
    throw err;
  }
  return null;
}

describe("config", () => {
  it("AUTH_MODE=dev with NODE_ENV=production refuses to build config", () => {
    const err = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "dev",
        APP_ORIGIN: "https://hub.example.com",
      }),
    );
    expect(err.message).toContain("AUTH_MODE=dev is not allowed when NODE_ENV=production");
  });

  it("MCP_MAX_INLINE_BYTES defaults to 25 MiB and must be a positive integer", () => {
    expect(loadConfig(baseEnv()).mcpMaxInlineBytes).toBe(25 * 1024 * 1024);
    expect(loadConfig(baseEnv({ MCP_MAX_INLINE_BYTES: "1024" })).mcpMaxInlineBytes).toBe(1024);
    for (const bad of ["0", "-1", "1e6", "lots"]) {
      expect(errorOf(baseEnv({ MCP_MAX_INLINE_BYTES: bad })).message, bad).toContain("MCP_MAX_INLINE_BYTES");
    }
  });

  it("PURGE_INTERVAL_SECONDS defaults to 600, accepts 0 (disabled) and 1..86400, and rejects anything else by name", () => {
    /** The parsed value, or the list of problems: so an accepted bad value or a refused good one fails an assertion. */
    const parse = (value: string | undefined): number | string[] => {
      try {
        return loadConfig(baseEnv({ PURGE_INTERVAL_SECONDS: value })).purgeIntervalSeconds;
      } catch (err) {
        if (err instanceof ConfigError) return err.issues;
        throw err;
      }
    };
    expect(parse(undefined), "unset means the default").toBe(600);
    for (const [value, seconds] of [
      ["0", 0],
      ["1", 1],
      ["86400", 86400],
      [" 30 ", 30], // trimmed, as every integer variable is
    ] as const) {
      expect(parse(value), `${JSON.stringify(value)} is accepted`).toBe(seconds);
    }
    // Rejected: over one day, negative, fractional, exponent, not a number, and empty after
    // trimming (as for every integer variable here, e.g. MAX_UPLOAD_BYTES; unset means default).
    for (const bad of ["86401", "-1", "1.5", "1e3", "abc", "", "   "]) {
      expect(parse(bad), `${JSON.stringify(bad)} is rejected, naming the variable`).toEqual([
        expect.stringContaining("PURGE_INTERVAL_SECONDS"),
      ]);
    }
    expect(errorOf(baseEnv({ MAX_UPLOAD_BYTES: "" })).message).toContain("MAX_UPLOAD_BYTES");
    expect(parse("86401")).toEqual([
      "PURGE_INTERVAL_SECONDS must be at most 86400 (0 disables the scheduled purge)",
    ]);
    // A bad value is not echoed back.
    expect(parse("purge-value-93ab")).toEqual(["PURGE_INTERVAL_SECONDS: must be a non-negative integer"]);
  });

  it("AUTH_MODE=dev is accepted outside production", () => {
    expect(loadConfig(baseEnv({ NODE_ENV: "development", AUTH_MODE: "dev" })).authMode).toBe("dev");
  });

  it("parses and normalises a production cloudflare-access config with defaults", () => {
    const c = loadConfig(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "https://hub.example.com/",
        CF_ACCESS_ISSUER: "https://nutrient.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-tag",
        ALLOWED_EMAIL_DOMAINS: " Nutrient.io , pspdfkit.com ",
        BLOB_DRIVER: "fs",
      }),
    );
    expect(c.appOrigin).toBe("https://hub.example.com");
    expect(c.cfAccessIssuer).toBe("https://nutrient.cloudflareaccess.com");
    expect(c.allowedEmailDomains).toEqual(["nutrient.io", "pspdfkit.com"]);
    expect(c.maxUploadBytes).toBe(100 * 1024 * 1024);
    expect(c.maxHtmlBytes).toBe(5 * 1024 * 1024);
    expect(c.migrateOnStart).toBe(false);
  });

  it("rejects a fly.dev APP_ORIGIN in production and no longer accepts AGENT_ORIGIN", () => {
    const production = {
      NODE_ENV: "production",
      AUTH_MODE: "cloudflare-access",
      APP_ORIGIN: "https://example-app.fly.dev",
      CF_ACCESS_ISSUER: "https://nutrient.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud-tag",
      BLOB_DRIVER: "fs",
    };
    expect(errorOf(baseEnv(production)).message).toContain(
      "APP_ORIGIN must not use a fly.dev domain in production",
    );
    const cfg = loadConfig(baseEnv({ AGENT_ORIGIN: "https://example-app.fly.dev" }));
    expect("agentOrigin" in cfg).toBe(false);
  });

  it("cloudflare-access requires issuer and audience", () => {
    const err = errorOf(baseEnv({ AUTH_MODE: "cloudflare-access" }));
    expect(err.message).toContain("CF_ACCESS_ISSUER is required");
    expect(err.message).toContain("CF_ACCESS_AUD is required");
  });

  it("lists every problem and never echoes the database URL", () => {
    const err = errorOf({
      DATABASE_URL: "mysql://user:hunter2-secret@db/x",
      AUTH_MODE: "magic",
      ALLOWED_EMAIL_DOMAINS: "@nutrient.io,*.evil.com",
      MAX_UPLOAD_BYTES: "-5",
    });
    expect(err.issues.length).toBeGreaterThanOrEqual(5);
    expect(err.message).toMatch(/DATABASE_URL/);
    expect(err.message).toMatch(/BLOB_ROOT/);
    expect(err.message).toMatch(/APP_ORIGIN/);
    expect(err.message).toMatch(/ALLOWED_EMAIL_DOMAINS/);
    expect(err.message).toMatch(/MAX_UPLOAD_BYTES/);
    expect(err.message).not.toContain("hunter2-secret");
  });

  it("rejects an APP_ORIGIN with a path, and http origins in production", () => {
    expect(errorOf(baseEnv({ APP_ORIGIN: "https://hub.example.test/app" })).message).toMatch(/origin/);
    expect(
      errorOf(
        baseEnv({
          NODE_ENV: "production",
          AUTH_MODE: "cloudflare-access",
          APP_ORIGIN: "http://hub.example.test",
          CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
          CF_ACCESS_AUD: "a",
        }),
      ).message,
    ).toMatch(/APP_ORIGIN must be https in production/);
  });

  it("MAX_HTML_BYTES may not exceed MAX_UPLOAD_BYTES", () => {
    expect(errorOf(baseEnv({ MAX_UPLOAD_BYTES: "1000", MAX_HTML_BYTES: "2000" })).message).toMatch(
      /MAX_HTML_BYTES must not exceed/,
    );
  });

  it("CONTENT_ORIGIN_TEMPLATE is required and parsed with the sandbox package's template parser", () => {
    expect(errorOf(baseEnv({ CONTENT_ORIGIN_TEMPLATE: undefined })).message).toContain(
      "CONTENT_ORIGIN_TEMPLATE is required",
    );
    for (const bad of [
      "https://hubcontent.test",
      "https://{label}.hubcontent.test/path",
      "https://x{label}.hubcontent.test",
      "https://{label}.{label}.hubcontent.test",
      "ftp://{label}.hubcontent.test",
      "https://{label}.HubContent.test",
    ]) {
      expect(errorOf(baseEnv({ CONTENT_ORIGIN_TEMPLATE: bad })).message, bad).toContain(
        "CONTENT_ORIGIN_TEMPLATE must look like",
      );
    }
  });

  it("the development pair (hub.localhost, {label}.hubcontent.localhost, same port) is accepted", () => {
    const c = loadConfig(
      baseEnv({
        NODE_ENV: "development",
        APP_ORIGIN: "http://hub.localhost:3000",
        CONTENT_ORIGIN_TEMPLATE: "http://{label}.hubcontent.localhost:3000",
      }),
    );
    expect(c.contentOriginTemplate).toBe("http://{label}.hubcontent.localhost:3000");
    expect(c.contentFrameSrc).toBe("http://*.hubcontent.localhost:3000");
    expect(c.contentHostSuffix).toBe("hubcontent.localhost");
    const prod = loadConfig(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "https://hub.example.com",
        CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
        CF_ACCESS_AUD: "a",
        CONTENT_ORIGIN_TEMPLATE: "https://{label}.hub-content.example:443",
        BLOB_DRIVER: "fs",
      }),
    );
    expect(prod.contentFrameSrc).toBe("https://*.hub-content.example");
  });

  it("the content origins must be a different site from the app", () => {
    const cases: [string, string][] = [
      // one host is the other, or a dot-suffix of it
      ["https://hub.example.test", "https://{label}.hub.example.test"],
      ["https://hub.example.test", "https://{label}.example.test"],
      ["https://content.hub.example.test", "https://{label}.hub.example.test"],
      ["http://hub.localhost:3000", "http://{label}.localhost:3000"],
      // same last two labels
      ["https://hub.example.test", "https://{label}.content.example.test"],
      ["https://hub.example.com", "https://{label}.content.example.com"],
    ];
    for (const [app, template] of cases) {
      expect(
        errorOf(baseEnv({ APP_ORIGIN: app, CONTENT_ORIGIN_TEMPLATE: template })).message,
        `${app} ${template}`,
      ).toMatch(/CONTENT_ORIGIN_TEMPLATE must be a different site from APP_ORIGIN/);
    }
  });

  it("a trailing dot on the app host does not get past the different-site check", () => {
    // URL keeps the dot (hub.example.test.), which no label comparison would match otherwise.
    expect(() =>
      loadConfig(
        baseEnv({
          APP_ORIGIN: "https://hub.example.test.",
          CONTENT_ORIGIN_TEMPLATE: "https://{label}.example.test",
        }),
      ),
    ).toThrow(/CONTENT_ORIGIN_TEMPLATE must be a different site from APP_ORIGIN/);
    expect(() =>
      loadConfig(
        baseEnv({
          APP_ORIGIN: "https://hub.example.test.",
          CONTENT_ORIGIN_TEMPLATE: "https://{label}.content.example.test",
        }),
      ),
    ).toThrow(/CONTENT_ORIGIN_TEMPLATE must be a different site from APP_ORIGIN/);
  });

  it("in production the content origins must be https", () => {
    const err = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "https://hub.example.com",
        CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
        CF_ACCESS_AUD: "a",
        CONTENT_ORIGIN_TEMPLATE: "http://{label}.hub-content.example",
      }),
    );
    expect(err.message).toContain("CONTENT_ORIGIN_TEMPLATE must be https in production");
  });

  it("WEB_DIST defaults to apps/web/dist and is resolved to an absolute path", () => {
    expect(loadConfig(baseEnv({ WEB_DIST: undefined })).webDist).toBe(DEFAULT_WEB_DIST);
    expect(DEFAULT_WEB_DIST).toBe(resolve(import.meta.dirname, "../../web/dist"));
    expect(loadConfig(baseEnv({ WEB_DIST: "some/dir" })).webDist).toBe(resolve("some/dir"));
  });

  it("keeps the legacy Viewer upgrade prompt off by default, even with a conversion key", () => {
    expect(loadConfig(baseEnv()).features.dws_upgrade_cta).toBe(false);
    expect(loadConfig(baseEnv({ DWS_API_KEY: "test-conversions" })).features.dws_upgrade_cta).toBe(false);
  });

  it("DWS_API_KEY: only its presence is kept, never the value", () => {
    const none = loadConfig(baseEnv());
    expect(none.dwsApiKeyConfigured).toBe(false);
    const blank = loadConfig(baseEnv({ DWS_API_KEY: "  " }));
    expect(blank.dwsApiKeyConfigured).toBe(false);
    const set = loadConfig(baseEnv({ DWS_API_KEY: "dws-value-31c7" }));
    expect(set.dwsApiKeyConfigured).toBe(true);
    expect(JSON.stringify(set)).not.toMatch(/dws-value-31c7/);
  });

  it("lists every new problem at once and echoes none of the values", () => {
    const err = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "http://hub.example.test",
        CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
        CF_ACCESS_AUD: "a",
        CONTENT_ORIGIN_TEMPLATE: "https://{label}.secret-content-name-77.test/x",
        DWS_API_KEY: "dws-secret-value-5e2b",
        MAX_UPLOAD_BYTES: "lots",
      }),
    );
    expect(err.message).toMatch(/APP_ORIGIN must be https in production/);
    expect(err.message).toMatch(/CONTENT_ORIGIN_TEMPLATE must look like/);
    expect(err.message).toMatch(/MAX_UPLOAD_BYTES/);
    for (const value of ["secret-content-name-77", "dws-secret-value-5e2b", "lots"]) {
      expect(err.message).not.toContain(value);
    }
    const siteErr = errorOf(
      baseEnv({
        APP_ORIGIN: "https://hub.private-name-41.test",
        CONTENT_ORIGIN_TEMPLATE: "https://{label}.cdn.private-name-41.test",
        DWS_API_KEY: "dws-secret-value-5e2b",
      }),
    );
    expect(siteErr.message).toMatch(/different site/);
    expect(siteErr.message).not.toContain("private-name-41");
    expect(siteErr.message).not.toContain("dws-secret-value-5e2b");
  });
});

const PROD = {
  NODE_ENV: "production",
  AUTH_MODE: "cloudflare-access",
  APP_ORIGIN: "https://hub.example.com",
  CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
  CF_ACCESS_AUD: "a",
};
const S3_VARS = {
  AWS_ACCESS_KEY_ID: "tid_dummy-access-key-id-6a1f",
  AWS_SECRET_ACCESS_KEY: "tsec_dummy-secret-value-93be",
  AWS_ENDPOINT_URL_S3: "https://fly.storage.tigris.dev",
  AWS_REGION: "auto",
  BUCKET_NAME: "artifact-hub-blobs",
};

describe("config: blob driver", () => {
  it("defaults to fs outside production, which needs BLOB_ROOT", () => {
    const c = loadConfig(baseEnv());
    expect(c.blobDriver).toBe("fs");
    expect(c.blobRoot).toBe("./.data/blobs");
    expect(c.s3).toBeNull();
    expect(errorOf(baseEnv({ BLOB_ROOT: undefined })).message).toContain(
      "BLOB_ROOT is required when BLOB_DRIVER=fs",
    );
  });

  it("production refuses to start without an explicit BLOB_DRIVER, even when BLOB_ROOT is set", () => {
    const err = errorOf(baseEnv({ ...PROD, BLOB_DRIVER: undefined }));
    expect(err.message).toContain("BLOB_DRIVER is required when NODE_ENV=production");
    expect(errorOf(baseEnv({ ...PROD, BLOB_DRIVER: " " })).message).toContain("BLOB_DRIVER is required");
    // Explicit fs is a choice production may make (e.g. with a mounted volume).
    expect(loadConfig(baseEnv({ ...PROD, BLOB_DRIVER: "fs" })).blobDriver).toBe("fs");
  });

  it("BLOB_DRIVER must be fs, s3, or storage2", () => {
    expect(errorOf(baseEnv({ BLOB_DRIVER: "disk" })).message).toContain(
      "BLOB_DRIVER must be fs, s3, or storage2",
    );
  });

  it("storage2 driver validates endpoint and api key without keeping the secret in Config", () => {
    const secret = "s2_secret_never_logged_8844";
    const cfg = loadConfig(
      baseEnv({
        BLOB_DRIVER: "storage2",
        STORAGE2_ENDPOINT: "https://storage2.example.com",
        STORAGE2_API_KEY: secret,
        STORAGE2_TENANT_ID: "nutrient",
        ALLOW_CUSTOMER_DATA_CLASS: "1",
      }),
    );
    expect(cfg.blobDriver).toBe("storage2");
    expect(cfg.storage2).toEqual({ endpointHost: "storage2.example.com", tenantId: "nutrient" });
    expect(cfg.allowCustomerDataClass).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain(secret);
  });

  it("s3 needs the five variables, not BLOB_ROOT, and the config keeps only bucket and endpoint host", () => {
    const c = loadConfig(baseEnv({ ...PROD, BLOB_DRIVER: "s3", BLOB_ROOT: undefined, ...S3_VARS }));
    expect(c.blobDriver).toBe("s3");
    expect(c.blobRoot).toBeNull();
    expect(c.s3).toEqual({ bucket: "artifact-hub-blobs", endpointHost: "fly.storage.tigris.dev" });
    const serialised = JSON.stringify(c);
    expect(serialised).not.toContain(S3_VARS.AWS_SECRET_ACCESS_KEY);
    expect(serialised).not.toContain(S3_VARS.AWS_ACCESS_KEY_ID);
  });

  it("s3 lists every missing variable at once", () => {
    const err = errorOf(baseEnv({ BLOB_DRIVER: "s3", AWS_REGION: "  " }));
    for (const name of Object.keys(S3_VARS)) {
      expect(err.message).toContain(`${name} is required when BLOB_DRIVER=s3`);
    }
    expect(err.issues).toHaveLength(5);
  });

  it("the endpoint must be an http(s) URL, and https in production", () => {
    expect(
      errorOf(baseEnv({ BLOB_DRIVER: "s3", ...S3_VARS, AWS_ENDPOINT_URL_S3: "fly.storage.tigris.dev" }))
        .message,
    ).toContain("AWS_ENDPOINT_URL_S3 must be an http(s) URL");
    // A value pasted into the wrong variable (a key in the endpoint slot) is not echoed back.
    const misplaced = errorOf(
      baseEnv({ BLOB_DRIVER: "s3", ...S3_VARS, AWS_ENDPOINT_URL_S3: "misplaced-key-value-7731" }),
    ).message;
    expect(misplaced).toContain("AWS_ENDPOINT_URL_S3 must be an http(s) URL");
    expect(misplaced).not.toContain("misplaced-key-value-7731");
    expect(
      loadConfig(baseEnv({ BLOB_DRIVER: "s3", ...S3_VARS, AWS_ENDPOINT_URL_S3: "http://127.0.0.1:54333" }))
        .s3,
    ).toEqual({ bucket: S3_VARS.BUCKET_NAME, endpointHost: "127.0.0.1:54333" });
    expect(
      errorOf(
        baseEnv({ ...PROD, BLOB_DRIVER: "s3", ...S3_VARS, AWS_ENDPOINT_URL_S3: "http://127.0.0.1:54333" }),
      ).message,
    ).toContain("AWS_ENDPOINT_URL_S3 must be https in production");
  });

  it("s3 variables are not checked with the fs driver", () => {
    expect(loadConfig(baseEnv({ BLOB_DRIVER: "fs", AWS_ENDPOINT_URL_S3: "not a url" })).blobDriver).toBe(
      "fs",
    );
  });

  it("reports s3 problems together with others and echoes neither key nor any value", () => {
    const err = errorOf(
      baseEnv({
        ...PROD,
        APP_ORIGIN: "http://hub.example.test",
        BLOB_DRIVER: "s3",
        AWS_ACCESS_KEY_ID: S3_VARS.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: S3_VARS.AWS_SECRET_ACCESS_KEY,
        AWS_ENDPOINT_URL_S3: "http://private-endpoint-name-58.test",
        AWS_REGION: undefined,
        BUCKET_NAME: "private-bucket-name-12",
        MAX_UPLOAD_BYTES: "lots",
      }),
    );
    expect(err.message).toMatch(/APP_ORIGIN must be https in production/);
    expect(err.message).toMatch(/AWS_ENDPOINT_URL_S3 must be https in production/);
    expect(err.message).toMatch(/AWS_REGION is required when BLOB_DRIVER=s3/);
    expect(err.message).toMatch(/MAX_UPLOAD_BYTES/);
    for (const value of [
      S3_VARS.AWS_SECRET_ACCESS_KEY,
      S3_VARS.AWS_ACCESS_KEY_ID,
      "private-endpoint-name-58",
      "private-bucket-name-12",
    ]) {
      expect(err.message).not.toContain(value);
    }
  });
});

describe("DWS_OFFICE_DATA_CLASSES", () => {
  // Read by the same function as DWS_RENDITIONS_DATA_CLASSES, so the two lists keep the same rules
  // and the same start-up errors (below, and "DWS_RENDITIONS_DATA_CLASSES is its own list").
  it("defaults to working only, never the PDF viewer's list; confidential only when named", () => {
    expect(loadConfig(baseEnv()).dwsOfficeDataClasses).toEqual(["working"]);
    for (const [value, want] of [
      ["working", ["working"]],
      ["confidential", ["confidential"]],
      [" working , confidential ", ["working", "confidential"]],
      [" confidential , working ,working", ["working", "confidential"]],
      ["working,", ["working"]],
    ] as const) {
      expect(loadConfig(baseEnv({ DWS_OFFICE_DATA_CLASSES: value })).dwsOfficeDataClasses, value).toEqual(
        want,
      );
    }
  });
  it("refuses customer however it is written, and an unknown or empty value, at start-up", () => {
    for (const value of ["customer", "working,customer", "Customer"]) {
      expect(errorOf(baseEnv({ DWS_OFFICE_DATA_CLASSES: value })).issues, value).toEqual([
        "DWS_OFFICE_DATA_CLASSES may not name customer: customer items are never sent to DWS (C2)",
      ]);
    }
    for (const value of ["", "   ", ",", "secret", "working,secret", "Working"]) {
      expect(errorOf(baseEnv({ DWS_OFFICE_DATA_CLASSES: value })).issues, value).toEqual([
        "DWS_OFFICE_DATA_CLASSES must list one or more of: working, confidential",
      ]);
    }
  });
  it("is independent of DWS_RENDITIONS_DATA_CLASSES", () => {
    const c = loadConfig(
      baseEnv({ DWS_OFFICE_DATA_CLASSES: "confidential", DWS_RENDITIONS_DATA_CLASSES: "working" }),
    );
    expect([c.dwsOfficeDataClasses, c.dwsRenditionDataClasses]).toEqual([["confidential"], ["working"]]);
  });
});

describe("the PDF viewer's DWS settings", () => {
  it("defaults: no engines without DWS, 8 documents, one-hour sessions, api.nutrient.io", () => {
    const c = loadConfig(baseEnv({ DWS_DOCUMENT_ENGINE_ORIGINS: undefined }));
    expect([c.dwsDocumentEngineOrigins, c.dwsMaxDocuments, c.dwsSessionTtlSeconds, c.dwsApiHost]).toEqual([
      [],
      8,
      3600,
      "api.nutrient.io",
    ]);
  });

  it("DWS_DOCUMENT_ENGINE_ORIGINS is optional with DWS_API_KEY (auto-discovery mode), lists origins only when set, and must be https in production", () => {
    const auto = loadConfig(baseEnv({ DWS_API_KEY: "dws-secret-value-a1", DWS_DOCUMENT_ENGINE_ORIGINS: "" }));
    expect(auto.dwsApiKeyConfigured).toBe(true);
    expect(auto.dwsDocumentEngineOrigins).toEqual([]);
    const ok = loadConfig(
      baseEnv({
        DWS_API_KEY: "dws-secret-value-a1",
        DWS_DOCUMENT_ENGINE_ORIGINS:
          " https://de.one.example.test , https://de.two.example.test:8443,https://de.one.example.test",
      }),
    );
    expect(ok.dwsDocumentEngineOrigins).toEqual([
      "https://de.one.example.test",
      "https://de.two.example.test:8443",
    ]);
    for (const bad of [
      ",",
      " , , ",
      "de.example.test",
      "https://de.example.test/path",
      "https://*.example.test",
      "ftp://de.example.test",
    ]) {
      expect(errorOf(baseEnv({ DWS_DOCUMENT_ENGINE_ORIGINS: bad })).message, bad).toContain(
        "DWS_DOCUMENT_ENGINE_ORIGINS",
      );
    }
    const prod = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "https://hub.example.test",
        CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
        CF_ACCESS_AUD: "a",
        BLOB_DRIVER: "fs",
        DWS_API_KEY: "dws-secret-value-a1",
        DWS_DOCUMENT_ENGINE_ORIGINS: "http://de.example.test",
        DWS_API_URL: "http://dws.example.test",
      }),
    );
    expect(prod.message).toContain("DWS_DOCUMENT_ENGINE_ORIGINS must be https in production");
    expect(prod.message).toContain("DWS_API_URL must be https in production");
    expect(prod.message).not.toContain("dws-secret-value-a1");
  });

  it("isAllowedNutrientDocumentEngineOrigin admits only canonical HTTPS subdomains of nutrient.io and nutrient-powered.io", () => {
    for (const good of [
      "https://de.nutrient.io",
      "https://tenant-1.eu.nutrient-powered.io",
      "https://a1.b2.nutrient.io",
    ]) {
      expect(isAllowedNutrientDocumentEngineOrigin(good), good).toBe(true);
    }
    for (const bad of [
      "",
      "http://de.nutrient.io",
      "https://nutrient.io",
      "https://nutrient-powered.io",
      "https://de.nutrient.io:8443",
      "https://de.nutrient.io/",
      "https://de.nutrient.io/path",
      "https://user:pass@de.nutrient.io",
      "https://de.nutrient.io.evil.test",
      "https://evil-nutrient.io",
      "https://127.0.0.1",
      "https://de.elsewhere.example.test",
    ]) {
      expect(isAllowedNutrientDocumentEngineOrigin(bad), bad).toBe(false);
    }
  });

  it("supports zero-config *.localhost local quickstart origins and still refuses AUTH_MODE=dev in production", () => {
    const local = loadConfig(
      baseEnv({
        NODE_ENV: "development",
        AUTH_MODE: "dev",
        APP_ORIGIN: "http://hub.localhost:8080",
        CONTENT_ORIGIN_TEMPLATE: "http://{label}.hubcontent.localhost:8080",
        ALLOWED_EMAIL_DOMAINS: "example.com,local.dev",
        ORG_NAME: "Local Evaluation",
        BRAND_NAME: "NuDocs Hub",
      }),
    );
    expect(local.appOrigin).toBe("http://hub.localhost:8080");
    expect(local.contentFrameSrc).toBe("http://*.hubcontent.localhost:8080");
    expect(local.contentHostSuffix).toBe("hubcontent.localhost");
    expect(local.allowedEmailDomains).toEqual(["example.com", "local.dev"]);

    const prod = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "dev",
        APP_ORIGIN: "https://hub.localhost:8080",
        CONTENT_ORIGIN_TEMPLATE: "https://{label}.hubcontent.localhost:8080",
      }),
    );
    expect(prod.message).toContain("AUTH_MODE=dev is not allowed when NODE_ENV=production");
  });

  it("DWS_MAX_DOCUMENTS and DWS_SESSION_TTL_SECONDS are bounded", () => {
    expect(loadConfig(baseEnv({ DWS_MAX_DOCUMENTS: "3", DWS_SESSION_TTL_SECONDS: "60" }))).toMatchObject({
      dwsMaxDocuments: 3,
      dwsSessionTtlSeconds: 60,
    });
    for (const [k, v] of [
      ["DWS_MAX_DOCUMENTS", "0"],
      ["DWS_MAX_DOCUMENTS", "many"],
      ["DWS_SESSION_TTL_SECONDS", "59"],
      ["DWS_SESSION_TTL_SECONDS", "86401"],
    ] as const) {
      expect(errorOf(baseEnv({ [k]: v })).message, `${k}=${v}`).toContain(k);
    }
  });
});

describe("DWS reconciliation settings", () => {
  it("DWS_ACCOUNT_DEDICATED is off by default and only 0 or 1; the unknown-document minimum age is 1800 s, from 600 s to 30 days", () => {
    const d = loadConfig(baseEnv());
    expect([d.dwsAccountDedicated, d.dwsUnknownDocumentMinAgeSeconds]).toEqual([false, 1800]);
    expect(
      loadConfig(baseEnv({ DWS_ACCOUNT_DEDICATED: "1", DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS: "600" })),
    ).toMatchObject({ dwsAccountDedicated: true, dwsUnknownDocumentMinAgeSeconds: 600 });
    for (const [k, v] of [
      ["DWS_ACCOUNT_DEDICATED", "yes"],
      ["DWS_ACCOUNT_DEDICATED", "true"],
      ["DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS", "599"],
      ["DWS_UNKNOWN_DOCUMENT_MIN_AGE_SECONDS", "2592001"],
    ] as const) {
      expect(errorOf(baseEnv({ [k]: v })).message, `${k}=${v}`).toContain(k);
    }
  });
});

describe("DWS renditions setting", () => {
  it("DWS_RENDITIONS defaults to enabled when DWS_API_KEY is set, off without a key, can be explicitly disabled with 0, and 1 requires DWS_API_KEY", () => {
    expect(loadConfig(baseEnv()).dwsRenditions).toBe(false);
    expect(loadConfig(baseEnv({ DWS_RENDITIONS: "0" })).dwsRenditions).toBe(false);
    const withKey = {
      DWS_API_KEY: "dws-secret-value-r1",
    };
    expect(loadConfig(baseEnv(withKey)).dwsRenditions).toBe(true);
    expect(loadConfig(baseEnv({ ...withKey, DWS_RENDITIONS: "1" })).dwsRenditions).toBe(true);
    expect(loadConfig(baseEnv({ ...withKey, DWS_RENDITIONS: "0" })).dwsRenditions).toBe(false);
    const noKey = errorOf(baseEnv({ DWS_RENDITIONS: "1" }));
    expect(noKey.issues).toEqual(["DWS_RENDITIONS=1 requires DWS_API_KEY"]);
    for (const bad of ["yes", "true", "2"]) {
      expect(errorOf(baseEnv({ ...withKey, DWS_RENDITIONS: bad })).issues, bad).toEqual([
        "DWS_RENDITIONS must be 0 or 1",
      ]);
    }
    expect(JSON.stringify(loadConfig(baseEnv({ ...withKey, DWS_RENDITIONS: "1" })))).not.toContain(
      "dws-secret-value-r1",
    );
  });

  it("DWS_RENDITIONS_DATA_CLASSES is its own list: working by default, confidential only when named, customer never", () => {
    const withKey = {
      DWS_API_KEY: "dws-secret-value-r2",
      DWS_DOCUMENT_ENGINE_ORIGINS: "https://de.example.test",
      DWS_RENDITIONS: "1",
    };
    // Narrower than the PDF viewer's list (working and confidential), and never inherited from it.
    expect(loadConfig(baseEnv(withKey)).dwsRenditionDataClasses).toEqual(["working"]);
    expect(loadConfig(baseEnv()).dwsRenditionDataClasses).toEqual(["working"]);
    for (const [value, want] of [
      ["working", ["working"]],
      ["confidential", ["confidential"]],
      ["working,confidential", ["working", "confidential"]],
      [" confidential , working ,working", ["working", "confidential"]],
    ] as const) {
      expect(
        loadConfig(baseEnv({ ...withKey, DWS_RENDITIONS_DATA_CLASSES: value })).dwsRenditionDataClasses,
        value,
      ).toEqual(want);
    }
    for (const value of ["customer", "working,customer", "Customer"]) {
      expect(errorOf(baseEnv({ ...withKey, DWS_RENDITIONS_DATA_CLASSES: value })).issues, value).toEqual([
        "DWS_RENDITIONS_DATA_CLASSES may not name customer: customer items are never sent to DWS (C2)",
      ]);
    }
    for (const value of ["", "  ", ",", "public", "working,secret", "Working"]) {
      expect(errorOf(baseEnv({ ...withKey, DWS_RENDITIONS_DATA_CLASSES: value })).issues, value).toEqual([
        "DWS_RENDITIONS_DATA_CLASSES must list one or more of: working, confidential",
      ]);
    }
  });
});

describe("Slack configuration (S5)", () => {
  const token = "xoxb-config-test-value-123";
  const secret = "signing-config-test-value-456";

  it("is off without the secrets, and SLACK_TEAM_ID alone changes nothing", () => {
    expect(loadConfig(baseEnv()).slack).toBeNull();
    expect(loadConfig(baseEnv({ SLACK_TEAM_ID: "T0123ABCD" })).slack).toBeNull();
  });

  it("needs both secrets and the workspace, and never echoes a value", () => {
    const one = errorOf(baseEnv({ SLACK_BOT_TOKEN: token, SLACK_TEAM_ID: "T0123ABCD" }));
    expect(one.issues).toContain("SLACK_SIGNING_SECRET is required when SLACK_BOT_TOKEN is set");
    const other = errorOf(baseEnv({ SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: "T0123ABCD" }));
    expect(other.issues).toContain("SLACK_BOT_TOKEN is required when SLACK_SIGNING_SECRET is set");
    const team = errorOf(baseEnv({ SLACK_BOT_TOKEN: token, SLACK_SIGNING_SECRET: secret }));
    expect(team.issues).toContain("SLACK_TEAM_ID is required when the Slack secrets are set");
    const bad = errorOf(
      baseEnv({ SLACK_BOT_TOKEN: token, SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: "nope" }),
    );
    expect(bad.message).toContain("SLACK_TEAM_ID must be a Slack workspace id");
    for (const e of [one, other, team, bad]) {
      expect(e.message).not.toContain(token);
      expect(e.message).not.toContain(secret);
    }
  });

  it("keeps the values out of the config object", () => {
    const c = loadConfig(
      baseEnv({ SLACK_BOT_TOKEN: token, SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: "T0123ABCD" }),
    );
    expect(c.slack).toEqual({ teamId: "T0123ABCD", apiHost: "slack.com", unfurlMaxMembers: 1000 });
    expect(JSON.stringify(c)).not.toContain(token);
    expect(JSON.stringify(c)).not.toContain(secret);
  });

  it("requires https for SLACK_API_URL in production", () => {
    const err = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "https://hub.example.com",
        SLACK_API_URL: "http://slack.example.test/api",
      }),
    );
    expect(err.issues).toContain("SLACK_API_URL must be https in production");
  });
});

describe("the bridge's windows and ages fit the wire (final review, F4)", () => {
  it("a rate window or a write-rate window over a day is refused, naming the variable; a day is accepted", () => {
    for (const name of ["BRIDGE_RATE_WINDOW_SECONDS", "BRIDGE_WRITE_RATE_WINDOW_SECONDS"]) {
      for (const value of ["86401", "9007199254741"]) {
        const issues = issuesOf(baseEnv({ [name]: value }));
        expect([
          name,
          value,
          issues?.some((i) => i.startsWith(`${name} must be at most 86400`)) ?? "accepted",
        ]).toEqual([name, value, true]);
      }
      expect(() => loadConfig(baseEnv({ [name]: "86400" }))).not.toThrow();
    }
  });

  it("a render age whose milliseconds are not a safe whole number is refused, naming the variable", () => {
    const issues = issuesOf(baseEnv({ BRIDGE_RENDER_MAX_AGE_SECONDS: "9007199254741" }));
    expect([
      "BRIDGE_RENDER_MAX_AGE_SECONDS",
      issues?.some((i) => i.startsWith("BRIDGE_RENDER_MAX_AGE_SECONDS must be at most")) ?? "accepted",
    ]).toEqual(["BRIDGE_RENDER_MAX_AGE_SECONDS", true]);
    const largest = String(Math.floor(Number.MAX_SAFE_INTEGER / 1000));
    expect(loadConfig(baseEnv({ BRIDGE_RENDER_MAX_AGE_SECONDS: largest })).bridge.renderMaxAgeSeconds).toBe(
      Number(largest),
    );
    expect(Number.isSafeInteger(Number(largest) * 1000)).toBe(true);
  });
});

describe("config: artifact files limits and bridge file concurrency (M6c)", () => {
  it("uses sensible defaults aligned with BRIDGE_FILE_MAX_BYTES", () => {
    const c = loadConfig(baseEnv());
    expect(c.files).toEqual({
      maxFileBytes: 10 * 1024 * 1024,
      maxFiles: 200,
      maxTotalBytes: 100 * 1024 * 1024,
    });
    expect(c.bridge.maxFileInFlight).toBe(4);
  });

  it("refuses ARTIFACT_FILES_MAX_FILE_BYTES over BRIDGE_FILE_MAX_BYTES or MAX_UPLOAD_BYTES", () => {
    const overBridge = issuesOf(baseEnv({ ARTIFACT_FILES_MAX_FILE_BYTES: String(10 * 1024 * 1024 + 1) }));
    expect(overBridge?.some((i) => i.includes("ARTIFACT_FILES_MAX_FILE_BYTES"))).toBe(true);

    const overUpload = issuesOf(
      baseEnv({
        MAX_UPLOAD_BYTES: "2048",
        MAX_HTML_BYTES: "1024",
        ARTIFACT_FILES_MAX_FILE_BYTES: "4096",
      }),
    );
    expect(
      overUpload?.some((i) => i.includes("ARTIFACT_FILES_MAX_FILE_BYTES must not exceed MAX_UPLOAD_BYTES")),
    ).toBe(true);

    const ok = loadConfig(
      baseEnv({
        MAX_UPLOAD_BYTES: "4096",
        MAX_HTML_BYTES: "1024",
        ARTIFACT_FILES_MAX_FILE_BYTES: "4096",
        ARTIFACT_FILES_MAX_FILES: "10",
        ARTIFACT_FILES_MAX_TOTAL_BYTES: "16384",
        BRIDGE_MAX_FILE_IN_FLIGHT: "2",
      }),
    );
    expect(ok.files).toEqual({ maxFileBytes: 4096, maxFiles: 10, maxTotalBytes: 16384 });
    expect(ok.bridge.maxFileInFlight).toBe(2);
  });
});

describe("AI Gateway configuration (Milestone 7)", () => {
  const key = "dws_ai_secret_config_test_9911";

  it("defaults: unconfigured, api.nutrient.io, managed models, and bounded rate/concurrency/token limits", () => {
    const c = loadConfig(baseEnv());
    expect(c.ai).toEqual({
      configured: false,
      apiHost: "api.nutrient.io",
      models: ["nutrient-s", "nutrient-m", "nutrient-l"],
      defaultModel: "nutrient-m",
      rateMaxCalls: 20,
      rateWindowSeconds: 60,
      maxInFlightPerItem: 3,
      maxInFlight: 20,
      dailyTokenBudgetPerItem: 200_000,
      maxOutputTokens: 2048,
      maxInputChars: 32_768,
    });
  });

  it("AI_GATEWAY_API_KEY keeps only presence and never appears in Config or error messages", () => {
    expect(loadConfig(baseEnv({ AI_GATEWAY_API_KEY: "   " })).ai.configured).toBe(false);
    const c = loadConfig(baseEnv({ AI_GATEWAY_API_KEY: key }));
    expect(c.ai.configured).toBe(true);
    expect(JSON.stringify(c)).not.toContain(key);

    const err = errorOf(baseEnv({ AI_GATEWAY_API_KEY: key, AI_RATE_MAX_CALLS: "bad" }));
    expect(err.message).toContain("AI_RATE_MAX_CALLS");
    expect(err.message).not.toContain(key);
  });

  it("AI_GATEWAY_BASE_URL accepts http(s) with path, rejects credentials/query/fragment, and requires https in production", () => {
    const local = loadConfig(baseEnv({ AI_GATEWAY_BASE_URL: "http://127.0.0.1:4123/ai/v1/" }));
    expect(local.ai.apiHost).toBe("127.0.0.1:4123");

    for (const bad of [
      "not-a-url",
      "ftp://api.nutrient.io/ai/v1",
      "https://user:secret@api.nutrient.io/ai/v1",
      "https://api.nutrient.io/ai/v1?x=1",
      "https://api.nutrient.io/ai/v1#frag",
    ]) {
      const err = errorOf(baseEnv({ AI_GATEWAY_BASE_URL: bad }));
      expect(err.message, bad).toContain("AI_GATEWAY_BASE_URL");
      expect(err.message, bad).not.toContain("secret");
    }

    const prodErr = errorOf(
      baseEnv({
        ...PROD,
        BLOB_DRIVER: "fs",
        AI_GATEWAY_API_KEY: key,
        AI_GATEWAY_BASE_URL: "http://internal-ai.example.test/ai/v1",
      }),
    );
    expect(prodErr.issues).toContain("AI_GATEWAY_BASE_URL must be https in production");
    expect(prodErr.message).not.toContain(key);
    expect(prodErr.message).not.toContain("internal-ai.example.test");

    const prodOk = loadConfig(
      baseEnv({
        ...PROD,
        BLOB_DRIVER: "fs",
        AI_GATEWAY_API_KEY: key,
        AI_GATEWAY_BASE_URL: "https://api.nutrient.io/ai/v1",
      }),
    );
    expect(prodOk.ai.apiHost).toBe("api.nutrient.io");
  });

  it("AI_GATEWAY_MODELS and AI_GATEWAY_DEFAULT_MODEL validate names and membership", () => {
    const custom = loadConfig(
      baseEnv({
        AI_GATEWAY_MODELS: " nutrient-s , nutrient-l , nutrient-s ",
        AI_GATEWAY_DEFAULT_MODEL: "nutrient-l",
      }),
    );
    expect(custom.ai.models).toEqual(["nutrient-s", "nutrient-l"]);
    expect(custom.ai.defaultModel).toBe("nutrient-l");

    // When default model is omitted and nutrient-m is not in the custom list, falls back to first model.
    const fallback = loadConfig(baseEnv({ AI_GATEWAY_MODELS: "nutrient-s,nutrient-l" }));
    expect(fallback.ai.defaultModel).toBe("nutrient-s");

    expect(
      errorOf(baseEnv({ AI_GATEWAY_MODELS: "nutrient-s,nutrient-m", AI_GATEWAY_DEFAULT_MODEL: "nutrient-l" }))
        .issues,
    ).toContain("AI_GATEWAY_DEFAULT_MODEL must be included in AI_GATEWAY_MODELS");

    expect(errorOf(baseEnv({ AI_GATEWAY_MODELS: "bad model!" })).message).toContain("AI_GATEWAY_MODELS");
    expect(errorOf(baseEnv({ AI_GATEWAY_DEFAULT_MODEL: "bad model!" })).message).toContain(
      "AI_GATEWAY_DEFAULT_MODEL",
    );
  });

  it("AI numeric bounds reject zero, negative, non-integers, and rate windows over a day", () => {
    const custom = loadConfig(
      baseEnv({
        AI_RATE_MAX_CALLS: "10",
        AI_RATE_WINDOW_SECONDS: "86400",
        AI_MAX_IN_FLIGHT_PER_ITEM: "2",
        AI_MAX_IN_FLIGHT: "5",
        AI_DAILY_TOKEN_BUDGET_PER_ITEM: "50000",
        AI_MAX_OUTPUT_TOKENS: "512",
        AI_MAX_INPUT_CHARS: "8192",
      }),
    );
    expect(custom.ai).toMatchObject({
      rateMaxCalls: 10,
      rateWindowSeconds: 86400,
      maxInFlightPerItem: 2,
      maxInFlight: 5,
      dailyTokenBudgetPerItem: 50000,
      maxOutputTokens: 512,
      maxInputChars: 8192,
    });

    expect(loadConfig(baseEnv({ AI_MAX_OUTPUT_TOKENS: "16384" })).ai.maxOutputTokens).toBe(16_384);

    for (const [k, v] of [
      ["AI_RATE_MAX_CALLS", "0"],
      ["AI_RATE_WINDOW_SECONDS", "0"],
      ["AI_RATE_WINDOW_SECONDS", "86401"],
      ["AI_MAX_IN_FLIGHT_PER_ITEM", "0"],
      ["AI_MAX_IN_FLIGHT", "-1"],
      ["AI_DAILY_TOKEN_BUDGET_PER_ITEM", "0"],
      ["AI_MAX_OUTPUT_TOKENS", "abc"],
      ["AI_MAX_OUTPUT_TOKENS", "16385"],
      ["AI_MAX_INPUT_CHARS", "0"],
    ] as const) {
      expect(errorOf(baseEnv({ [k]: v })).message, `${k}=${v}`).toContain(k);
    }
  });
});

describe("Linear connector configuration and connector bounds (Milestone 8)", () => {
  const apiUrl = "https://custom-linear.example.test/graphql";
  const apiKey = "lin_api_ConfigTestSecretToken99887766";
  const allowed = "ENG,OPS2";

  it("is off by default and exposes only linearConfigured: false with default connector bounds", () => {
    const c = loadConfig(baseEnv());
    expect(c.linearConfigured).toBe(false);
    expect(c.connector).toEqual({
      rateMaxCalls: 30,
      rateWindowSeconds: 60,
      maxInFlightPerItem: 4,
      maxInFlight: 20,
    });
  });

  it("accepts a complete Linear configuration without storing key, URL, or allowlist in Config", () => {
    const c = loadConfig(
      baseEnv({
        LINEAR_API_KEY: apiKey,
        LINEAR_API_URL: apiUrl,
        LINEAR_ALLOWED_TEAMS: " ENG , OPS2 ",
      }),
    );
    expect(c.linearConfigured).toBe(true);
    const serialized = JSON.stringify(c);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain(apiUrl);
    expect(serialized).not.toContain("custom-linear");
    expect(serialized).not.toContain("OPS2");

    // Default API URL requires only LINEAR_API_KEY.
    expect(loadConfig(baseEnv({ LINEAR_API_KEY: apiKey })).linearConfigured).toBe(true);
  });

  it("fails closed when optional Linear variables are set without LINEAR_API_KEY and never echoes values", () => {
    const partialCases: [string, Record<string, string>][] = [
      ["only api url", { LINEAR_API_URL: apiUrl }],
      ["only allowed teams", { LINEAR_ALLOWED_TEAMS: allowed }],
      ["url + allowed teams", { LINEAR_API_URL: apiUrl, LINEAR_ALLOWED_TEAMS: allowed }],
    ];
    for (const [label, overrides] of partialCases) {
      const err = errorOf(baseEnv(overrides));
      expect(err.issues, label).toContain("LINEAR_API_KEY is required when Linear is configured");
      expect(err.message, label).not.toContain(apiUrl);
      expect(err.message, label).not.toContain("OPS2");
    }
  });

  it("validates LINEAR_API_URL shape, embedded credentials, query/fragment, and production https requirement", () => {
    const badUrls = [
      "not-a-url",
      "ftp://linear.example.test/graphql",
      "https://user:supersecret@linear.example.test/graphql",
      "https://linear.example.test/graphql?secret=1",
      "https://linear.example.test/graphql#frag",
    ];
    for (const u of badUrls) {
      const err = errorOf(baseEnv({ LINEAR_API_URL: u, LINEAR_API_KEY: apiKey }));
      expect(err.message, u).toContain("LINEAR_API_URL");
      expect(err.message, u).not.toContain("supersecret");
      expect(err.message, u).not.toContain(apiKey);
    }

    // Plain http is allowed in test/development (for local FakeLinear), refused in production.
    expect(
      loadConfig(
        baseEnv({
          NODE_ENV: "test",
          LINEAR_API_URL: "http://127.0.0.1:41234/graphql",
          LINEAR_API_KEY: apiKey,
        }),
      ).linearConfigured,
    ).toBe(true);

    const prod = errorOf(
      baseEnv({
        NODE_ENV: "production",
        AUTH_MODE: "cloudflare-access",
        APP_ORIGIN: "https://hub.example.test",
        CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-1",
        BLOB_DRIVER: "fs",
        LINEAR_API_URL: "http://plain-linear.internal.test/graphql",
        LINEAR_API_KEY: apiKey,
      }),
    );
    expect(prod.issues).toContain("LINEAR_API_URL must be https in production");
    expect(prod.message).not.toContain("plain-linear.internal.test");
    expect(prod.message).not.toContain(apiKey);
  });

  it("validates LINEAR_API_KEY control chars and LINEAR_ALLOWED_TEAMS without echoing values", () => {
    const nlKey = `${apiKey}\nline2`;
    const tokErr = errorOf(baseEnv({ LINEAR_API_KEY: nlKey }));
    expect(tokErr.issues).toContain("LINEAR_API_KEY must not contain control characters or line breaks");
    expect(tokErr.message).not.toContain(apiKey);

    for (const badTeams of ["", "  ", "ENG,", ",ENG", "eng", "1TEAM", "ENG-1", "ENG,bad_key"]) {
      const err = errorOf(
        baseEnv({
          LINEAR_API_KEY: apiKey,
          LINEAR_ALLOWED_TEAMS: badTeams,
        }),
      );
      expect(err.message, badTeams).toContain("LINEAR_ALLOWED_TEAMS");
      expect(err.message, badTeams).not.toContain("bad_key");
      expect(err.message, badTeams).not.toContain(apiKey);
    }
  });

  it("parses and bounds CONNECTOR_* settings", () => {
    const custom = loadConfig(
      baseEnv({
        CONNECTOR_RATE_MAX_CALLS: "15",
        CONNECTOR_RATE_WINDOW_SECONDS: "86400",
        CONNECTOR_MAX_IN_FLIGHT_PER_ITEM: "2",
        CONNECTOR_MAX_IN_FLIGHT: "10",
      }),
    );
    expect(custom.connector).toEqual({
      rateMaxCalls: 15,
      rateWindowSeconds: 86400,
      maxInFlightPerItem: 2,
      maxInFlight: 10,
    });

    for (const [key, value] of [
      ["CONNECTOR_RATE_MAX_CALLS", "0"],
      ["CONNECTOR_RATE_MAX_CALLS", "-1"],
      ["CONNECTOR_RATE_MAX_CALLS", "abc"],
      ["CONNECTOR_RATE_WINDOW_SECONDS", "0"],
      ["CONNECTOR_RATE_WINDOW_SECONDS", "86401"],
      ["CONNECTOR_RATE_WINDOW_SECONDS", "9007199254741"],
      ["CONNECTOR_MAX_IN_FLIGHT_PER_ITEM", "0"],
      ["CONNECTOR_MAX_IN_FLIGHT", "0"],
    ] as const) {
      const err = errorOf(baseEnv({ [key]: value }));
      expect(err.message, `${key}=${value}`).toContain(key);
    }
  });

  it("rejects BLOB_ROOT escaping BLOB_VOLUME_ROOT via existing or dangling symlinks", async () => {
    const root = mkdtempSync(join(tmpdir(), "hub-blob-vol-"));
    try {
      const vol = join(root, "vol");
      const outside = join(root, "outside");
      mkdirSync(vol, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const inVolSub = join(vol, "sub");
      mkdirSync(inVolSub, { recursive: true });
      const escapeLink = join(vol, "escape");
      symlinkSync(outside, escapeLink);
      const danglingEscape = join(vol, "dangling");
      symlinkSync(join(outside, "future-outside"), danglingEscape);
      // Nested relative symlink with `..`: lexically `vol/nested/..` looks like `vol`,
      // but POSIX resolves `vol/nested` -> `outside/sub` FIRST, so `..` lands in `outside`!
      const outsideSub = join(outside, "sub");
      mkdirSync(outsideSub, { recursive: true });
      symlinkSync(outsideSub, join(vol, "nested"));
      const nestedDotDotEscape = join(vol, "nested-dotdot");
      symlinkSync("nested/../outside-target", nestedDotDotEscape);
      const nestedDirectDotDot = `${vol}/nested/../escaped-via-parent`;

      // Physical path inside volume (existing or yet-to-be-created) succeeds and returns canonical
      // physical path so FsBlobStore writes directly inside realpath(vol)!
      const realVol = realpathSync(vol);
      const validCfg = loadConfig(baseEnv({ BLOB_DRIVER: "fs", BLOB_VOLUME_ROOT: vol, BLOB_ROOT: inVolSub }));
      expect(validCfg.blobRoot).toBe(join(realVol, "sub"));
      const nestedValidCfg = loadConfig(
        baseEnv({ BLOB_DRIVER: "fs", BLOB_VOLUME_ROOT: vol, BLOB_ROOT: join(inVolSub, "nested-new") }),
      );
      expect(nestedValidCfg.blobRoot).toBe(join(realVol, "sub", "nested-new"));
      // Exercise actual FsBlobStore write and confirm the physical file lands inside realVol!
      const store = new FsBlobStore(nestedValidCfg.blobRoot as string);
      const ref = await store.put("org_test", new Uint8Array([1, 2, 3, 4]), "application/octet-stream");
      const writtenPath = store.pathFor(ref);
      expect(realpathSync(writtenPath).startsWith(`${realVol}/`)).toBe(true);

      // Non-directory ancestor (`regularFile/blobs`) or existing regular file as final root MUST fail!
      const regularFile = join(vol, "not-a-dir.json");
      writeFileSync(regularFile, "{}");
      for (const badNonDir of [regularFile, join(regularFile, "blobs")]) {
        const err = errorOf(baseEnv({ BLOB_DRIVER: "fs", BLOB_VOLUME_ROOT: vol, BLOB_ROOT: badNonDir }));
        expect(err.message, badNonDir).toContain("BLOB_ROOT");
      }

      // Filesystem-root volume `/` MUST accept a valid path inside `/` (component-aware relative check).
      const rootVolCfg = loadConfig(
        baseEnv({ BLOB_DRIVER: "fs", BLOB_VOLUME_ROOT: "/", BLOB_ROOT: inVolSub }),
      );
      expect(rootVolCfg.blobRoot).toBe(join(realVol, "sub"));

      // Single-pass physical resolution: config construction MUST reuse the exact validated path
      // without invoking the physical resolver a second time (preventing TOCTOU symlink substitution).
      let blobResolveCalls = 0;
      const singlePassCfg = loadConfig(
        baseEnv({ BLOB_DRIVER: "fs", BLOB_VOLUME_ROOT: vol, BLOB_ROOT: inVolSub }),
        {
          resolvePhysicalPath: (p) => {
            if (p === vol) return realVol;
            blobResolveCalls += 1;
            // If loadConfig resolved BLOB_ROOT a second time, this would return an escaped path!
            return blobResolveCalls === 1 ? join(realVol, "sub") : join(outside, "swapped");
          },
        },
      );
      expect(blobResolveCalls).toBe(1);
      expect(singlePassCfg.blobRoot).toBe(join(realVol, "sub"));

      // Symlink pointing outside volume (direct, beneath a yet-to-be-created subdir, dangling,
      // or nested symlink with `..`) MUST fail WITHOUT echoing the rejected env var values!
      for (const badRoot of [
        escapeLink,
        join(escapeLink, "nested-new"),
        danglingEscape,
        nestedDotDotEscape,
        nestedDirectDotDot,
      ]) {
        const err = errorOf(baseEnv({ BLOB_DRIVER: "fs", BLOB_VOLUME_ROOT: vol, BLOB_ROOT: badRoot }));
        expect(err.message, badRoot).toContain("BLOB_ROOT");
        expect(err.message, badRoot).toContain("BLOB_VOLUME_ROOT");
        expect(err.message, badRoot).not.toContain(badRoot);
        expect(err.message, badRoot).not.toContain(vol);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses APP_VERSION and GIT_SHA defaults, normalises commit SHAs, and rejects control chars or overly long values", () => {
    const defaults = loadConfig(baseEnv());
    expect(defaults.appVersion).toBe("0.0.0-dev");
    expect(defaults.gitSha).toBe("dev");

    const blankFallback = loadConfig(baseEnv({ APP_VERSION: "   ", GIT_SHA: "" }));
    expect(blankFallback.appVersion).toBe("0.0.0-dev");
    expect(blankFallback.gitSha).toBe("dev");

    const fullSha = loadConfig(
      baseEnv({
        APP_VERSION: " 0.1.0 ",
        GIT_SHA: "1FE16E970123456789ABCDEF0123456789ABCDEF",
      }),
    );
    expect(fullSha.appVersion).toBe("0.1.0");
    expect(fullSha.gitSha).toBe("1fe16e9");

    const unknownSha = loadConfig(baseEnv({ APP_VERSION: "0.2.0-rc.1", GIT_SHA: "unknown" }));
    expect(unknownSha.appVersion).toBe("0.2.0-rc.1");
    expect(unknownSha.gitSha).toBe("unknown");

    for (const [key, value] of [
      ["APP_VERSION", "0.1.0\nbad"],
      ["GIT_SHA", "abc1234\rbad"],
      ["APP_VERSION", "v".repeat(65)],
      ["GIT_SHA", "a".repeat(65)],
    ] as const) {
      const err = errorOf(baseEnv({ [key]: value }));
      expect(err.message, `${key}=${JSON.stringify(value)}`).toContain(key);
    }
  });
});
