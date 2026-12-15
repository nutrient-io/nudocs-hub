import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The hub serves dist/index.html under a strict page CSP (apps/hub/src/web.ts): script-src
// 'self' (no inline script, no eval), style-src 'self' 'unsafe-inline', img-src and font-src
// 'self' data:, connect-src 'self'. The build therefore emits only external, hashed files
// under dist/assets/, linked from index.html.
// The modulepreload polyfill is off: every supported browser has modulepreload, and it is one
// less thing in the entry. The e2e suite checks the built index.html has no inline script or
// inline event handler.

const here = dirname(fileURLToPath(import.meta.url));

function verifyWebBundle(): Plugin {
  const forbidden = ["@nutrient-sdk/", "@baseline-ui/"];
  return {
    name: "artifact-hub:verify-web-bundle",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const modId of Object.keys(chunk.modules)) {
          if (forbidden.some((pkg) => modId.includes(pkg))) {
            this.error(
              `OSS web build resolved forbidden proprietary module into ${chunk.fileName}: ${modId}`,
            );
          }
        }
      }
    },
    writeBundle(options) {
      const outDir = options.dir ?? resolve(here, "dist");
      mkdirSync(outDir, { recursive: true });
      writeFileSync(
        resolve(outDir, "viewer-edition.json"),
        `${JSON.stringify({ nutrientViewers: false }, null, 2)}\n`,
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), verifyWebBundle()],
  base: "/",
  build: {
    license: { fileName: "THIRD-PARTY-NOTICES.md" },
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "assets",
    sourcemap: false,
    modulePreload: { polyfill: false },
    cssCodeSplit: true,
    target: "es2022",
    rollupOptions: {
      input: {
        index: resolve(here, "index.html"),
      },
    },
    chunkSizeWarningLimit: 6000,
  },
});
