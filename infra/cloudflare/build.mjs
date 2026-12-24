import { createRequire } from "node:module";
import { dirname, resolve, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { readdir, readFile, writeFile, mkdir, copyFile, cp } from "node:fs/promises";
import { gzipSync } from "node:zlib";

const source = dirname(fileURLToPath(import.meta.url));
const root = resolve(source, "../..");
// The release builder passes the verified CLI tag and, when available,
// the source revision. Never read a project integration's runtime metadata.
const version = process.env.NHUB_BUILD_VERSION ?? "0.0.0-dev";
const revision = process.env.NHUB_BUILD_SHA;
if (version.length > 64 || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error("Invalid NHUB_BUILD_VERSION");
}
if (revision !== undefined && !/^[0-9a-f]{40}$/i.test(revision)) throw new Error("Invalid NHUB_BUILD_SHA");
const define = {
  __NHUB_BUILD_VERSION__: JSON.stringify(version),
  __NHUB_BUILD_SHA__: JSON.stringify(revision ?? "dev"),
};
const hub = join(root, "apps/hub/src");
const web = join(root, "apps/web");
const { build } = createRequire(join(root, "packages/sandbox/package.json"))("esbuild");
const vite = await import(createRequire(join(web, "package.json")).resolve("vite"));
const out = process.argv[2];
if (!out || !isAbsolute(out)) throw new Error("Specify an absolute fresh output directory");
await mkdir(out, { recursive: true });
if ((await readdir(out)).length) throw new Error("Refusing to overwrite existing files");

await build({
  define,
  entryPoints: [join(source, "entry.mjs")],
  outfile: join(out, "index.mjs"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  target: "es2022",
  external: ["node:*", "cloudflare:*"],
  minify: true,
  plugins: [{
    name: "hub-worker-platform",
    setup(build) {
      build.onResolve({ filter: /^\.\/render-html\.js$/ }, ({ resolveDir }) =>
        resolveDir === hub ? { path: join(source, "render.mjs") } : undefined);
      build.onResolve({ filter: /^(crypto|diagnostics_channel|fs|net|os|stream|tls|util)$/ },
        ({ path }) => ({ path: "node:" + path, external: true }));
    },
  }],
});
await vite.build({ root: web, build: { outDir: join(out, "web") }, logLevel: "error" });
await copyFile(join(hub, "install-hub.sh"), join(out, "install-hub.sh"));
await cp(join(root, "skills/artifact-hub"), join(out, "skills/artifact-hub"), { recursive: true });

const modules = [];
// https://developers.cloudflare.com/workers/platform/limits/#worker-size
// Match cfModules in the CLI. gzip is an informational build metric only.
const maxUncompressed = 64 * 1024 * 1024;
let uncompressed = 0;
let compressed = 0;
async function collect(dir) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collect(file);
      continue;
    }
    if (!entry.isFile()) throw new Error("Expected regular files only");
    const name = relative(out, file);
    const mime = name === "index.mjs" ? "application/javascript+module"
      : name.startsWith("web/") ? "application/octet-stream" : "text/plain";
    modules.push({ name, mime, path: name });
    const data = await readFile(file);
    uncompressed += data.byteLength;
    if (uncompressed > maxUncompressed) {
      throw new Error("Worker modules exceed 64 MiB uncompressed. Reduce the bundled runtime before deployment.");
    }
    compressed += gzipSync(data).length;
  }
}
await collect(out);
const inventory = {
  main_module: "index.mjs",
  compatibility_date: "2026-12-01",
  compatibility_flags: ["nodejs_compat"],
  modules,
};
await writeFile(join(out, "inventory.json"), JSON.stringify(inventory, null, 2) + "\n", { flag: "wx" });
console.log("Built", modules.length, "Worker modules,", uncompressed, "uncompressed bytes,", compressed, "gzip bytes");
