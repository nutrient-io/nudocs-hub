import { APP_ORIGIN } from "./env";
import {
  agentAddVersion,
  agentPublishFile,
  agentPublishHtml,
  DOCX_BYTES,
  devSignIn,
  expect,
  PDF_BYTES,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  XLSX_BYTES,
} from "./fixtures";

async function openExternalGuestsTab(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByTestId("share-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "External guests" }).click();
  await expect(dialog.getByTestId("guest-email-input")).toBeVisible();
  return dialog;
}

test("a self-approved version is not offered for guest pinning", async ({ page, request }) => {
  const email = uniqueEmail("owner");
  await devSignIn(page, email);
  const { item } = await agentPublishHtml(request, await sessionToken(page), {
    title: "Self review",
    html: "<h1>Draft</h1>",
  });
  const headers = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };
  const approvals = `/api/items/${item.id}/approvals`;
  const req = await page.request.post(approvals, { headers, data: { email } });
  expect(req.status()).toBe(201);
  const { approval } = await req.json();
  const res = await page.request.post(`${approvals}/${approval.id}/decide`, {
    headers,
    data: { decision: "approved" },
  });
  expect(res.status()).toBe(200);
  await page.goto(`/i/${item.id}`);
  const dialog = await openExternalGuestsTab(page);
  // Wait for the actual decision, since a pending query also disables the switch.
  await expect(dialog.getByText(/another person's approval/i)).toBeVisible();
  await expect(dialog.getByRole("switch", { name: "Pin approved v1" })).toBeDisabled();
});

test("an older approval cannot unlock a paused link when another review is reopened", async ({
  page,
  person,
  request,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const first = await person("first");
  const second = await person("second");
  const { item } = await agentPublishHtml(request, await sessionToken(page), {
    title: "Release plan",
    html: "<h1>Plan</h1>",
  });
  await shareWith(
    page,
    item.id,
    [first, second].map(({ email }) => ({ email, role: "viewer" })),
  );
  const headers = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };
  const base = `/api/items/${item.id}`;
  const requestReview = async (email: string) => {
    const res = await page.request.post(`${base}/approvals`, { headers, data: { email } });
    expect(res.status()).toBe(201);
    return (await res.json()).approval.id;
  };
  const decide = async (reviewer: typeof first, id: string, decision: string) => {
    const res = await reviewer.page.request.post(`${base}/approvals/${id}/decide`, {
      headers,
      data: { decision, ...(reviewer === first ? { note: "Checked against the brief" } : {}) },
    });
    expect(res.status()).toBe(200);
  };
  const firstId = await requestReview(first.email);
  await decide(first, firstId, "approved");
  const id = await requestReview(second.email);
  await decide(second, id, "approved");
  const pin = await page.request.post(`${base}/guests/pinned`, {
    headers,
    data: { email: "partner@example.test", version_id: item.current_version_id },
  });
  expect(pin.status()).toBe(201);
  await decide(second, id, "changes_requested");
  expect(await requestReview(second.email)).toBe(id);
  await page.goto(`/i/${item.id}`);
  const dialog = await openExternalGuestsTab(page);
  const refresh = dialog.getByRole("button", { name: "Refresh reviews" });
  await expect(refresh).toBeEnabled();
  const resume = dialog.getByRole("button", { name: /Resume .* after approval/ });
  await expect(resume).toBeDisabled();
  const replacement = dialog.getByRole("switch", { name: "Pin approved v1" });
  await expect(replacement).toBeDisabled();
  expect((await page.request.delete(`${base}/approvals/${id}`, { headers })).status()).toBe(200);
  // Reopen with an empty query cache so the pending state cannot mask stale approval.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await openExternalGuestsTab(page);
  await expect(dialog.getByText(/This link follows the latest version/)).toBeVisible();
  await expect(refresh).toBeEnabled();
  await expect(replacement).toBeDisabled();
  await expect(resume).toBeDisabled();
  // The first reviewer already approved. The original note and status
  // remain intact until they explicitly confirm the version again.
  await first.page.goto(`/i/${item.id}`);
  await first.page.getByTestId("pill-approvals").click();
  const reviews = first.page.getByTestId("approvals-panel");
  const again = reviews.getByRole("button", { name: "Approve v1 again for guest links" });
  await expect(again).toBeEnabled();
  const [confirmed] = await Promise.all([
    first.page.waitForResponse((r) => r.url().endsWith(`/approvals/${firstId}/decide`)),
    again.click(),
  ]);
  expect(confirmed.status()).toBe(200);
  expect((await confirmed.json()).approval.note).toBe("Checked against the brief");
  await expect(again).toHaveCount(0);
  await expect(reviews).toContainText("Checked against the brief");
  await refresh.click();
  await expect(replacement).toBeEnabled();
  await expect(resume).toBeEnabled();
  await expect(dialog.getByTestId("guest-row")).toContainText("paused");
  await resume.click();
  await expect(dialog.getByTestId("guest-row")).toContainText("active");
});

test("an owner can pin a guest review to approved v2 while the team edits v3", async ({
  browser,
  page,
  person,
  request,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const reviewer = await person("reviewer");
  const token = await sessionToken(page);
  const { item } = await agentPublishHtml(request, token, {
    title: "Campaign brief",
    html: "<h1>Draft</h1>",
  });
  await shareWith(page, item.id, [{ email: reviewer.email, role: "viewer" }]);
  await agentAddVersion(request, token, item.id, "<h1>Approved campaign</h1>", "Ready for approval");
  const headers = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };
  const approvals = `/api/items/${item.id}/approvals`;
  const req = await page.request.post(approvals, { headers, data: { email: reviewer.email } });
  expect(req.status()).toBe(201);
  const { approval } = await req.json();
  const res = await reviewer.page.request.post(`${approvals}/${approval.id}/decide`, {
    headers,
    data: { decision: "approved" },
  });
  expect(res.status()).toBe(200);
  await page.goto(`/i/${item.id}`);
  const dialog = await openExternalGuestsTab(page);
  const pin = dialog.getByRole("switch", { name: "Pin approved v2" });
  await expect(pin).toBeEnabled();
  await expect(pin).not.toBeChecked();
  await dialog.getByText("Pin approved v2", { exact: true }).click();
  await expect(pin).toBeChecked();
  await dialog.getByTestId("guest-email-input").fill("partner@example.test");
  const [created] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/guests/pinned") && r.request().method() === "POST"),
    dialog.getByTestId("create-guest-link").click(),
  ]);
  expect(created.status()).toBe(201);
  const { url } = await created.json();
  await expect(dialog.getByTestId("guest-row")).toContainText("Pinned v2");
  await agentAddVersion(request, token, item.id, "<h1>Internal draft</h1>", "Internal changes");
  const guest = await browser.newPage();
  try {
    await guest.goto(url);
    await expect(guest.locator("header")).toContainText("Pinned v2");
    await guest.setViewportSize({ width: 390, height: 844 });
    await expect(guest.locator("header").getByText(/Pinned v2/)).toBeVisible();
    await expect(guest.frameLocator("iframe").locator("h1")).toHaveText("Approved campaign");
    await expect(guest.locator('a[href*="download=1"]')).toHaveCount(0);
    const decide = (decision: string) =>
      reviewer.page.request.post(`${approvals}/${approval.id}/decide`, { headers, data: { decision } });
    expect((await decide("changes_requested")).status()).toBe(200);
    expect((await guest.goto(url))?.status()).toBe(404);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const links = await openExternalGuestsTab(page);
    const row = links.getByTestId("guest-row");
    await expect(row).toContainText("paused");
    const resume = row.getByRole("button", { name: /Resume .* after approval/ });
    const refresh = links.getByRole("button", { name: "Refresh reviews" });
    await expect(refresh).toBeEnabled();
    await expect(resume).toBeDisabled();
    // The recipient and version should have a full line above the two actions on a phone.
    const recipient = row.getByText("partner@example.test", { exact: true });
    const recipientWidth = await recipient.evaluate((element) => element.clientWidth);
    expect(recipientWidth).toBeGreaterThanOrEqual(await row.evaluate((element) => element.clientWidth * 0.9));
    expect((await decide("approved")).status()).toBe(200);
    expect((await guest.goto(url))?.status()).toBe(404);
    await refresh.click();
    await expect(resume).toBeEnabled();
    await resume.click();
    await expect(links.getByTestId("guest-row")).toContainText("active");
    await guest.goto(url);
    await expect(guest.frameLocator("iframe").locator("h1")).toHaveText("Approved campaign");
  } finally {
    await guest.close();
  }
});

test("ART-13 / N16: SharingDialog locks Allow download ON for DOCX/XLSX without server previews and unlocks it when guest_previews covers the item's data class", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice-n16");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const docx = await agentPublishFile(request, token, "docx", "Partner Proposal", DOCX_BYTES);
  const xlsx = await agentPublishFile(request, token, "xlsx", "Q4 Forecast", XLSX_BYTES);

  // 1. Default E2E hub has no DWS rendition producer configured (guest_previews: { docx: [], xlsx: [] }).
  //    Both DOCX and XLSX lock Allow download ON and display guest-download-required-notice.
  for (const [pub, label] of [
    [docx, "Word"],
    [xlsx, "Excel"],
  ] as const) {
    await page.goto(`/i/${pub.item.id}`);
    const dialog = await openExternalGuestsTab(page);

    const downloadSwitch = dialog.getByRole("switch", { name: "Allow download" });
    await expect(downloadSwitch).toBeChecked();
    await expect(downloadSwitch).toBeDisabled();
    await expect(dialog.getByTestId("guest-download-required-notice")).toBeVisible();
    await expect(dialog.getByTestId("guest-download-required-notice")).toContainText(label);
    await expect(dialog.getByTestId("guest-preview-available-notice")).toHaveCount(0);

    // Creating a guest link succeeds with download enabled.
    await dialog.getByTestId("guest-email-input").fill("partner@acme.example");
    await dialog.getByTestId("create-guest-link").click();
    await expect(dialog.getByTestId("created-guest-url")).toBeVisible();
    await expect(dialog.getByTestId("guest-row").first()).toContainText("download");

    await dialog.getByRole("button", { name: "Done" }).click();
  }

  // 2. When /api/config reports guest_previews covering `working`, Allow download defaults OFF,
  //    is toggleable, and displays guest-preview-available-notice.
  await page.route("**/api/config", async (route) => {
    const res = await route.fetch();
    const cfg = (await res.json()) as Record<string, unknown>;
    await route.fulfill({
      response: res,
      json: {
        ...cfg,
        guest_previews: { docx: ["working"], xlsx: ["working"] },
      },
    });
  });

  for (const pub of [docx, xlsx]) {
    await page.goto(`/i/${pub.item.id}`);
    const dialog = await openExternalGuestsTab(page);

    const downloadSwitch = dialog.getByRole("switch", { name: "Allow download" });
    await expect(downloadSwitch).not.toBeChecked();
    await expect(downloadSwitch).toBeEnabled();
    await expect(dialog.getByTestId("guest-preview-available-notice")).toBeVisible();
    await expect(dialog.getByTestId("guest-download-required-notice")).toHaveCount(0);

    await dialog.getByText("Allow download").click();
    await expect(downloadSwitch).toBeChecked();
    await dialog.getByText("Allow download").click();
    await expect(downloadSwitch).not.toBeChecked();

    await dialog.getByRole("button", { name: "Done" }).click();
  }
});

test("ART-13 / N16: /g/:token renders light-first Nutrient chrome for HTML and PDF guest links with watermark and zero console/CSP errors", async ({
  browser,
  page,
  request,
}) => {
  const alice = uniqueEmail("alice-chrome");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const htmlItem = await agentPublishHtml(request, token, {
    title: "Q4 Launch Brief",
    html: "<html><body><h1>Hello Partner</h1><script>window.__blocked = 1;</script></body></html>",
    data_class: "working",
  });
  const pdfItem = await agentPublishFile(request, token, "pdf", "Architecture Overview", PDF_BYTES);

  // Create view-only watermarked guest links via the owner's SharingDialog.
  const createGuestUrl = async (itemId: string, watermark: string) => {
    await page.goto(`/i/${itemId}`);
    const dialog = await openExternalGuestsTab(page);
    await dialog.getByTestId("guest-email-input").fill("reader@partner.example");
    await dialog.getByTestId("guest-watermark-input").fill(watermark);
    const [createResp] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith(`/api/items/${itemId}/guests`) && r.request().method() === "POST",
      ),
      dialog.getByTestId("create-guest-link").click(),
    ]);
    expect(createResp.status()).toBe(201);
    const { url } = (await createResp.json()) as { url: string };
    const banner = dialog.getByTestId("created-guest-url");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(url);
    return url;
  };

  const htmlGuestUrl = await createGuestUrl(htmlItem.item.id, "CONFIDENTIAL — HTML");
  const pdfGuestUrl = await createGuestUrl(pdfItem.item.id, "CONFIDENTIAL — PDF");

  // Open guest links in a completely fresh, unauthenticated browser context (true external guest).
  const guestContext = await browser.newContext({
    baseURL: APP_ORIGIN,
    viewport: { width: 1280, height: 800 },
  });
  const problems: string[] = [];
  // Firefox 159 (Playwright 1.65.1) logs an informational warning whenever a response sends both
  // legacy `X-Frame-Options: SAMEORIGIN` and modern `CSP: frame-ancestors 'self'`.
  const BENIGN_FF_XFO_NOTICE =
    /Content-Security-Policy: Ignoring [‘']x-frame-options[’'] because of [‘']frame-ancestors[’'] directive/i;
  guestContext.on("console", (m) => {
    const text = m.text();
    if (m.type() === "warning" && BENIGN_FF_XFO_NOTICE.test(text)) return;
    if (m.type() === "error" || /Content[- ]Security[- ]Policy|Refused to/i.test(text)) {
      problems.push(`console(${m.type()}): ${text}`);
    }
  });
  guestContext.on("weberror", (e) => {
    problems.push(`weberror: ${e.error().message}`);
  });
  guestContext.on("response", (r) => {
    if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`);
  });

  try {
    const guestPage = await guestContext.newPage();

    // 1. HTML guest view: light-first Nutrient chrome, static sandboxed iframe, watermark, zero errors.
    const htmlResp = await guestPage.goto(htmlGuestUrl, { waitUntil: "networkidle" });
    expect(htmlResp?.status()).toBe(200);
    expect(htmlResp?.headers()["content-security-policy"]).toContain("script-src 'none'");
    expect(htmlResp?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

    await expect(guestPage.locator("header")).toContainText("Shared via NuDocs Hub");
    await expect(guestPage.locator("header h1")).toHaveText("Q4 Launch Brief");
    await expect(guestPage.locator("header")).toContainText("View only");
    await expect(guestPage.locator("footer")).toContainText("Powered by NuDocs Hub");
    await expect(guestPage.locator(".watermark")).toContainText("CONFIDENTIAL — HTML");

    // Verify light-first surface colors (never the legacy dark #0b1020 chrome).
    const htmlColors = await guestPage.evaluate(() => ({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      headerBg: getComputedStyle(document.querySelector("header") as Element).backgroundColor,
    }));
    expect(htmlColors.bodyBg).toBe("rgb(248, 249, 251)");
    expect(htmlColors.headerBg).toBe("rgb(255, 255, 255)");

    const htmlIframe = guestPage.locator("iframe.frame");
    await expect(htmlIframe).toHaveAttribute("sandbox", "");
    await expect(
      guestPage.frameLocator("iframe.frame").getByRole("heading", { name: "Hello Partner" }),
    ).toBeVisible();

    // 2. PDF guest view: light-first Nutrient chrome, inline PDF iframe with SAMEORIGIN headers, zero errors.
    const pdfContentResponsePromise = guestPage.waitForResponse(
      (r) => r.url().includes("/api/guest/") && r.url().endsWith("/content"),
    );
    const pdfResp = await guestPage.goto(pdfGuestUrl, { waitUntil: "domcontentloaded" });
    expect(pdfResp?.status()).toBe(200);

    const pdfContentResp = await pdfContentResponsePromise;
    expect(pdfContentResp.status()).toBe(200);
    expect(pdfContentResp.headers()["content-type"]).toBe("application/pdf");
    expect(pdfContentResp.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");
    expect(pdfContentResp.headers()["x-frame-options"]).toBe("SAMEORIGIN");

    await expect(guestPage.locator("header")).toContainText("Shared via NuDocs Hub");
    await expect(guestPage.locator("header h1")).toHaveText("Architecture Overview");
    await expect(guestPage.locator("header")).toContainText("View only");
    await expect(guestPage.locator("footer")).toContainText("Powered by NuDocs Hub");
    await expect(guestPage.locator(".watermark")).toContainText("CONFIDENTIAL — PDF");
    await expect(guestPage.locator('iframe.frame[src*="/api/guest/"][src$="/content"]')).toBeVisible();

    expect(problems, "zero console/CSP/page/5xx errors on external guest pages").toEqual([]);
  } finally {
    await guestContext.close();
  }
});
