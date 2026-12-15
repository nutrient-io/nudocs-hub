// The rendition routes reach `get` in a running hub: src/server.ts, started as `pnpm start` runs
// it, builds the routes (src/renditions.ts) and passes them to createApp. Through an agent token:
// - an HTML version comes back as Markdown, made in the hub, on MCP `get` and the HTTP route;
// - with DWS_RENDITIONS=0 a PDF version answers `unsupported` (no producer for its kind),
//   and the fake DWS, whose key the hub has, is never called;
// - with DWS_RENDITIONS=1 the same PDF's Markdown is built lazily through the fake DWS's
//   `/viewer/build` on the first `get` (while `/cover` pre-warming runs asynchronously after
//   publish for allowed data classes only, never for disallowed confidential or customer items);
// - the DWS route has its own data classes (DWS_RENDITIONS_DATA_CLASSES, never the viewer's):
//   by default a confidential PDF is `refused` with nothing sent, it is built when the setting
//   names confidential, and a setting that names customer stops the start.
// The fake DWS's request log is emptied before each hub starts, so a call made while the hub
// starts, or by publish, is counted too.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FakeDws, startFakeDws } from "@artifact-hub/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP_ORIGIN,
  CONTENT_ORIGIN_TEMPLATE,
  devAgent,
  FAKE_ENGINE_ORIGIN,
  PDF_BYTES,
  useTestDatabase,
  WEB_FIXTURE,
} from "./helpers.js";

import { nativeMcpHeaders, nativeMcpRequest } from "./mcp-client.js";

const t = useTestDatabase();
const hubDir = fileURLToPath(new URL("..", import.meta.url));

// biome-ignore lint/suspicious/noExplicitAny: tool results are JSON read back from the wire
type Json = any;

let dws: FakeDws;
beforeAll(async () => {
  dws = await startFakeDws();
});
afterAll(async () => {
  await dws.stop();
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Starts src/server.ts with node directly, with the fake DWS's key, and waits for /healthz. */
async function startHub(blobRoot: string, extra: Record<string, string>) {
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "test",
    DATABASE_URL: t.handle.url,
    BLOB_DRIVER: "fs",
    BLOB_ROOT: blobRoot,
    APP_ORIGIN,
    CONTENT_ORIGIN_TEMPLATE,
    WEB_DIST: WEB_FIXTURE,
    AUTH_MODE: "dev",
    ALLOWED_EMAIL_DOMAINS: "nutrient.io",
    ORG_NAME: `org-${randomBytes(4).toString("hex")}`,
    PORT: String(port),
    HOST: "127.0.0.1",
    PURGE_INTERVAL_SECONDS: "0",
    DWS_API_KEY: dws.apiKey,
    DWS_API_URL: dws.url,
    DWS_DOCUMENT_ENGINE_ORIGINS: FAKE_ENGINE_ORIGIN,
    ...extra,
  };
  let out = "";
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: hubDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  if (!pid) throw new Error("the hub did not start");
  child.stdout?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  // After "close" the output is complete (stdout and stderr may still flush after "exit").
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const running = () => child.exitCode === null && child.signalCode === null;
  const base = `http://127.0.0.1:${port}`;
  const hub = {
    base,
    out: () => out,
    async cleanup() {
      // Only the PID this test started; never by name.
      if (running()) {
        process.kill(pid, "SIGKILL");
        await exited;
      }
    },
  };
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return hub;
    } catch {}
    if (!running() || Date.now() >= deadline) {
      if (!running()) await closed;
      await hub.cleanup();
      throw new Error(`the hub did not answer /healthz; output:\n${out}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

type Hub = Awaited<ReturnType<typeof startHub>>;

/** Dev-mode delegated agent headers with read and publish scopes. */
function agentHeaders(): Record<string, string> {
  const who = `renditions.${randomBytes(3).toString("hex")}@nutrient.io`;
  return devAgent(who, ["read", "publish"]);
}

/** One MCP tool call, stateless JSON-RPC over HTTP. */
async function tool(
  hub: Hub,
  agent: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
): Promise<Json> {
  const res = await fetch(`${hub.base}/mcp`, {
    method: "POST",
    headers: {
      ...agent,
      ...nativeMcpHeaders("tools/call", name),
    },
    body: JSON.stringify(nativeMcpRequest("tools/call", { name, arguments: args })),
  });
  const text = await res.text();
  const result = (
    JSON.parse(text) as { result?: { resultType?: string; isError?: boolean; content?: { text: string }[] } }
  ).result;
  if (res.status !== 200 || result?.resultType !== "complete" || result.isError)
    throw new Error(`${name} failed: ${text}`);
  return JSON.parse(result.content?.[0]?.text ?? "null");
}

const HTML = "<h1>Grüße</h1><p>Hello <em>there</em>.</p><script>document.write('SCRIPT-TEXT')</script>";

describe("rendition routes in the running hub (real server)", () => {
  it("serves HTML as Markdown made in the hub, and with DWS_RENDITIONS=0 answers unsupported for a PDF without calling DWS", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-renditions-"));
    dws.requests.length = 0;
    const hub = await startHub(blobRoot, { DWS_RENDITIONS: "0" });
    try {
      expect(hub.out()).toContain(
        "hub: markdown renditions: html hub_html_markdown, pdf none, docx none, xlsx none",
      );
      const agent = agentHeaders();

      const html = await tool(hub, agent, "publish_inline", { kind: "html", title: "Readable", html: HTML });
      const got = await tool(hub, agent, "get", { item_id: html.item.id });
      expect(got.rendition, `output:\n${hub.out()}`).toMatchObject({
        version_id: html.version.id,
        status: "ready",
        truncated: false,
      });
      expect(got.rendition.markdown).toContain("# Grüße");
      expect(got.rendition.markdown).toContain("Hello *there*.");
      expect(got.rendition.markdown).not.toContain("SCRIPT-TEXT");

      const http = await fetch(`${hub.base}/api/cli/items/${html.item.id}/versions/current/markdown`, {
        headers: agent,
      });
      expect(http.status).toBe(200);
      expect(((await http.json()) as Json).rendition.markdown).toBe(got.rendition.markdown);

      const pdf = await tool(hub, agent, "publish_inline", {
        kind: "pdf",
        title: "Not converted",
        content_base64: Buffer.from(PDF_BYTES).toString("base64"),
      });
      const pdfGot = await tool(hub, agent, "get", { item_id: pdf.item.id });
      expect(pdfGot.rendition).toMatchObject({
        version_id: pdf.version.id,
        markdown: null,
        status: "unsupported",
      });
      // Nothing went to DWS from the hub's start on: no build, and the PDF was not uploaded
      // either. (The re-key sweep, which may run meanwhile, does not send document bytes.)
      expect(dws.count("build")).toBe(0);
      expect(dws.count("upload")).toBe(0);
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it("in OSS, converts a PDF through DWS without starting the Viewer and keeps HTML Markdown local", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-renditions-dws-"));
    dws.requests.length = 0;
    const hub = await startHub(blobRoot, {
      DWS_RENDITIONS: "1",
      WEB_DIST: fileURLToPath(new URL("./fixtures/oss-web", import.meta.url)),
    });
    try {
      expect(hub.out()).not.toContain("hub: pdf viewer:");
      expect(hub.out()).toContain(
        "hub: markdown renditions: html hub_html_markdown, pdf dws_viewer_build, docx dws_viewer_build, xlsx dws_viewer_build",
      );
      expect(hub.out()).toContain("hub: dws renditions for data classes: working\n");
      const agent = agentHeaders();

      const markdownBuilds = () =>
        dws.requests.filter(
          (r) =>
            r.operation === "build" &&
            (r.build?.instructions as { output?: { type?: string } } | null)?.output?.type === "markdown",
        ).length;
      const coverBuilds = () =>
        dws.requests.filter(
          (r) =>
            r.operation === "build" &&
            (r.build?.instructions as { output?: { type?: string } } | null)?.output?.type === "image",
        ).length;

      // The default list is working only: a confidential PDF is refused and nothing is sent
      // (neither Markdown nor async cover pre-warm).
      const secret = await tool(hub, agent, "publish_inline", {
        kind: "pdf",
        title: "Confidential, not converted",
        data_class: "confidential",
        content_base64: Buffer.from(PDF_BYTES).toString("base64"),
      });
      expect((await tool(hub, agent, "get", { item_id: secret.item.id })).rendition).toMatchObject({
        version_id: secret.version.id,
        markdown: null,
        status: "refused",
        reason: expect.stringContaining("items of data class confidential are not sent"),
      });
      expect(dws.count("build")).toBe(0);
      expect(dws.count("upload")).toBe(0);

      const pdf = await tool(hub, agent, "publish_inline", {
        kind: "pdf",
        title: "Converted by DWS",
        content_base64: Buffer.from(PDF_BYTES).toString("base64"),
      });
      // Markdown stays lazy (never built on publish); only the first `get` builds Markdown.
      expect(markdownBuilds()).toBe(0);
      expect(dws.count("upload")).toBe(0);
      const got = await tool(hub, agent, "get", { item_id: pdf.item.id });
      expect(got.rendition, `output:\n${hub.out()}`).toMatchObject({
        version_id: pdf.version.id,
        status: "ready",
        markdown: `# Fake DWS build\n\n${PDF_BYTES.byteLength} bytes of application/pdf\n`,
      });
      expect(markdownBuilds()).toBe(1);
      expect(dws.count("upload")).toBe(0);

      const html = await tool(hub, agent, "publish_inline", { kind: "html", title: "Local", html: HTML });
      expect((await tool(hub, agent, "get", { item_id: html.item.id })).rendition.status).toBe("ready");
      // HTML Markdown is built locally in the hub (never sent to DWS for markdown).
      expect(markdownBuilds()).toBe(1);

      // Async /cover pre-warming builds covers for eligible working items in the background.
      const deadline = Date.now() + 5_000;
      while (coverBuilds() < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(coverBuilds()).toBe(2);
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  }, 90_000);
  it("builds a confidential PDF through DWS when DWS_RENDITIONS_DATA_CLASSES names confidential", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-renditions-conf-"));
    dws.requests.length = 0;
    const hub = await startHub(blobRoot, {
      DWS_RENDITIONS: "1",
      DWS_RENDITIONS_DATA_CLASSES: "working,confidential",
    });
    try {
      expect(hub.out()).toContain("hub: dws renditions for data classes: working, confidential\n");
      const agent = agentHeaders();
      const markdownBuilds = () =>
        dws.requests.filter(
          (r) =>
            r.operation === "build" &&
            (r.build?.instructions as { output?: { type?: string } } | null)?.output?.type === "markdown",
        ).length;
      const pdf = await tool(hub, agent, "publish_inline", {
        kind: "pdf",
        title: "Confidential, converted",
        data_class: "confidential",
        content_base64: Buffer.from(PDF_BYTES).toString("base64"),
      });
      expect(markdownBuilds()).toBe(0);
      const got = await tool(hub, agent, "get", { item_id: pdf.item.id });
      expect(got.rendition, `output:\n${hub.out()}`).toMatchObject({
        version_id: pdf.version.id,
        status: "ready",
      });
      expect(markdownBuilds()).toBe(1);
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it("refuses to start when DWS_RENDITIONS_DATA_CLASSES names customer, with nothing sent to DWS", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-renditions-cust-"));
    dws.requests.length = 0;
    try {
      const started = await startHub(blobRoot, {
        DWS_RENDITIONS: "1",
        DWS_RENDITIONS_DATA_CLASSES: "working,customer",
      }).then(
        (hub) => hub,
        (err: Error) => err,
      );
      // A hub that did start is stopped here, so a failing run leaves no process behind.
      if (!(started instanceof Error)) await started.cleanup();
      expect(started).toBeInstanceOf(Error);
      expect((started as Error).message).toMatch(
        /refusing to start[\s\S]*DWS_RENDITIONS_DATA_CLASSES may not name customer: customer items are never sent to DWS \(C2\)/,
      );
      expect(dws.requests).toEqual([]);
    } finally {
      await rm(blobRoot, { recursive: true, force: true });
    }
  }, 90_000);
});
