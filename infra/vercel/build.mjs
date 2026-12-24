import { createRequire } from "node:module";
import { dirname, resolve, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdir, copyFile, cp, lstat } from "node:fs/promises";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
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
const source = join(root, "infra/vercel");
const hub = join(root, "apps/hub/src");
const db = join(root, "packages/core");
const sandbox = join(root, "packages/sandbox");
const { build } = createRequire(join(sandbox, "package.json"))("esbuild");
const project = process.argv[2];
if (!project || !isAbsolute(project)) throw new Error("Specify an absolute, fresh output directory");
const output = join(project, ".vercel/output");
const fn = join(output, "functions/hub.func");
const file = (path, obj) => writeFile(path, JSON.stringify(obj, null, 2) + "\n", { flag: "wx" });
const common = {
  platform: "node",
  bundle: true,
  target: "node22",
  format: "esm",
  nodePaths: [join(root, "apps/hub/node_modules"), join(sandbox, "node_modules")],
  banner: {
    js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);",
  },
};
for (const path of [output, join(project, "helper.cjs")]) {
  if (
    await lstat(path).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    })
  )
    throw new Error("Refusing to overwrite a prior build");
}
await mkdir(fn, { recursive: true });
await build({ ...common, define, entryPoints: [join(source, "entry.mjs")], outfile: join(fn, "index.mjs") });
await build({
  ...common,
  entryPoints: [join(source, "helper.mjs")],
  outfile: join(project, "helper.cjs"),
  format: "cjs",
  banner: {},
  loader: { ".sql": "text" },
});
const worker = (await readFile(join(hub, "render-html-worker.mjs"), "utf8"))
  .replace('import { tsImport } from "tsx/esm/api";', "")
  .replace(
    'const { prepareArtifactHtml, StaticSanitiseError } = await tsImport("@artifact-hub/sandbox", import.meta.url);',
    'import { prepareArtifactHtml, StaticSanitiseError } from "@artifact-hub/sandbox";',
  );
if (worker.includes("tsImport")) throw new Error("Adapt the bundled sandbox worker for this runtime");
await build({
  ...common,
  stdin: { contents: worker, resolveDir: hub, loader: "js" },
  outfile: join(fn, "render-html-worker.mjs"),
});
await build({
  ...common,
  entryPoints: [join(db, "src/renditions/html-markdown-worker.mjs")],
  outfile: join(fn, "html-markdown-worker.mjs"),
});
await copyFile(join(hub, "install-hub.sh"), join(fn, "install-hub.sh"));
await cp(join(root, "apps/web/dist"), join(fn, "web"), { recursive: true });
await cp(join(root, "skills/artifact-hub"), join(fn, "skills/artifact-hub"), { recursive: true });
await file(join(fn, ".vc-config.json"), {
  runtime: "nodejs22.x",
  handler: "index.mjs",
  launcherType: "Nodejs",
  supportsResponseStreaming: true,
  maxDuration: 60,
  shouldAddHelpers: false,
});
await file(join(output, "config.json"), { version: 3, routes: [{ src: "/(.*)", dest: "/hub" }] });
console.log("Built .vercel/output and helper.cjs");
