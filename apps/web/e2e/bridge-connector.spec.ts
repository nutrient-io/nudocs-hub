// External read-only connector (`connector:linear`), end to end (Milestone 8,
//): a dedicated hub on CONNECTOR_HUB_PORT wired to a local FakeLinear
// server (never live Linear) with `LINEAR_ALLOWED_TEAMS=ENG,PROD`.
//
// Proves the full browser loop:
// - /api/config reports `connectors.linear = { status: "ready" }` with zero credentials.
// - Unapproved working HTML declaring `connector:linear` sees `hub.capabilities === []` and
//   receives `not_approved` without contacting FakeLinear.
// - Owner approves `connector:linear` in the Page access tab (in-person confirmation) -> artifact
//   remounts with `hub.capabilities === ["connector:linear"]` and renders Linear teams, issue
//   list/search results, and a single issue; disallowed team `SEC` is never exposed (`SEC-7` -> `null`).
// - A second viewer sees identical Linear teams and issues.
// - Owner revokes `connector:linear` -> the viewer's already-open page receives `not_approved` on
//   its next call without reloading.
// - Zero Linear credentials (`LINEAR_API_KEY`, `LINEAR_API_URL`) appear anywhere in browser DOM
//   (outer or inner iframe), artifact JS globals, captured `/bridge` responses, `/api/config`,
//   or hub logs; zero browser requests leave the hub origins.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ISSUES, DEFAULT_TEAMS, FakeLinear } from "@artifact-hub/core/testing/linear";
import { type BrowserContext, test as base, expect, type Page } from "@playwright/test";
import { CONNECTOR_HUB_PORT } from "./env";
import {
  agentHeaders,
  closePageAccessPanel,
  innerLocator,
  openPageAccessPanel,
  type Published,
  waitForArtifact,
} from "./fixtures";
import { type HubProcess, startHubProcess } from "./hubProcess";

const here = dirname(fileURLToPath(import.meta.url));
const LINEAR_BOARD = readFileSync(join(here, "pages", "linear-board.html"), "utf8");

const PORT = CONNECTOR_HUB_PORT;
const APP_HOST = `hub.localhost:${PORT}`;
const ORIGIN = `http://${APP_HOST}`;
const CONTENT_SUFFIX = `.hubcontent.localhost:${PORT}`;

const SENTINEL_KEY = "lin_api_SentinelE2eToken998877665544332211";
const BENIGN_CONSOLE = /^Failed to load resource: the server responded with a status of 4\d\d/;

function allowedConnectorHost(url: string): boolean {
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
  url === "about:srcdoc" ||
  (url.startsWith("http://") && allowedConnectorHost(url) && !url.startsWith(ORIGIN));

function isSandboxWebrtcNotice(text: string, locationUrl: string): boolean {
  if (text === "Unrecognized Content-Security-Policy directive 'webrtc'.") {
    return fromArtifactFrame(locationUrl);
  }
  const ff =
    /^\[JavaScript Warning: "Content-Security-Policy: Couldn’t process unknown directive ‘webrtc’" \{file: "([^"]*)" line: \d+\}\]$/.exec(
      text,
    );
  return ff !== null && fromArtifactFrame(ff[1] ?? "");
}

const REPORT_CSP_VIOLATIONS = `
  if (location.origin === ${JSON.stringify(ORIGIN)}) {
    document.addEventListener("securitypolicyviolation", (e) => {
      console.error("CSP violation on the app page: " + e.violatedDirective + " blocked " + (e.blockedURI || "inline") + " at " + e.sourceFile + ":" + e.lineNumber);
    });
  }
`;

interface Watch {
  requests: string[];
  problems: string[];
}

interface CapturedBridge {
  url: string;
  method: string;
  status: number;
  body: string;
}

async function watchContext(context: BrowserContext, w: Watch) {
  await context.addInitScript(REPORT_CSP_VIOLATIONS);
  context.on("request", (r) => {
    w.requests.push(r.url());
  });
  context.on("response", (r) => {
    if (r.status() >= 500) {
      w.problems.push(`HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
    }
  });
  context.on("console", (m) => {
    const text = m.text();
    if (isSandboxWebrtcNotice(text, m.location().url)) return;
    if (m.type() === "error" && !BENIGN_CONSOLE.test(text)) {
      w.problems.push(`console error: ${text}`);
    } else if (/Content[- ]Security[- ]Policy|Refused to/i.test(text)) {
      w.problems.push(`CSP (${m.type()}): ${text}`);
    }
  });
  context.on("weberror", (e) => {
    w.problems.push(`page error: ${e.error().message}`);
  });
}

async function captureBridge(page: Page, bucket: CapturedBridge[]) {
  await page.route("**/bridge", async (route) => {
    const req = route.request();
    const response = await route.fetch();
    const body = await response.text();
    bucket.push({
      url: req.url(),
      method: req.method(),
      status: response.status(),
      body,
    });
    await route.fulfill({ response, body });
  });
}

async function signIn(page: Page, email: string) {
  const res = await page.request.post("/api/dev/session", {
    headers: { Origin: ORIGIN, "X-Hub-Request": "1" },
    data: { email },
  });
  expect(res.status()).toBe(200);
}

async function openBoard(page: Page, itemId: string) {
  await page.goto(`/i/${itemId}`);
  await waitForArtifact(page);
  const inner = innerLocator(page);
  await expect(inner.locator("#teams")).not.toHaveText("pending");
  await expect(inner.locator("#issues")).not.toHaveText("pending");
  await expect(inner.locator("#issue")).not.toHaveText("pending");
}

async function pressBoardButton(
  page: Page,
  buttonId: "btn-teams" | "btn-issues" | "btn-issue" | "btn-disallowed",
): Promise<string> {
  const inner = innerLocator(page);
  const n = Number(await inner.locator("body").getAttribute("data-n")) + 1;
  await inner.locator(`#${buttonId}`).click();
  await expect(inner.locator("body")).toHaveAttribute("data-n", String(n));
  return (await inner.locator("#action").textContent()) ?? "";
}

const test = base.extend<
  object,
  {
    connectorHub: { hub: HubProcess; fakeLinear: FakeLinear };
  }
>({
  connectorHub: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright worker fixture signature
    async ({}, use) => {
      const fakeLinear = new FakeLinear({
        apiKey: SENTINEL_KEY,
        teams: DEFAULT_TEAMS,
        issues: DEFAULT_ISSUES,
      });
      await fakeLinear.start();
      const hub = await startHubProcess({
        port: PORT,
        env: {
          ...fakeLinear.env({ allowedTeams: ["ENG", "PROD"] }),
          CONNECTOR_RATE_MAX_CALLS: "100",
        },
      });
      try {
        await use({ hub, fakeLinear });
      } finally {
        await hub.stop();
        await fakeLinear.stop();
      }
    },
    { scope: "worker" },
  ],
});

test.describe("M8 read-only Linear connector (connector:linear) E2E", () => {
  test("approval lifecycle, viewer symmetry, live revocation, team allowlist, and zero credential exposure", async ({
    browser,
    connectorHub,
    request,
  }) => {
    const { fakeLinear, hub } = connectorHub;
    fakeLinear.reset();
    const runTag = randomBytes(3).toString("hex");
    const ownerEmail = `linear-owner-${runTag}@nutrient.io`;
    const viewerEmail = `linear-viewer-${runTag}@nutrient.io`;

    const ownerCtx = await browser.newContext({ baseURL: ORIGIN });
    const viewerCtx = await browser.newContext({ baseURL: ORIGIN });
    const ownerWatch: Watch = { requests: [], problems: [] };
    const viewerWatch: Watch = { requests: [], problems: [] };
    const captured: CapturedBridge[] = [];
    await watchContext(ownerCtx, ownerWatch);
    await watchContext(viewerCtx, viewerWatch);

    try {
      const ownerPage = await ownerCtx.newPage();
      const viewerPage = await viewerCtx.newPage();
      await captureBridge(ownerPage, captured);
      await captureBridge(viewerPage, captured);

      await signIn(ownerPage, ownerEmail);
      await signIn(viewerPage, viewerEmail);

      // 1. /api/config reports connectors.linear ready with zero secrets.
      const cfgRes = await ownerPage.request.get("/api/config");
      expect(cfgRes.status()).toBe(200);
      const cfgText = await cfgRes.text();
      expect(JSON.parse(cfgText).connectors).toEqual({
        linear: { status: "ready" },
        github: { status: "not_configured" },
      });
      expect(cfgText).not.toContain(SENTINEL_KEY);
      expect(cfgText).not.toContain(fakeLinear.url);

      // 2. Publish working HTML declaring connector:linear via agent CLI route and share with viewer.
      const pubRes = await request.post(`${ORIGIN}/api/cli/items`, {
        headers: agentHeaders(ownerEmail),
        data: {
          kind: "html",
          title: `Linear Board ${runTag}`,
          html: LINEAR_BOARD,
          data_class: "working",
          capabilities: ["connector:linear"],
        },
      });
      expect(pubRes.status()).toBe(201);
      const pub = (await pubRes.json()) as Published;
      const itemId = pub.item.id;

      const shareRes = await ownerPage.request.post(`/api/items/${itemId}/share`, {
        headers: { Origin: ORIGIN, "X-Hub-Request": "1" },
        data: { people: [{ email: viewerEmail, role: "viewer" }] },
      });
      expect(shareRes.status()).toBe(200);

      // 3. Before approval: page sees [] capabilities and gets not_approved without touching FakeLinear.
      await openBoard(ownerPage, itemId);
      const ownerInner = innerLocator(ownerPage);
      await expect(ownerInner.locator("#caps")).toHaveText("[]");
      expect(JSON.parse((await ownerInner.locator("#teams").textContent()) ?? "{}")).toEqual({
        ok: false,
        code: "not_approved",
      });
      expect(fakeLinear.requests).toHaveLength(0);

      // 4. Owner approves connector:linear in Page access (inside Share dialog).
      const accessPanel = await openPageAccessPanel(ownerPage);
      await expect(accessPanel.getByText(/read linear\./i)).toBeVisible();
      await accessPanel.getByRole("button", { name: "Approve connector:linear" }).click();
      await ownerPage.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
      await expect(ownerPage.getByTestId("confirm-dialog")).toHaveCount(0);
      await closePageAccessPanel(ownerPage);
      await expect(ownerInner.locator("#caps")).toHaveText('["connector:linear"]', { timeout: 15_000 });
      await expect(ownerInner.locator("#teams")).not.toHaveText("pending");
      await expect(ownerInner.locator("#issues")).not.toHaveText("pending");
      await expect(ownerInner.locator("#issue")).not.toHaveText("pending");

      const ownerTeams = JSON.parse((await ownerInner.locator("#teams").textContent()) ?? "{}");
      expect(ownerTeams.ok).toBe(true);
      expect(ownerTeams.result.teams.map((t: { key: string }) => t.key)).toEqual(["ENG", "PROD"]);

      const ownerIssues = JSON.parse((await ownerInner.locator("#issues").textContent()) ?? "{}");
      expect(ownerIssues.ok).toBe(true);
      expect(ownerIssues.result.issues.map((i: { identifier: string }) => i.identifier)).toEqual([
        "ENG-101",
        "ENG-102",
      ]);

      const ownerIssue = JSON.parse((await ownerInner.locator("#issue").textContent()) ?? "{}");
      expect(ownerIssue.ok).toBe(true);
      expect(ownerIssue.result.issue.identifier).toBe("ENG-101");
      expect(ownerIssue.result.issue.assignee).toBe("Ada Lovelace");

      // Disallowed team SEC-7 returns null cleanly.
      const disallowedText = await pressBoardButton(ownerPage, "btn-disallowed");
      expect(JSON.parse(disallowedText)).toEqual({ ok: true, result: { issue: null } });

      // 5. Viewer sees identical Linear teams & issues.
      await openBoard(viewerPage, itemId);
      const viewerInner = innerLocator(viewerPage);
      await expect(viewerInner.locator("#caps")).toHaveText('["connector:linear"]');
      expect(JSON.parse((await viewerInner.locator("#teams").textContent()) ?? "{}")).toEqual(ownerTeams);
      expect(JSON.parse((await viewerInner.locator("#issues").textContent()) ?? "{}")).toEqual(ownerIssues);
      expect(JSON.parse((await viewerInner.locator("#issue").textContent()) ?? "{}")).toEqual(ownerIssue);

      // 6. Owner revokes connector:linear -> viewer's already-open page receives not_approved on next click.
      const accessPanel2 = await openPageAccessPanel(ownerPage);
      await accessPanel2.getByRole("button", { name: "Revoke connector:linear" }).click();
      await expect(accessPanel2.getByRole("button", { name: "Approve connector:linear" })).toBeVisible({
        timeout: 10_000,
      });
      await closePageAccessPanel(ownerPage);
      const afterRevoke = await pressBoardButton(viewerPage, "btn-issue");
      expect(JSON.parse(afterRevoke)).toEqual({ ok: false, code: "not_approved" });

      // Revocation also remounts the owner's board. Its last automatic call settles after the
      // other two, so wait for it before draining routes and checking the captured bodies.
      await expect(ownerInner.locator("#caps")).toHaveText("[]");
      await expect(ownerInner.locator("#issue")).toHaveText(
        JSON.stringify({ ok: false, code: "not_approved" }),
      );
      await Promise.all([
        ownerPage.unrouteAll({ behavior: "wait" }),
        viewerPage.unrouteAll({ behavior: "wait" }),
      ]);

      // 7. Zero secrets anywhere in DOM, bridge responses, or hub logs; zero off-origin browser requests.
      const ownerDom = await ownerPage.content();
      const viewerDom = await viewerPage.content();
      const allText = [ownerDom, viewerDom, JSON.stringify(captured), hub.log.join("\n")].join("\n");
      expect(allText).not.toContain(SENTINEL_KEY);
      expect(allText).not.toContain(fakeLinear.url);
      expect(allText).not.toContain("@internal.invalid");

      const allRequests = [...ownerWatch.requests, ...viewerWatch.requests];
      for (const u of allRequests) {
        expect(allowedConnectorHost(u), `unexpected browser request ${u}`).toBe(true);
      }
      expect(ownerWatch.problems).toEqual([]);
      expect(viewerWatch.problems).toEqual([]);
    } finally {
      await ownerCtx.close();
      await viewerCtx.close();
    }
  });
});
