import { fileURLToPath } from "node:url";
import { createApp } from "../../apps/hub/src/app.ts";
import { connect } from "../../packages/core/src/db/client.ts";
import { loadConfig } from "../../apps/hub/src/config.ts";
import { loadMcpSkills } from "../../apps/hub/src/mcp-skills.ts";
import { VercelBlobStore } from "./blob.mjs";

const bytes = 4194304;
const closed = (status) => new Response(null, { status, headers: { "cache-control": "private, no-store" } });
async function initialize() {
  const e = process.env;
  // A project can contain other integrations. Never make those implicit Hub configuration.
  const config = loadConfig(
    {
      NODE_ENV: "production",
      APP_ORIGIN: e.APP_ORIGIN,
      APP_VERSION: __NHUB_BUILD_VERSION__,
      GIT_SHA: __NHUB_BUILD_SHA__,
      CONTENT_ORIGIN_TEMPLATE: "https://{label}.avelyn.app",
      MANAGED_VERCEL_RENDERER: "1",
      BLOB_DRIVER: "vercel",
      DATABASE_URL: e.DATABASE_URL,
      OIDC_PROVIDER: "github",
      AUTH_MODE: "oidc",
      OIDC_CLIENT_ID: e.OIDC_CLIENT_ID,
      OIDC_CLIENT_SECRET: e.OIDC_CLIENT_SECRET,
      SESSION_SECRET: e.SESSION_SECRET,
      ADMIN_EMAILS: e.ADMIN_EMAILS,
      ALLOWED_EMAIL_DOMAINS: e.ALLOWED_EMAIL_DOMAINS,
      GITHUB_ALLOWED_EMAILS: e.GITHUB_ALLOWED_EMAILS,
      ORG_NAME: "NuDocs Hub",
      WEB_DIST: fileURLToPath(new URL("./web/", import.meta.url)),
      FEATURE_GUEST_LINKS: "0",
      FEATURE_CONNECTORS: "0",
      FEATURE_AI_BRIDGE: "0",
      TRUSTED_PROXY_HEADER: "none",
      DWS_RENDITIONS: "0",
      MAX_UPLOAD_BYTES: String(bytes),
      MAX_HTML_BYTES: String(bytes),
    },
    { vercelRuntime: true },
  );
  if (!config.managedFly || !e.SESSION_SECRET?.trim() || !e.OIDC_CLIENT_SECRET?.trim())
    throw new Error("Missing owner configuration");
  const blobs = new VercelBlobStore(e.BLOB_READ_WRITE_TOKEN);
  const mcpSkills = await loadMcpSkills(fileURLToPath(new URL("./skills/", import.meta.url)));
  const { db } = connect(config.databaseUrl, { max: 3 });
  const app = createApp({
    config,
    db,
    blobs,
    mcpSkills,
    oidcSecrets: { sessionSecret: e.SESSION_SECRET, clientSecret: e.OIDC_CLIENT_SECRET },
    // Error details in the server framework or storage provider can include request data.
    log: {
      warn: () => console.warn("Hub request refused"),
      error: () => console.error("Hub request failed"),
    },
  });
  return { app, config };
}

let service;
export default {
  async fetch(request) {
    try {
      const url = new URL(request.url);
      if (
        (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production") ||
        url.origin !== process.env.APP_ORIGIN ||
        (request.headers.has("host") && request.headers.get("host") !== url.host)
      )
        return closed(421);
      const { app, config } = await (service ??= initialize().catch((error) => {
        service = undefined;
        throw error;
      }));
      if (url.pathname === "/.well-known/nhub-renderer") {
        if (request.method !== "GET" || url.search) return closed(404);
        return Response.json(
          { origin: config.appOrigin, renderer: config.managedFly.labelPrefix, protocol: 1 },
          { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
        );
      }
      if (Number(request.headers.get("content-length")) > bytes + 8192) return closed(413);
      return await app.fetch(request);
    } catch {
      console.error("Hub function initialization or dispatch failed");
      return closed(503);
    }
  },
};
