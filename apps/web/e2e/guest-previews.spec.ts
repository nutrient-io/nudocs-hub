import { APP_ORIGIN } from "./env";
import {
  agentPublishFile,
  agentPublishHtml,
  DOCX_BYTES,
  devSignIn,
  expect,
  PDF_BYTES,
  sessionToken,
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
