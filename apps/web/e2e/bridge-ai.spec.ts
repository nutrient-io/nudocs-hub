// Milestone 7 (Ask a Model, `ai` bridge capability), end to end in Chromium:
// starts a local FakeAiGateway and spawns a real hub on AI_HUB_PORT wired to it, while leaving
// the global suite hub unconfigured so unconfigured behavior stays verified too.
//
// Verifies:
// - /api/config reports `ai: { status: "ready", models: [...] }` with zero secret leakage, while
//   the global suite hub reports `ai: { status: "not_configured", models: [] }`.
// - Publishing an HTML page declaring `ai`: unapproved -> `hub.capabilities` is `[]` and calling
//   `ai.ask` rejects with `not_approved` (zero upstream calls).
// - Owner approves `ai` in the Page access tab (confirming the risk dialog) -> page re-mounts with
//   `["ai"]` -> `hub.call("ai.ask", ...)` succeeds and renders the fake model's response.
// - A second viewer opens the shared item and invokes `ai.ask` successfully too; upstream receives
//   zero caller identity.
// - Activity tab renders `bridge.ai_call` with actor, model and token count only — never prompt,
//   completion text, or secret.
// - Owner revokes `ai` in Page access -> subsequent `ai.ask` calls from both the owner's re-mounted
//   page and the viewer's already-open page reject with `not_approved`.
// - Zero console/CSP/page/5xx errors, zero requests outside hub.localhost:<AI_HUB_PORT> and
//   *.hubcontent.localhost:<AI_HUB_PORT> (never contacting FakeAiGateway from the browser), and
//   zero API key anywhere in browser DOM, network responses, /api/config, or hub logs.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, test as base, expect, type Page } from "@playwright/test";
import { type FakeAiGateway, startFakeAiGateway } from "../../../packages/core/test/fake-ai-gateway";
import { AI_HUB_PORT, APP_ORIGIN } from "./env";
import {
  agentHeaders,
  closePageAccessPanel,
  innerLocator,
  localPart,
  openItemChrome,
  openPageAccessPanel,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";
import { type HubProcess, startHubProcess } from "./hubProcess";

const here = dirname(fileURLToPath(import.meta.url));
const AI_ASK_HTML = readFileSync(join(here, "pages", "ai-ask.html"), "utf8");

const PORT = AI_HUB_PORT;
const APP_HOST = `hub.localhost:${PORT}`;
const ORIGIN = `http://${APP_HOST}`;
const CONTENT_SUFFIX = `.hubcontent.localhost:${PORT}`;
const HEADERS = { Origin: ORIGIN, "X-Hub-Request": "1" };
const API_KEY = "dws_ai_e2e_secret_never_leak_9876543210";

const BENIGN_CONSOLE = /^Failed to load resource: the server responded with a status of 4\d\d/;

function allowedAiHost(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "data:" || u.protocol === "about:" || u.protocol === "blob:") return true;
  if (u.protocol !== "http:") return false;
  return u.host === APP_HOST || (u.host.endsWith(CONTENT_SUFFIX) && u.host.length > CONTENT_SUFFIX.length);
}

const fromArtifactFrame = (url: string) =>
  url === "about:srcdoc" || (url.startsWith("http://") && allowedAiHost(url) && !url.startsWith(ORIGIN));

function isSandboxWebrtcNotice(text: string, locationUrl: string): boolean {
  if (text === "Unrecognized Content-Security-Policy directive 'webrtc'.")
    return fromArtifactFrame(locationUrl);
  const ff =
    /^\[JavaScript Warning: "Content-Security-Policy: Couldn’t process unknown directive ‘webrtc’" \{file: "([^"]*)" line: \d+\}\]$/.exec(
      text,
    );
  return ff !== null && fromArtifactFrame(ff[1] ?? "");
}

interface AiWatch {
  requests: string[];
  outside: string[];
  problems: string[];
  secretHits: string[];
  pendingReads: Promise<void>[];
}

async function watchAiContext(context: BrowserContext, w: AiWatch) {
  await context.addInitScript(`
    if (location.origin === ${JSON.stringify(ORIGIN)}) {
      document.addEventListener("securitypolicyviolation", (e) => {
        console.error("CSP violation on the app page: " + e.violatedDirective + " blocked " + (e.blockedURI || "inline") + " at " + e.sourceFile + ":" + e.lineNumber);
      });
    }
  `);
  context.on("request", (r) => {
    const url = r.url();
    w.requests.push(url);
    if (!allowedAiHost(url)) w.outside.push(url);
  });
  context.on("response", (r) => {
    const status = r.status();
    if (status >= 500) {
      w.problems.push(`HTTP ${status} ${r.request().method()} ${new URL(r.url()).pathname}`);
    }
    const ct = r.headers()["content-type"] ?? "";
    if (/json|text|html|javascript/i.test(ct)) {
      w.pendingReads.push(
        r
          .text()
          .then((body) => {
            if (body.includes(API_KEY)) w.secretHits.push(`response ${r.url()}`);
          })
          .catch(() => {
            // Stream-read bodies may already be evicted by Chromium; critical routes are also asserted directly.
          }),
      );
    }
  });
  context.on("console", (m) => {
    const text = m.text();
    if (text.includes(API_KEY)) w.secretHits.push(`console: ${text}`);
    if (isSandboxWebrtcNotice(text, m.location().url)) return;
    if (m.type() === "error" && !BENIGN_CONSOLE.test(text)) w.problems.push(`console error: ${text}`);
    else if (/Content[- ]Security[- ]Policy|Refused to/i.test(text))
      w.problems.push(`CSP (${m.type()}): ${text}`);
  });
  context.on("weberror", (e) => {
    w.problems.push(`page error: ${e.error().message}`);
  });
}

async function askOnce(page: Page): Promise<string> {
  const inner = innerLocator(page);
  const n = Number(await inner.locator("body").getAttribute("data-n")) + 1;
  await inner.locator("#ask").click();
  const last = inner.locator("#last");
  await expect(last).toHaveText(new RegExp(`^${n}: (ok|error) `));
  return ((await last.textContent()) ?? "").replace(`${n}: `, "");
}

async function openPageAccess(page: Page) {
  return openPageAccessPanel(page);
}

const test = base.extend({});
test.describe.configure({ mode: "serial" });

let fake: FakeAiGateway;
let hub: HubProcess;

test.beforeAll(async () => {
  fake = await startFakeAiGateway({ apiKey: API_KEY });
  hub = await startHubProcess({
    port: PORT,
    env: {
      ...fake.env(),
      PURGE_INTERVAL_SECONDS: "0",
    },
  });
});

test.afterAll(async () => {
  await hub?.stop();
  await fake?.stop();
});

test("M7. ai.ask end-to-end: unapproved refusal, owner approval, owner & viewer calls, Activity wording, revocation, and zero secret/origin leakage", async ({
  browser,
  request,
}) => {
  const w: AiWatch = { requests: [], outside: [], problems: [], secretHits: [], pendingReads: [] };
  const ownerCtx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 1280, height: 800 } });
  const viewerCtx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 1280, height: 800 } });
  await watchAiContext(ownerCtx, w);
  await watchAiContext(viewerCtx, w);

  try {
    // 1. Owner signs in on the AI-configured hub, verifies /api/config reports ready + managed
    //    models with zero secret leakage, and verifies the global suite hub stays unconfigured.
    const ownerPage = await ownerCtx.newPage();
    const ownerEmail = uniqueEmail("aiowner");
    const signIn = await ownerPage.request.post("/api/dev/session", {
      headers: HEADERS,
      data: { email: ownerEmail },
    });
    expect(signIn.status()).toBe(200);

    const aiConfigRes = await ownerPage.request.get("/api/config");
    expect(aiConfigRes.status()).toBe(200);
    const aiConfigRaw = await aiConfigRes.text();
    expect(aiConfigRaw).not.toContain(API_KEY);
    const aiConfig = JSON.parse(aiConfigRaw) as {
      ai?: { status: string; models: string[] };
    };
    expect(aiConfig.ai).toEqual({
      status: "ready",
      models: ["nutrient-s", "nutrient-m", "nutrient-l"],
    });

    const suiteConfigRes = await request.get(`${APP_ORIGIN}/api/config`, {
      headers: { "X-Dev-User": uniqueEmail("suitecheck") },
    });
    expect(suiteConfigRes.status()).toBe(200);
    const suiteConfig = (await suiteConfigRes.json()) as {
      ai?: { status: string; models: string[] };
    };
    expect(suiteConfig.ai).toEqual({ status: "not_configured", models: [] });

    // 2. Agent publishes ai-ask.html declaring `ai` via `/api/cli/*`.
    const pubRes = await request.post(`${ORIGIN}/api/cli/items`, {
      headers: agentHeaders(ownerEmail),
      data: {
        kind: "html",
        title: "Ask a Model Demo",
        html: AI_ASK_HTML,
        data_class: "working",
        capabilities: ["ai"],
      },
    });
    expect(pubRes.status()).toBe(201);
    const pub = (await pubRes.json()) as { item: { id: string }; version: { id: string } };
    const itemId = pub.item.id;

    // 3. Owner opens the item before approval: hub.capabilities is [] and ai.ask fails with not_approved.
    await ownerPage.goto(`/i/${itemId}`);
    await waitForArtifact(ownerPage);
    await expect(innerLocator(ownerPage).locator("#caps")).toHaveText("[]");
    expect(await askOnce(ownerPage)).toBe("error not_approved");
    expect(fake.completions()).toHaveLength(0);

    // 4. Owner approves `ai` in the Page access tab (confirming the risk dialog).
    const panel = await openPageAccess(ownerPage);
    const aiLine = panel.locator('[data-testid="page-access-line"][data-name="ai"]');
    await expect(aiLine).toHaveCount(1);
    await expect(aiLine.getByTestId("page-access-sentence")).toHaveText(
      "Ask an AI model. The page can send what it is given to a model and show the answer.",
    );
    await expect(aiLine.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");

    await panel.getByRole("button", { name: "Approve ai" }).click();
    const dialog = ownerPage.getByTestId("confirm-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("confirm-dialog-confirm").click();
    await expect(dialog).toHaveCount(0);
    await expect(aiLine.getByTestId("page-access-state")).toHaveText("Approved");
    await closePageAccessPanel(ownerPage);

    // Page re-mounts with ["ai"] and ai.ask succeeds against FakeAiGateway.
    await expect(innerLocator(ownerPage).locator("#caps")).toHaveText('["ai"]');

    fake.reply = () => ({
      text: "The answer is 4.",
      model: "nutrient-m",
      usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
    });

    const bridgeResponses: string[] = [];
    await ownerPage.route("**/bridge", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      bridgeResponses.push(body);
      await route.fulfill({ response, body });
    });

    expect(await askOnce(ownerPage)).toBe("ok The answer is 4.");
    await expect(innerLocator(ownerPage).locator("#answer")).toHaveText("The answer is 4.");
    await expect(innerLocator(ownerPage).locator("#model")).toHaveText("nutrient-m");
    await expect(innerLocator(ownerPage).locator("#usage")).toHaveText("16");

    expect(fake.completions()).toHaveLength(1);
    const firstUpstream = fake.completions()[0];
    expect(firstUpstream?.keyOk).toBe(true);
    expect(firstUpstream?.rawBody).not.toContain(ownerEmail);
    expect(firstUpstream?.rawBody).not.toContain(localPart(ownerEmail));

    // 5. Share with a second viewer -> viewer opens the item and invokes ai.ask too.
    const viewerPage = await viewerCtx.newPage();
    const viewerEmail = uniqueEmail("aiviewer");
    const viewerSignIn = await viewerPage.request.post("/api/dev/session", {
      headers: HEADERS,
      data: { email: viewerEmail },
    });
    expect(viewerSignIn.status()).toBe(200);

    const shareRes = await ownerPage.request.post(`/api/items/${itemId}/share`, {
      headers: HEADERS,
      data: { people: [{ email: viewerEmail, role: "viewer" }] },
    });
    expect(shareRes.status()).toBe(200);

    await viewerPage.route("**/bridge", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      bridgeResponses.push(body);
      await route.fulfill({ response, body });
    });

    await viewerPage.goto(`/i/${itemId}`);
    await waitForArtifact(viewerPage);
    await expect(innerLocator(viewerPage).locator("#caps")).toHaveText('["ai"]');
    expect(await askOnce(viewerPage)).toBe("ok The answer is 4.");
    await expect(innerLocator(viewerPage).locator("#answer")).toHaveText("The answer is 4.");

    expect(fake.completions()).toHaveLength(2);
    const secondUpstream = fake.completions()[1];
    expect(secondUpstream?.keyOk).toBe(true);
    expect(secondUpstream?.rawBody).not.toContain(viewerEmail);
    expect(secondUpstream?.rawBody).not.toContain(localPart(viewerEmail));

    // 6. Activity tab renders bridge.ai_call with model + token count, never prompt/completion/secret.
    await openItemChrome(ownerPage);
    await ownerPage.getByRole("tab", { name: "Activity" }).click();
    const activityPanel = ownerPage.getByRole("tabpanel", { name: "Activity" });
    await expect(activityPanel).toContainText("asked the AI model “nutrient-m” through the page (16 tokens)");
    const activityText = (await activityPanel.textContent()) ?? "";
    expect(activityText).not.toContain("What is 2 + 2?");
    expect(activityText).not.toContain("The answer is 4.");
    expect(activityText).not.toContain(API_KEY);

    // 7. Owner revokes `ai` in Page access -> next ai.ask rejects with not_approved on both pages.
    const panel2 = await openPageAccess(ownerPage);
    await panel2.getByRole("button", { name: "Revoke ai" }).click();
    await expect(
      panel2.locator('[data-testid="page-access-line"][data-name="ai"]').getByTestId("page-access-state"),
    ).toHaveText("Waiting for the owner's approval");
    await closePageAccessPanel(ownerPage);
    await expect(innerLocator(ownerPage).locator("#caps")).toHaveText("[]");

    expect(await askOnce(ownerPage)).toBe("error not_approved");
    // Viewer's already-open page (without reloading) is refused immediately on the next call too.
    expect(await askOnce(viewerPage)).toBe("error not_approved");
    expect(fake.completions()).toHaveLength(2);

    // 8. Secret hygiene & browser isolation checks.
    for (const p of [ownerPage, viewerPage]) {
      const appHtml = await p.evaluate(() => document.documentElement.outerHTML);
      const artifactHtml = await innerLocator(p)
        .locator("html")
        .evaluate(() => document.documentElement.outerHTML);
      expect(appHtml).not.toContain(API_KEY);
      expect(artifactHtml).not.toContain(API_KEY);
    }
    expect(bridgeResponses.length).toBeGreaterThanOrEqual(4);
    for (const body of bridgeResponses) expect(body).not.toContain(API_KEY);

    const hubLog = hub.log.join("");
    expect(hubLog).not.toContain(API_KEY);

    await Promise.all(w.pendingReads);
    expect(w.secretHits, "API key leaked to browser responses or console").toEqual([]);
    expect(
      w.outside,
      `browser requests outside hub.localhost:${PORT} and *.hubcontent.localhost:${PORT}`,
    ).toEqual([]);
    expect(w.requests.some((u) => u.startsWith(fake.url))).toBe(false);
    expect(w.problems, "console errors, CSP violations, page errors or 5xx").toEqual([]);
    expect(w.requests.length).toBeGreaterThan(0);
  } finally {
    await ownerCtx.close();
    await viewerCtx.close();
  }
});
