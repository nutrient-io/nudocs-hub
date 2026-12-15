import { readFileSync } from "node:fs";
import {
  agentPublishFile,
  DOCX_BYTES,
  devSignIn,
  expect,
  PDF_BYTES,
  sessionToken,
  test,
  uniqueEmail,
  XLSX_BYTES,
} from "./fixtures";

// Exercise the release build and verify that no Viewer setup instructions are displayed.
test("8. OSS mode previews PDFs natively inline and shows friendly fallback for Word and Excel; download-original returns exact bytes", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pdf = await agentPublishFile(request, token, "pdf", "Quarterly report", PDF_BYTES);
  const docx = await agentPublishFile(request, token, "docx", "Board memo", DOCX_BYTES);
  const xlsx = await agentPublishFile(request, token, "xlsx", "Budget", XLSX_BYTES);

  // PDF: native read-only browser preview via strict same-origin /pdf-inline + byte-identical download.
  const pdfInlineRespPromise = page.waitForResponse(
    (r) => r.url().includes(`/api/items/${pdf.item.id}/versions/`) && r.url().endsWith("/pdf-inline"),
  );
  await page.goto(`/i/${pdf.item.id}`);
  const nativePdf = page.getByTestId("native-pdf-viewer");
  await expect(nativePdf).toBeVisible();
  await expect(nativePdf.getByTestId("native-pdf-frame")).toBeVisible();
  const pdfInlineResp = await pdfInlineRespPromise;
  expect(pdfInlineResp.status()).toBe(200);
  expect(pdfInlineResp.headers()["content-type"]).toBe("application/pdf");
  expect(pdfInlineResp.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");
  expect(pdfInlineResp.headers()["x-frame-options"]).toBe("SAMEORIGIN");

  await expect(nativePdf.getByTestId("dws-upgrade-cta")).toHaveCount(0);
  await expect(nativePdf.getByTestId("viewer-admin-details")).toHaveCount(0);
  await expect(page.getByTestId("edit-markup")).toHaveCount(0);

  const [pdfDl] = await Promise.all([
    page.waitForEvent("download"),
    nativePdf.getByTestId("viewer-download").click(),
  ]);
  expect(readFileSync(await pdfDl.path()).equals(PDF_BYTES), "PDF download is byte-identical").toBe(true);

  // Word and Excel stay downloadable without inviting users to configure a separate viewer.
  for (const [pub, bytes, kind] of [
    [docx, DOCX_BYTES, "Word"],
    [xlsx, XLSX_BYTES, "Excel"],
  ] as const) {
    await page.goto(`/i/${pub.item.id}`);
    const state = page.getByTestId("viewer-unavailable");
    await expect(state).toContainText(`Download the original ${kind} file`);
    await expect(state.getByTestId("viewer-admin-details")).toHaveCount(0);
    await expect(state.getByTestId("dws-upgrade-cta")).toHaveCount(0);
    // No viewer is faked: no frame and no embedded document on the page.
    await expect(page.locator("iframe, embed, object, canvas")).toHaveCount(0);

    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      state.getByTestId("viewer-download").click(),
    ]);
    const got = readFileSync(await dl.path());
    expect(got.equals(bytes), `${kind} download is byte-identical`).toBe(true);
  }
});
