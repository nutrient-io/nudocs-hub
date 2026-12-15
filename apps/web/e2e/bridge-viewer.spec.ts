// Milestone 6b (`viewer` capability) end-to-end in Chromium: hub-owned visible banner above the
// sandboxed iframe, DOM/viewport visibility guard for X-Hub-Viewer-Notice, owner approval &
// revocation through PageAccessPanel, per-viewer `{ name, email }` isolation, Activity wording,
// and immediate page-load call without banner mount race.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Page } from "@playwright/test";
import { APP_ORIGIN } from "./env";
import {
  type AgentHeaders,
  closeItemChrome,
  closePageAccessPanel,
  devSignIn,
  expect,
  innerLocator,
  openItemChrome,
  openPageAccessPanel,
  type Published,
  sessionToken,
  shareWith,
  test,
  waitForArtifact,
} from "./fixtures";

const here = dirname(fileURLToPath(import.meta.url));
const VIEWER_PAGE = readFileSync(join(here, "pages", "viewer.html"), "utf8");
const NOTICE_TEXT = "This page can see your name and email.";

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

async function agentPublishViewer(
  request: APIRequestContext,
  headers: AgentHeaders,
  title: string,
  html: string,
): Promise<Published> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers,
    data: { kind: "html", title, html, data_class: "working", capabilities: ["viewer"] },
  });
  expect(res.status(), "agent publish").toBe(201);
  return (await res.json()) as Published;
}

async function whoAmI(page: Page): Promise<{ name: string; email: string }> {
  const res = await page.request.get("/api/me");
  expect(res.status()).toBe(200);
  const body = (await res.json()) as Json;
  const user = body.user ?? body;
  return { name: String(user.name), email: String(user.email) };
}

async function openPageAccess(page: Page) {
  return openPageAccessPanel(page);
}

/**
 * Clicks `#read-viewer` inside the artifact frame and returns the parsed ok/error JSON envelope.
 * When `dispatchInFrame` is true, clicks via DOM `.click()` inside the iframe so Playwright does
 * not scroll the host page (used to verify the off-screen banner guard).
 */
async function callViewerGet(page: Page, dispatchInFrame = false): Promise<Json> {
  const inner = innerLocator(page);
  const n = Number(await inner.locator("body").getAttribute("data-n")) + 1;
  if (dispatchInFrame) {
    await inner.locator("#read-viewer").evaluate((el) => (el as HTMLButtonElement).click());
  } else {
    await inner.locator("#read-viewer").click();
  }
  const last = inner.locator("#last");
  await expect(last).toHaveText(new RegExp(`^${n}: \\{`));
  const text = (await last.textContent()) ?? "";
  return JSON.parse(text.slice(`${n}: `.length));
}

/** Asserts the hub-owned viewer banner is visible at the top of the full-screen canvas and strictly above the sandboxed iframe. */
async function expectBannerAboveFrame(page: Page) {
  await page.evaluate(() => window.scrollTo(0, 0));
  const banner = page.getByTestId("viewer-notice");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveText(NOTICE_TEXT);
  await expect
    .poll(async () => {
      const bannerBox = await banner.boundingBox();
      const frameBox = await page.locator("#shim-frame").boundingBox();
      if (!bannerBox || !frameBox) return false;
      return (
        bannerBox.width > 0 &&
        bannerBox.height > 0 &&
        bannerBox.y >= 0 &&
        bannerBox.y + bannerBox.height <= frameBox.y + 0.5
      );
    })
    .toBe(true);
}

test("V1. viewer capability lifecycle: unapproved -> approved with banner -> second viewer -> visibility guard -> revoked", async ({
  page,
  request,
  person,
}) => {
  const ownerEmail = `viewerowner.${randomBytes(3).toString("hex")}@nutrient.io`;
  await devSignIn(page, ownerEmail);
  const ownerMe = await whoAmI(page);
  const token = await sessionToken(page);
  const pub = await agentPublishViewer(request, token, "Viewer check", VIEWER_PAGE);
  const itemId = pub.item.id;

  // (a) Before owner approval: no banner, capabilities empty, viewer.get returns not_approved.
  await page.goto(`/i/${itemId}`);
  await waitForArtifact(page);
  await expect(page.getByTestId("viewer-notice")).toHaveCount(0);
  await expect(innerLocator(page).locator("#caps")).toHaveText("[]");
  const deniedBefore = await callViewerGet(page);
  expect(deniedBefore).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "viewer" },
  });

  // (b) Owner approves `viewer` in PageAccessPanel: remounts with banner strictly above iframe.
  const panel = await openPageAccess(page);
  await expect(panel.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await panel.getByRole("button", { name: "Approve viewer" }).click();
  await page.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  await expect(panel.getByTestId("page-access-state")).toHaveText("Approved");
  await closePageAccessPanel(page);
  await waitForArtifact(page);

  await expect(innerLocator(page).locator("#caps")).toHaveText('["viewer"]');
  await expectBannerAboveFrame(page);

  const ownerRes = await callViewerGet(page);
  expect(ownerRes).toEqual({ ok: true, result: { name: ownerMe.name, email: ownerMe.email } });
  expect(Object.keys(ownerRes.result).sort()).toEqual(["email", "name"]);

  // Second signed-in viewer opens the shared link: sees banner and receives strictly their own identity.
  const viewer = await person("viewerperson");
  const viewerMe = await whoAmI(viewer.page);
  expect(viewerMe.email).not.toBe(ownerMe.email);
  await shareWith(page, itemId, [{ email: viewer.email, role: "viewer" }]);

  await viewer.page.goto(`/i/${itemId}`);
  await waitForArtifact(viewer.page);
  await expect(innerLocator(viewer.page).locator("#caps")).toHaveText('["viewer"]');
  await expectBannerAboveFrame(viewer.page);

  const viewerRes = await callViewerGet(viewer.page);
  expect(viewerRes).toEqual({ ok: true, result: { name: viewerMe.name, email: viewerMe.email } });
  expect(Object.keys(viewerRes.result).sort()).toEqual(["email", "name"]);

  // Visibility guard live check: hiding or scrolling the banner completely off-screen blocks viewer.get
  // client-side with `unavailable`; restoring visibility allows it again.
  const viewerBanner = viewer.page.getByTestId("viewer-notice");
  await viewerBanner.evaluate((el) => {
    (el as HTMLElement).style.display = "none";
  });
  expect(await callViewerGet(viewer.page, true)).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  await viewerBanner.evaluate((el) => {
    (el as HTMLElement).style.display = "";
  });
  expect(await callViewerGet(viewer.page, true)).toEqual({
    ok: true,
    result: { name: viewerMe.name, email: viewerMe.email },
  });

  // Opening the slide-over chrome drawer must NOT occlude the viewer-notice banner (z-index sits
  // above the drawer), so viewer.get continues to succeed while the drawer is open.
  await openItemChrome(viewer.page);
  expect(await callViewerGet(viewer.page, true)).toEqual({
    ok: true,
    result: { name: viewerMe.name, email: viewerMe.email },
  });
  await closeItemChrome(viewer.page);

  // Scroll the banner completely above the viewport so rect.bottom <= 0.
  await viewer.page.evaluate(() => {
    document.body.style.paddingBottom = "2400px";
    const el = document.querySelector('[data-testid="viewer-notice"]') as HTMLElement;
    const viewerBox = el.parentElement as HTMLElement;
    const targetScroll = viewerBox.getBoundingClientRect().bottom + window.scrollY + 80;
    window.scrollTo(0, targetScroll);
  });
  await expect
    .poll(() => viewerBanner.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(0);
  expect(await callViewerGet(viewer.page, true)).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });

  // Restore scroll to top, then verify an in-place overlapping cover also blocks viewer.get.
  await viewer.page.evaluate(() => {
    document.body.style.paddingBottom = "";
    window.scrollTo(0, 0);
  });
  await expectBannerAboveFrame(viewer.page);
  await viewer.page.evaluate(() => {
    const rect = (
      document.querySelector('[data-testid="viewer-notice"]') as HTMLElement
    ).getBoundingClientRect();
    const cover = document.createElement("div");
    cover.id = "test-notice-cover";
    Object.assign(cover.style, {
      position: "fixed",
      top: `${rect.top}px`,
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      background: "black",
      zIndex: "9999",
    });
    document.body.appendChild(cover);
  });
  expect(await callViewerGet(viewer.page, true)).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  await viewer.page.evaluate(() => {
    document.getElementById("test-notice-cover")?.remove();
  });
  expect(await callViewerGet(viewer.page)).toEqual({
    ok: true,
    result: { name: viewerMe.name, email: viewerMe.email },
  });

  // Activity tab records `bridge.viewer_read` in plain wording.
  await openItemChrome(page);
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByText(`The page read ${viewerMe.name}'s name and email`)).toBeVisible();

  // (c) Owner revokes `viewer` in PageAccessPanel: banner clears on remount and viewer.get is not_approved.
  const panel2 = await openPageAccess(page);
  await panel2.getByRole("button", { name: "Revoke viewer" }).click();
  await expect(panel2.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await closePageAccessPanel(page);
  await waitForArtifact(page);
  await expect(page.getByTestId("viewer-notice")).toHaveCount(0);
  await expect(innerLocator(page).locator("#caps")).toHaveText("[]");

  expect(await callViewerGet(page)).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "viewer" },
  });
  // Second viewer's un-reloaded open page is also immediately refused with `not_approved`.
  expect(await callViewerGet(viewer.page)).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "viewer" },
  });
});

test("V2. an immediate viewer.get on page load does not race banner mounting", async ({ page, request }) => {
  const ownerEmail = `viewerauto.${randomBytes(3).toString("hex")}@nutrient.io`;
  await devSignIn(page, ownerEmail);
  const ownerMe = await whoAmI(page);
  const token = await sessionToken(page);

  const autoHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Auto viewer</title></head>
<body>
<p id="auto">pending</p>
<script>
  window.hub.call("viewer.get", {}).then(
    (result) => { document.getElementById("auto").textContent = JSON.stringify({ ok: true, result }); },
    (error) => { document.getElementById("auto").textContent = JSON.stringify({ ok: false, error }); }
  );
</script>
</body></html>`;

  const pub = await agentPublishViewer(request, token, "Auto viewer", autoHtml);
  const approve = await page.request.put(`/api/items/${pub.item.id}/capabilities`, {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { approve: ["viewer"] },
  });
  expect(approve.status()).toBe(200);

  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await expectBannerAboveFrame(page);

  const auto = innerLocator(page).locator("#auto");
  await expect(auto).not.toHaveText("pending");
  const got = JSON.parse((await auto.textContent()) ?? "{}");
  expect(got).toEqual({ ok: true, result: { name: ownerMe.name, email: ownerMe.email } });
});
