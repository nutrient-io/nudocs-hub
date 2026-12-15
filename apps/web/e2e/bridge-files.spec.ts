// Milestone 6c (`files` capability + Hub Files tab) end-to-end in Chromium:
// - Agent publishes HTML item declaring `["files"]`; owner approves `files` via PageAccessPanel
// - Page adds binary + active-content files via `files.add`, lists in commit order via `files.list`
//   with zero uploader identity, reads back byte-for-byte via `files.get` (`Uint8Array`), and
//   verifies `files.delete` is never exposed over the bridge
// - Viewer reads via bridge and sees editor-only notice in the Files tab
// - Editor lists, downloads (verifying exact bytes + attachment/octet-stream/nosniff/sandbox CSP
//   headers), and deletes via ConfirmDialog; deleted file returns `not_found` from `files.get`
// - Revoking `files` stops new bridge calls (`not_approved`) while stored files stay visible,
//   downloadable, and deletable in the Files tab; Activity tab words file events clearly.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Page } from "@playwright/test";
import { APP_ORIGIN } from "./env";
import {
  type AgentHeaders,
  agentPublishFile,
  closePageAccessPanel,
  devSignIn,
  expect,
  innerLocator,
  openItemChrome,
  openPageAccessPanel,
  PDF_BYTES,
  type Published,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const here = dirname(fileURLToPath(import.meta.url));
const FILES_PAGE = readFileSync(join(here, "pages", "files.html"), "utf8");

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

async function agentPublishFiles(
  request: APIRequestContext,
  headers: AgentHeaders,
  title: string,
  html: string,
): Promise<Published> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers,
    data: { kind: "html", title, html, data_class: "working", capabilities: ["files"] },
  });
  expect(res.status(), "agent publish").toBe(201);
  return (await res.json()) as Published;
}

async function runFrameAction(
  page: Page,
  buttonId: "add-file" | "list-files" | "get-file" | "try-delete",
  fields: { name?: string; mediaType?: string; hex?: string; fileId?: string } = {},
): Promise<Json> {
  const inner = innerLocator(page);
  if (fields.name !== undefined) await inner.locator("#name").fill(fields.name);
  if (fields.mediaType !== undefined) await inner.locator("#media-type").fill(fields.mediaType);
  if (fields.hex !== undefined) await inner.locator("#hex").fill(fields.hex);
  if (fields.fileId !== undefined) await inner.locator("#file-id").fill(fields.fileId);
  const n = Number(await inner.locator("body").getAttribute("data-n")) + 1;
  await inner.locator(`#${buttonId}`).click();
  const last = inner.locator("#last");
  await expect(last).toHaveText(new RegExp(`^${n}: \\{`));
  const text = (await last.textContent()) ?? "";
  return JSON.parse(text.slice(`${n}: `.length));
}

async function openPageAccess(page: Page) {
  return openPageAccessPanel(page);
}

async function openFilesTab(page: Page) {
  await closePageAccessPanel(page);
  await openItemChrome(page);
  const tab = page.getByRole("tab", { name: "Files" });
  await expect(tab, "the Files tab").toBeVisible();
  await tab.click();
}

test("F1. files capability + Files tab lifecycle: add/list/get, zero uploader leakage, download headers, confirm delete, and post-revocation management", async ({
  page,
  request,
  person,
}) => {
  const ownerLocal = `isolde.varnhagen${randomBytes(2).toString("hex")}`;
  const ownerEmail = `${ownerLocal}@nutrient.io`;
  await devSignIn(page, ownerEmail);
  const token = await sessionToken(page);
  const pub = await agentPublishFiles(request, token, "Files E2E", FILES_PAGE);
  const itemId = pub.item.id;

  // Before owner approval: capabilities empty, bridge calls return not_approved, Files tab is empty.
  await page.goto(`/i/${itemId}`);
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#caps")).toHaveText("[]");
  expect(await runFrameAction(page, "list-files")).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "files" },
  });
  expect(
    await runFrameAction(page, "add-file", {
      name: "early.bin",
      mediaType: "application/octet-stream",
      hex: "aa",
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "files" },
  });
  await openFilesTab(page);
  await expect(page.getByTestId("files-empty")).toHaveText("No files saved yet.");

  // Owner approves `files` via PageAccessPanel -> iframe remounts with ["files"].
  const accessPanel = await openPageAccess(page);
  await expect(accessPanel.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await accessPanel.getByRole("button", { name: "Approve files" }).click();
  await page.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  await expect(accessPanel.getByTestId("page-access-state")).toHaveText("Approved");
  await closePageAccessPanel(page);
  await expect(innerLocator(page).locator("#caps")).toHaveText('["files"]');

  // Share with an editor and a viewer.
  const editor = await person("fileseditor");
  const viewer = await person("filesviewer");
  await shareWith(page, itemId, [
    { email: editor.email, role: "editor" },
    { email: viewer.email, role: "viewer" },
  ]);

  // Page calls `files.add` with binary bytes and custom media_type, plus an HTML file.
  const binBytes = Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
  const binHex = binBytes.toString("hex");
  const add1 = await runFrameAction(page, "add-file", {
    name: "chart (2026).png",
    mediaType: "image/png",
    hex: binHex,
  });
  expect(add1.ok, JSON.stringify(add1)).toBe(true);
  expect(Object.keys(add1.result).sort()).toEqual(["created_at", "id", "media_type", "name", "size"]);
  expect(add1.result).toMatchObject({
    name: "chart (2026).png",
    media_type: "image/png",
    size: binBytes.byteLength,
  });
  const file1Id = add1.result.id as string;

  const htmlBytes = Buffer.from("<!doctype html><script>alert(1)</script>", "utf8");
  const add2 = await runFrameAction(page, "add-file", {
    name: "snippet.html",
    mediaType: "text/html",
    hex: htmlBytes.toString("hex"),
  });
  expect(add2.ok, JSON.stringify(add2)).toBe(true);
  const file2Id = add2.result.id as string;

  // `files.list` returns commit order with zero uploader identity.
  const listed = await runFrameAction(page, "list-files");
  expect(listed.ok).toBe(true);
  expect(listed.result.files.map((f: Json) => f.id)).toEqual([file1Id, file2Id]);
  expect(listed.result.next_cursor).toBeNull();
  const listedText = JSON.stringify(listed);
  expect(listedText).not.toContain("isolde");
  expect(listedText).not.toContain("varnhagen");
  expect(listedText).not.toContain("created_by");

  // `files.get` returns Uint8Array matching byte-for-byte.
  const got1 = await runFrameAction(page, "get-file", { fileId: file1Id });
  expect(got1).toEqual({
    ok: true,
    result: {
      id: file1Id,
      name: "chart (2026).png",
      media_type: "image/png",
      size: binBytes.byteLength,
      is_uint8array: true,
      data_hex: binHex,
      result_keys: ["data", "id", "media_type", "name", "size"],
    },
  });

  // `files.delete` is NEVER exposed over the bridge.
  const delBridge = await runFrameAction(page, "try-delete", { fileId: file1Id });
  expect(delBridge).toMatchObject({ ok: false, error: { code: "unknown_method" } });

  // Viewer can read through the bridge, and sees the editor-only notice in the Files tab.
  await viewer.page.goto(`/i/${itemId}`);
  await waitForArtifact(viewer.page);
  const viewerGot = await runFrameAction(viewer.page, "get-file", { fileId: file1Id });
  expect(viewerGot.ok).toBe(true);
  expect(viewerGot.result.data_hex).toBe(binHex);
  await openFilesTab(viewer.page);
  await expect(viewer.page.getByTestId("files-editors-only")).toHaveText(
    "Only editors and the owner can see and manage files saved by this page.",
  );
  await expect(viewer.page.getByTestId("files-table")).toHaveCount(0);

  // Editor opens the Files tab, sees both files with zero uploader identity, downloads, and deletes.
  await editor.page.goto(`/i/${itemId}`);
  await waitForArtifact(editor.page);
  await openFilesTab(editor.page);
  const rows = editor.page.getByTestId("file-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByTestId("file-name")).toHaveText("chart (2026).png");
  await expect(rows.nth(0).getByTestId("file-media-type")).toHaveText("image/png");
  await expect(rows.nth(0).getByTestId("file-size")).toHaveText(`${binBytes.byteLength} B`);
  await expect(rows.nth(1).getByTestId("file-name")).toHaveText("snippet.html");
  await expect(rows.nth(1).getByTestId("file-media-type")).toHaveText("text/html");
  const panelText = (await editor.page.getByTestId("files-panel").textContent()) ?? "";
  expect(panelText.toLowerCase()).not.toContain("isolde");
  expect(panelText.toLowerCase()).not.toContain("varnhagen");

  // Browser download via the Download button gives exact binary bytes.
  const [dl] = await Promise.all([
    editor.page.waitForEvent("download"),
    rows.nth(0).getByRole("button", { name: "Download chart (2026).png" }).click(),
  ]);
  expect(dl.suggestedFilename()).toBe("chart (2026).png");
  const dlPath = await dl.path();
  expect(dlPath).toBeTruthy();
  expect(readFileSync(dlPath as string)).toEqual(binBytes);

  // Direct content request verifies strict download security headers (never active HTML!).
  const dlHtmlRes = await editor.page.request.get(`/api/items/${itemId}/files/${file2Id}/content`);
  expect(dlHtmlRes.status()).toBe(200);
  expect(dlHtmlRes.headers()["content-type"]).toBe("application/octet-stream");
  expect(dlHtmlRes.headers()["content-disposition"]).toBe(
    `attachment; filename="snippet.html"; filename*=UTF-8''snippet.html`,
  );
  expect(dlHtmlRes.headers()["x-content-type-options"]).toBe("nosniff");
  expect(dlHtmlRes.headers()["cache-control"]).toBe("no-store");
  expect(dlHtmlRes.headers()["content-security-policy"]).toBe("sandbox; default-src 'none'");
  expect(dlHtmlRes.headers()["cross-origin-resource-policy"]).toBe("same-origin");
  expect(await dlHtmlRes.body()).toEqual(htmlBytes);

  // Editor deletes file 1 via ConfirmDialog -> list updates and page's `files.get` returns `not_found`.
  await rows.nth(0).getByRole("button", { name: "Delete chart (2026).png" }).click();
  const confirm = editor.page.getByTestId("confirm-dialog");
  await expect(confirm).toContainText("Delete “chart (2026).png”?");
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(editor.page.getByTestId("file-row")).toHaveCount(1);
  await expect(editor.page.getByTestId("file-row").first().getByTestId("file-name")).toHaveText(
    "snippet.html",
  );

  const afterDelete = await runFrameAction(editor.page, "get-file", { fileId: file1Id });
  expect(afterDelete).toMatchObject({ ok: false, error: { code: "not_found" } });

  // Owner revokes `files` -> new bridge calls return `not_approved`, while Files tab still works!
  const accessPanel2 = await openPageAccess(page);
  await accessPanel2.getByRole("button", { name: "Revoke files" }).click();
  await expect(accessPanel2.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await closePageAccessPanel(page);
  await expect(innerLocator(page).locator("#caps")).toHaveText("[]");

  expect(await runFrameAction(page, "list-files")).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "files" },
  });
  expect(
    await runFrameAction(page, "add-file", {
      name: "blocked.bin",
      mediaType: "application/octet-stream",
      hex: "ff",
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "files" },
  });
  // Editor's already-open page also gets `not_approved`.
  expect(await runFrameAction(editor.page, "get-file", { fileId: file2Id })).toMatchObject({
    ok: false,
    error: { code: "not_approved", capability: "files" },
  });

  // Files tab STILL lists, downloads, and deletes `snippet.html` after revocation!
  const [dlAfterRevoke] = await Promise.all([
    editor.page.waitForEvent("download"),
    editor.page
      .getByTestId("file-row")
      .first()
      .getByRole("button", { name: "Download snippet.html" })
      .click(),
  ]);
  expect(readFileSync((await dlAfterRevoke.path()) as string)).toEqual(htmlBytes);

  await editor.page
    .getByTestId("file-row")
    .first()
    .getByRole("button", { name: "Delete snippet.html" })
    .click();
  await editor.page.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
  await expect(editor.page.getByTestId("confirm-dialog")).toHaveCount(0);
  await expect(editor.page.getByTestId("files-empty")).toHaveText("No files saved yet.");

  // Activity tab shows clear wording for add, read, download, and delete.
  await page.getByRole("tab", { name: "Activity" }).click();
  const activity = page.getByTestId("activity-list");
  await expect(activity).toContainText("saved file “chart (2026).png” through the page");
  await expect(activity).toContainText("read file “chart (2026).png” through the page");
  await expect(activity).toContainText("downloaded file “chart (2026).png”");
  await expect(activity).toContainText("deleted file “chart (2026).png”");
});

test("F2. the Files tab is only shown on HTML items, not PDFs", async ({ page, request }) => {
  const alice = uniqueEmail("filespdf");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pdf = await agentPublishFile(request, token, "pdf", "Not HTML", PDF_BYTES);
  await page.goto(`/i/${pdf.item.id}`);
  await openItemChrome(page);
  await expect(page.getByTestId("item-title")).toHaveText("Not HTML");
  await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Files" })).toHaveCount(0);
});
