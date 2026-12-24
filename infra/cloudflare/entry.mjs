import { createApp } from "../../apps/hub/src/app.ts";
import { loadConfig } from "../../apps/hub/src/config.ts";
import { loadMcpSkills } from "../../apps/hub/src/mcp-skills.ts";
import { RenditionBuilds } from "../../apps/hub/src/rendition-builds.ts";
import { connect } from "../../packages/core/src/db/client.ts";
import { MAX_BYTES, R2BlobStore } from "./blob.mjs";
import { MAX_HTML_BYTES, routes } from "./render.mjs";

const closed = (status) => new Response(null, { status, headers: { "cache-control": "private, no-store" } });

function configuration(e) {
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: e.APP_ORIGIN,
    APP_VERSION: __NHUB_BUILD_VERSION__,
    GIT_SHA: __NHUB_BUILD_SHA__,
    CONTENT_ORIGIN_TEMPLATE: "https://{label}.avelyn.app",
    MANAGED_CLOUDFLARE_RENDERER: "1",
    BLOB_DRIVER: "r2",
    DATABASE_URL: e.DB.connectionString,
    OIDC_PROVIDER: "github",
    AUTH_MODE: "oidc",
    OIDC_CLIENT_ID: e.OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET: e.OIDC_CLIENT_SECRET,
    SESSION_SECRET: e.SESSION_SECRET,
    ADMIN_EMAILS: e.ADMIN_EMAILS,
    ALLOWED_EMAIL_DOMAINS: e.ALLOWED_EMAIL_DOMAINS,
    GITHUB_ALLOWED_EMAILS: e.GITHUB_ALLOWED_EMAILS,
    ORG_NAME: "NuDocs Hub",
    WEB_DIST: "/bundle/web",
    FEATURE_GUEST_LINKS: "0",
    FEATURE_CONNECTORS: "0",
    FEATURE_AI_BRIDGE: "0",
    TRUSTED_PROXY_HEADER: "none",
    DWS_RENDITIONS: "0",
    MAX_UPLOAD_BYTES: String(MAX_BYTES),
    MAX_HTML_BYTES: String(MAX_HTML_BYTES),
  }, { cloudflareRuntime: true });
  if (!config.managedFly || !e.SESSION_SECRET?.trim() || !e.OIDC_CLIENT_SECRET?.trim() || !e.FILES)
    throw new Error("Missing private Worker configuration");
  return config;
}

let skills;
export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (url.origin !== env.APP_ORIGIN || (request.headers.has("host") && request.headers.get("host") !== url.host))
        return closed(421);
      const config = configuration(env);
      if (url.pathname === "/.well-known/nhub-renderer") {
        if (request.method !== "GET" || url.search) return closed(404);
        return Response.json(
          { origin: config.appOrigin, renderer: config.managedFly.labelPrefix, protocol: 1 },
          { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
        );
      }
      if (Number(request.headers.get("content-length")) > MAX_BYTES + 8192) return closed(413);
      // Cache only an immutable catalog, never an in-flight promise or a request's bindings.
      skills ??= await loadMcpSkills("/bundle/skills");
      const handle = connect(config.databaseUrl, { max: 2 });
      const builds = new RenditionBuilds();
      const finish = async () => {
        try {
          if (builds.inFlight) await builds.drain(2500);
        } finally {
          await handle.close();
        }
      };
      let streaming = false;
      try {
        const app = createApp({
          config,
          db: handle.db,
          blobs: new R2BlobStore(env.FILES),
          mcpSkills: skills,
          renditions: { routes, builds },
          oidcSecrets: { sessionSecret: env.SESSION_SECRET, clientSecret: env.OIDC_CLIENT_SECRET },
          // workerd has no redirect:"error". Never follow identity-provider redirects,
          // especially with an OAuth secret, code or bearer credential in the request.
          oidcFetch: async (input, init) => {
            const response = await fetch(input, { ...init, redirect: "manual" });
            if (response.status >= 300 && response.status < 400) {
              await response.body?.cancel();
              throw new Error("Unexpected identity-provider redirect");
            }
            return response;
          },
          log: {
            warn: () => console.warn("Hub request refused"),
            error: () => console.error("Hub request failed"),
          },
        });
        const response = await app.fetch(request);
        // Legacy MCP transports finish their work while streaming the response.
        if (response.body && response.headers.get("content-type")?.startsWith("text/event-stream")) {
          const { readable, writable } = new TransformStream();
          ctx.waitUntil(response.body.pipeTo(writable).catch(() => {}).finally(finish));
          streaming = true;
          return new Response(readable, response);
        }
        return response;
      } finally {
        if (!streaming) ctx.waitUntil(finish());
      }
    } catch {
      console.error("Hub Worker initialization or dispatch failed");
      return closed(503);
    }
  },
};
