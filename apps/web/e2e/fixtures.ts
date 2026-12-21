// Test fixtures. Every browser context a test opens (the default `page` and every extra person)
// is watched for the whole test, and the test fails at teardown if:
//  - any request went to a host other than hub.localhost:<port> or *.hubcontent.localhost:<port>
//    (flow 9, with the port from e2e/env.ts: nothing leaves the hub's two sites; a summary is also kept for the whole run);
//  - any console error, CSP violation report or uncaught page error happened (flow 9), except
//    the browser's own "Failed to load resource" line for a 4xx API answer the app handles;
//  - any response was a 5xx.
// Agent HTTP calls go through Playwright's `request` (APIRequestContext) to `/api/cli/*` with dev agent headers.

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import {
  type APIRequestContext,
  type BrowserContext,
  test as base,
  expect,
  type Frame,
  type Page,
} from "@playwright/test";
import { APP_ORIGIN, allowedHost } from "./env";

const here = dirname(fileURLToPath(import.meta.url));
export const REQUEST_LOG = join(here, "..", "test-results", "requests.log");

export const uniqueEmail = (name: string) => `${name}.${randomBytes(3).toString("hex")}@nutrient.io`;
export const localPart = (email: string) => email.slice(0, email.indexOf("@"));

export { allowedHost };

/** The origin of an http(s) URL, or just the scheme of anything else (data:, about:, blob). */
const logOrigin = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : u.protocol;
  } catch {
    return "unparseable";
  }
};

const BENIGN_CONSOLE = /^Failed to load resource: the server responded with a status of 4\d\d/;

/**
 * The sandbox's interactive artifact policy carries `webrtc 'block'` (packages/sandbox csp.ts),
 * which no engine implements; Chromium logs it as an unrecognised directive. That is a parser
 * notice about the artifact's own policy, not a violation, and it is accepted only when it comes
 * from a content-origin frame or the artifact's srcdoc document, never from the app page.
 */
const fromArtifactFrame = (url: string) =>
  url === "about:srcdoc" || (url.startsWith("http://") && allowedHost(url) && !url.startsWith(APP_ORIGIN));
/** Chromium: the text, with the frame in the message location. Firefox: the frame inside the text. */
function isSandboxWebrtcNotice(text: string, locationUrl: string): boolean {
  if (text === "Unrecognized Content-Security-Policy directive 'webrtc'.")
    return fromArtifactFrame(locationUrl);
  const ff =
    /^\[JavaScript Warning: "Content-Security-Policy: Couldn’t process unknown directive ‘webrtc’" \{file: "([^"]*)" line: \d+\}\]$/.exec(
      text,
    );
  return ff !== null && fromArtifactFrame(ff[1] ?? "");
}

interface Watch {
  requests: string[];
  problems: string[];
}

/**
 * Reports every CSP violation on the app's own pages as a console error. Chromium does not log
 * a violation the page caught (e.g. a feature probe calling `Function("")` in try/catch), so the
 * console alone is not enough. Installed only on the app origin: the artifact frames are left
 * exactly as the sandbox makes them.
 */
const REPORT_CSP_VIOLATIONS = `
  if (location.origin === ${JSON.stringify(APP_ORIGIN)}) {
    document.addEventListener("securitypolicyviolation", (e) => {
      console.error("CSP violation on the app page: " + e.violatedDirective + " blocked " + (e.blockedURI || "inline") + " at " + e.sourceFile + ":" + e.lineNumber);
    });
  }
`;

async function watchContext(context: BrowserContext, w: Watch) {
  await context.addInitScript(REPORT_CSP_VIOLATIONS);
  const webkit = context.browser()?.browserType().name() === "webkit";
  let shimRequested = false;
  let shimPolicy = false;
  let webkitNotice = false;
  context.on("request", (r) => {
    if (webkit && fromArtifactFrame(r.url()) && new URL(r.url()).pathname === "/__shim/interactive")
      shimRequested = true;
    w.requests.push(r.url());
  });
  context.on("response", (r) => {
    if (
      webkit &&
      fromArtifactFrame(r.url()) &&
      r.headers()["content-security-policy"]?.includes("webrtc 'block'")
    )
      shimPolicy = true;
    if (r.status() >= 500)
      w.problems.push(`HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  context.on("console", (m) => {
    const text = m.text();
    // WebKit omits the source for this specific parser notice, which can arrive
    // before the response. Check the actual policy before accepting the notice.
    if (
      shimRequested &&
      !m.location().url &&
      text === "Unrecognized Content-Security-Policy directive 'webrtc'.\n"
    ) {
      webkitNotice = true;
      return;
    }
    if (isSandboxWebrtcNotice(text, m.location().url)) return;
    if (
      m.type() === "warning" &&
      /Content-Security-Policy: Ignoring [‘']x-frame-options[’'] because of [‘']frame-ancestors[’'] directive/i.test(
        text,
      )
    ) {
      return;
    }
    if (m.type() === "error" && !BENIGN_CONSOLE.test(text)) w.problems.push(`console error: ${text}`);
    else if (/Content[- ]Security[- ]Policy|Refused to/i.test(text))
      w.problems.push(`CSP (${m.type()}): ${text}`);
  });
  context.on("weberror", (e) => {
    w.problems.push(`page error: ${e.error().message}`);
  });
  return () => {
    if (webkitNotice && !shimPolicy) w.problems.push("Unexpected WebKit notice without a sandbox policy");
  };
}

export interface Person {
  email: string;
  page: Page;
  context: BrowserContext;
}

interface Fixtures {
  watch: Watch;
  /**
   * A second (third, ...) person in their own browser context, signed in through the dev session
   * route: as `email` when given, else as a unique address at nutrient.io.
   */
  person: (name: string, email?: string) => Promise<Person>;
}

export const test = base.extend<Fixtures>({
  watch: [
    async ({ context }, use, testInfo) => {
      const w: Watch = { requests: [], problems: [] };
      const verify = await watchContext(context, w);
      await use(w);
      verify();
      mkdirSync(dirname(REQUEST_LOG), { recursive: true });
      appendFileSync(
        REQUEST_LOG,
        w.requests.map((u) => `${testInfo.project.name}\t${testInfo.title}\t${logOrigin(u)}\n`).join(""),
      );
      const outside = [...new Set(w.requests.filter((u) => !allowedHost(u)).map(logOrigin))];
      expect(outside, "requests to hosts other than the hub's app and content origins").toEqual([]);
      expect(w.problems, "console errors, CSP violations, page errors or 5xx").toEqual([]);
      if (testInfo.expectedStatus !== "skipped") {
        expect(w.requests.length, "the watch saw this test's browser traffic").toBeGreaterThan(0);
      }
    },
    { auto: true },
  ],
  person: async ({ browser, watch }, use) => {
    const opened: { context: BrowserContext; verify: () => void }[] = [];
    await use(async (name, given) => {
      const context = await browser.newContext({
        baseURL: APP_ORIGIN,
        viewport: { width: 1280, height: 800 },
      });
      const verify = await watchContext(context, watch);
      opened.push({ context, verify });
      const page = await context.newPage();
      const email = given ?? uniqueEmail(name);
      await devSignIn(page, email);
      return { email, page, context };
    });
    for (const { context, verify } of opened) {
      await context.close();
      verify();
    }
  },
});

export { expect };

/** Signs in through the dev session route (the form itself is covered by flow 1). */
export async function devSignIn(page: Page, email: string) {
  const res = await page.request.post("/api/dev/session", {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { email },
  });
  expect(res.status()).toBe(200);
}

export type AgentHeaders = Record<string, string>;

export const CLI_AGENT_NAME = "CLI via Cloudflare Access";

/** Dev-mode agent headers for `/api/cli/*` calls acting for `email`. */
export function agentHeaders(email: string, scopes: readonly string[] = ["read", "publish"]): AgentHeaders {
  return {
    "X-Dev-Agent": email,
    "X-Dev-Agent-Scopes": scopes.join(","),
  };
}

/** Resolves dev-mode agent headers for the signed-in person on `page` (for `/api/cli/*` calls). */
export async function sessionToken(page: Page, scopes = ["read", "publish"]): Promise<AgentHeaders> {
  const res = await page.request.get("/api/me");
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { user?: { email: string } };
  const email = body.user?.email;
  if (!email) throw new Error("GET /api/me returned no user email");
  return agentHeaders(email, scopes);
}

export interface Published {
  item: { id: string; current_version_id: string; url: string };
  version: { id: string; number: number };
}

/** Publishes as an agent over HTTP via `/api/cli/*` (never through a session). */
export async function agentPublishHtml(
  request: APIRequestContext,
  headers: AgentHeaders,
  body: { title: string; html: string; data_class?: string; message?: string },
): Promise<Published> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers,
    data: { kind: "html", ...body },
  });
  expect(res.status(), "agent publish").toBe(201);
  return (await res.json()) as Published;
}

export async function agentPublishFile(
  request: APIRequestContext,
  headers: AgentHeaders,
  kind: "pdf" | "docx" | "xlsx",
  title: string,
  bytes: Buffer,
): Promise<Published> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers,
    multipart: {
      kind,
      title,
      file: { name: `${title}.${kind}`, mimeType: "application/octet-stream", buffer: bytes },
    },
  });
  expect(res.status(), "agent publish").toBe(201);
  return (await res.json()) as Published;
}

export async function agentAddVersion(
  request: APIRequestContext,
  headers: AgentHeaders,
  itemId: string,
  html: string,
  message: string,
) {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items/${itemId}/versions`, {
    headers,
    data: { kind: "html", html, message },
  });
  expect(res.status(), "agent update").toBe(201);
  return (await res.json()) as { version: { id: string; number: number } };
}

/** The owner shares an item through the session route (the dialog itself is covered by flow 5). */
export async function shareWith(page: Page, itemId: string, people: { email: string; role: string }[]) {
  const res = await page.request.post(`/api/items/${itemId}/share`, {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { people },
  });
  expect(res.status(), "share").toBe(200);
}

export interface ApiThread {
  id: string;
  version_number: number;
  resolved: unknown;
  quote: string | null;
  comments: { id: string; number: number; body: string | null }[];
}

/** An agent starts a thread over HTTP via `/api/cli/*`. */
export async function agentStartThread(
  request: APIRequestContext,
  headers: AgentHeaders,
  itemId: string,
  body: { body: string; quote?: string },
): Promise<ApiThread> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items/${itemId}/comments`, {
    headers,
    data: body,
  });
  expect(res.status(), "agent comment").toBe(201);
  return ((await res.json()) as { thread: ApiThread }).thread;
}

export async function agentReply(
  request: APIRequestContext,
  headers: AgentHeaders,
  itemId: string,
  threadId: string,
  body: string,
): Promise<ApiThread> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items/${itemId}/comments/${threadId}/replies`, {
    headers,
    data: { body },
  });
  expect(res.status(), "agent reply").toBe(201);
  return ((await res.json()) as { thread: ApiThread }).thread;
}

/**
 * A screenshot for the receipt, only when E2E_SCREENS_DIR is set (never in CI, and never of a
 * page that shows a token): the viewport, scrolled so the item's tabs are at the top.
 */
export async function receiptShot(page: Page, name: string) {
  const dir = process.env.E2E_SCREENS_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.getByRole("tablist", { name: "Item details" }).evaluate((el) => el.scrollIntoView());
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

// ---- The sandbox frames ----

/** The shim frame (on the item's content origin) mountArtifact created. */
export const shimFrame = (page: Page): Frame | undefined =>
  page.frames().find((f) => !f.isDetached() && f.url().includes("/__shim/"));

/** The artifact's own document: the shim's child frame. */
export function artifactFrame(page: Page): Frame | undefined {
  const shim = shimFrame(page);
  return shim ? page.frames().find((f) => !f.isDetached() && f.parentFrame() === shim) : undefined;
}

/** Opens the docked History sidebar on an item page if it is not already open. */
export async function openItemChrome(page: Page) {
  const drawer = page.getByTestId("chrome-drawer");
  const toggle = page.getByTestId("toggle-chrome");
  if ((await drawer.isVisible()) && (await toggle.getAttribute("aria-expanded")) === "true") return drawer;
  await toggle.click();
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  return drawer;
}

/** Closes the docked right sidebar on an item page if it is currently open. */
export async function closeItemChrome(page: Page) {
  const drawer = page.getByTestId("chrome-drawer");
  if (!(await drawer.isVisible())) return;
  await page.getByTestId("close-chrome").click();
  await expect(drawer).toHaveCount(0, { timeout: 10_000 });
}

/** Opens the dedicated Comments sidebar via the top-bar Comments button. */
export async function openCommentsPanel(page: Page) {
  const panel = page.getByTestId("comments-panel");
  if (await panel.isVisible()) return panel;
  await page.getByTestId("pill-comments").click();
  await expect(panel).toBeVisible({ timeout: 10_000 });
  return panel;
}

/** Opens the unified Page permissions dialog from the '···' menu (same entry point for all roles). */
export async function openPageAccessPanel(page: Page) {
  const panel = page.getByTestId("page-access");
  if (await panel.isVisible()) return panel;
  await page.getByTestId("title-menu-trigger").click();
  const menuItem = page.getByTestId("title-menu-page-access");
  await expect(menuItem, "Page permissions in More actions menu").toBeVisible();
  await menuItem.click();
  await expect(panel).toBeVisible({ timeout: 10_000 });
  return panel;
}

/** Closes the Page permissions or Share dialog if currently open. */
export async function closePageAccessPanel(page: Page) {
  const pageAccessDialog = page.getByTestId("page-access-dialog");
  if (await pageAccessDialog.isVisible()) {
    await pageAccessDialog.getByRole("button", { name: "Done" }).click();
    await expect(pageAccessDialog).toHaveCount(0, { timeout: 10_000 });
    return;
  }
  const shareDialog = page.getByTestId("share-dialog");
  if (await shareDialog.isVisible()) {
    await shareDialog.getByRole("button", { name: "Done" }).click();
    await expect(shareDialog).toHaveCount(0, { timeout: 10_000 });
  }
}

/** Waits until the app says the page rendered and the srcdoc document has finished loading. */
export async function waitForArtifact(page: Page): Promise<Frame> {
  await expect(page.getByTestId("artifact-frame")).toHaveAttribute("data-render-status", "rendered", {
    timeout: 15_000,
  });
  await expect.poll(() => !!artifactFrame(page), { timeout: 10_000 }).toBeTruthy();
  const inner = page.frameLocator("#shim-frame").frameLocator("#artifact-frame");
  await expect
    .poll(
      () =>
        inner
          .locator("html")
          .evaluate(() => (location.href === "about:srcdoc" ? document.readyState : "pending"))
          .catch(() => "pending"),
      { timeout: 10_000 },
    )
    .toBe("complete");
  let art: Frame | undefined;
  await expect
    .poll(
      () => {
        art = artifactFrame(page);
        return Boolean(art);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  if (!art) throw new Error("artifact frame missing after ready");
  return art;
}

export const innerLocator = (page: Page) => page.frameLocator("#shim-frame").frameLocator("#artifact-frame");

// ---- Fixtures: bytes ----

export const PDF_BYTES = Buffer.concat([
  Buffer.from("%PDF-1.7\n%"),
  Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]),
  Buffer.from("\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"),
  Buffer.from([0x00, 0xff]),
]);

/** A minimal stored-entry ZIP, enough for an OOXML-shaped fixture (names only are checked). */
export function makeZip(entries: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = Buffer.from(e.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const xml = (s: string) => `<?xml version="1.0" encoding="UTF-8"?>${s}`;
export const DOCX_BYTES = makeZip([
  { name: "[Content_Types].xml", data: xml("<Types/>") },
  { name: "_rels/.rels", data: xml("<Relationships/>") },
  { name: "word/document.xml", data: xml("<w:document/>") },
]);

export const XLSX_BYTES = makeZip([
  { name: "[Content_Types].xml", data: xml("<Types/>") },
  { name: "_rels/.rels", data: xml("<Relationships/>") },
  { name: "xl/workbook.xml", data: xml("<workbook/>") },
]);
