import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
  agentAddVersion,
  agentPublishHtml,
  CLI_AGENT_NAME,
  devSignIn,
  expect,
  innerLocator,
  localPart,
  openItemChrome,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const V1 = "<!doctype html><title>v</title><h1 id='out'>VERSION ONE</h1><p>café — first</p>\n";
const V2 = "<!doctype html><title>v</title><h1 id='out'>VERSION TWO</h1>\n";

async function download(page: Page, click: () => Promise<void>): Promise<Buffer> {
  const [dl] = await Promise.all([page.waitForEvent("download"), click()]);
  const path = await dl.path();
  return readFileSync(path);
}

test("6. versions: the owner opens version 1 (?v=), restores it as version 3, and download-original gives the exact bytes", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Versioned page",
    html: V1,
    message: "first draft",
  });
  const v2 = await agentAddVersion(request, token, pub.item.id, V2, "second draft");
  expect(v2.version.number).toBe(2);

  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION TWO");
  await openItemChrome(page);
  const rows = page.getByTestId("version-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute("data-version", "2"); // newest first
  await expect(rows.first()).toContainText("Current");
  await expect(rows.first()).toContainText("second draft");
  await expect(rows.first()).toContainText(`· ${CLI_AGENT_NAME}`);
  await expect(rows.first()).not.toContainText(`via ${CLI_AGENT_NAME}`);

  // Open version 1: ?v= in the URL, the banner, and version 1's content.
  await page.getByRole("button", { name: "Open version 1" }).click();
  await expect(page).toHaveURL(new RegExp(`/i/${pub.item.id}\\?v=${pub.version.id}$`));
  await expect(page.getByTestId("version-banner")).toContainText("You are viewing version 1 of 2");
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION ONE");

  // Download original while viewing version 1 (from the title popover): exactly version 1's bytes.
  await page.getByTestId("title-menu-trigger").click();
  const bytes1 = await download(page, () => page.getByTestId("download-original").click());
  expect(bytes1.equals(Buffer.from(V1, "utf8"))).toBe(true);

  // A reload keeps the version (it is in the URL); "back to current" leaves it.
  await page.reload();
  await expect(page.getByTestId("version-banner")).toContainText("You are viewing version 1 of 2");
  await page.getByRole("link", { name: "Back to the current version" }).click();
  await expect(page.getByTestId("version-banner")).toHaveCount(0);
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION TWO");

  // Restore version 1 (with confirmation): it becomes version 3, current and shown.
  await openItemChrome(page);
  await page.getByRole("button", { name: "Restore version 1" }).click();
  const confirm = page.getByTestId("confirm-dialog");
  await expect(confirm).toContainText("This adds version 3 with the contents of version 1");
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/i/${pub.item.id}$`));
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toHaveAttribute("data-version", "3");
  await expect(rows.first()).toContainText("Current");
  await expect(rows.first()).toContainText(localPart(alice));
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION ONE");
  await expect(page.getByTestId("version-banner")).toHaveCount(0);

  await page.getByTestId("title-menu-trigger").click();
  const bytes3 = await download(page, () => page.getByTestId("download-original").click());
  expect(bytes3.equals(Buffer.from(V1, "utf8"))).toBe(true);
});

test("7. activity: the agent's publish for the person, opens by both people, the share change and the restore", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Audited page", html: V1 });
  await agentAddVersion(request, token, pub.item.id, V2, "two");
  const bob = await person("bob");

  // Alice opens it, then shares it with Bob through the dialog.
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByTestId("share-dialog");
  await dialog.getByLabel("Add people").fill(bob.email);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByTestId("grant-row").filter({ hasText: bob.email })).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  // Bob opens it (current = version 2); then Alice restores version 1.
  await bob.page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(bob.page);
  await openItemChrome(page);
  await page.getByRole("button", { name: "Restore version 1" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("version-row").first()).toHaveAttribute("data-version", "3");

  await page.getByRole("tab", { name: "Activity" }).click();
  const list = page.getByTestId("activity-list");
  const a = localPart(alice);
  const b = localPart(bob.email);
  await expect(list).toContainText(`${a} restored version 1 as version 3`);
  await expect(list).toContainText(`${b} opened version 2 (interactive view)`);
  await expect(list).toContainText(`${a} shared it with ${b} as viewer`);
  await expect(list).toContainText(`${a} opened version 2 (interactive view)`);
  await expect(list).toContainText(`${CLI_AGENT_NAME} (agent for ${a}) added version 2`);
  await expect(list).toContainText(`${CLI_AGENT_NAME} (agent for ${a}) published version 1`);
  // Newest first: the restore is above the publish.
  const lines = await page.getByTestId("activity-row").allTextContents();
  const restoreAt = lines.findIndex((l) => l.includes("restored version 1 as version 3"));
  const publishAt = lines.findIndex((l) => l.includes("published version 1"));
  expect(restoreAt).toBeGreaterThanOrEqual(0);
  expect(publishAt).toBeGreaterThan(restoreAt);

  // Bob, a viewer, sees no activity panel contents and no owner controls.
  await openItemChrome(bob.page);
  await bob.page.getByRole("tab", { name: "Activity" }).click();
  await expect(bob.page.getByText("Only the owner can see who opened and changed this item.")).toBeVisible();
  await expect(bob.page.getByTestId("activity-list")).toHaveCount(0);
  await expect(bob.page.getByRole("button", { name: "Restore version 1" })).toHaveCount(0);
  await expect(bob.page.getByRole("button", { name: "Delete" })).toHaveCount(0);
});

test("22. activity hides views by default: page loads and comment reads are listed only after Show views; denied ones always show; nothing is removed", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Quiet activity", html: V1 });
  const bob = await person("bob");
  const id = pub.item.id;

  // Alice loads the page twice and reads the comments; Bob, who has no access, tries both.
  for (let i = 0; i < 2; i++) {
    await page.goto(`/i/${id}`);
    await waitForArtifact(page);
  }
  await page.getByTestId("pill-comments").click();
  await expect(page.getByTestId("comments-panel")).toBeVisible();
  expect((await bob.page.request.get(`/api/items/${id}`)).status()).toBe(404);
  expect((await bob.page.request.get(`/api/items/${id}/comments`)).status()).toBe(404);

  await openItemChrome(page);
  await page.getByRole("tab", { name: "Activity" }).click();
  const list = page.getByTestId("activity-list");
  const a = localPart(alice);
  const b = localPart(bob.email);
  await expect(list).toContainText(`${a} opened version 1`);
  await expect(list).toContainText(`${b} was denied: not shared (tried to view the item)`);
  await expect(list).toContainText(`${b} was denied: not shared (tried to read the comments)`);
  await expect(list).not.toContainText("viewed the item's details");
  await expect(list).not.toContainText(`${a} read the comments`);
  await expect(page.getByText("Metadata & comment reads hidden.")).toBeVisible();
  await expect(page.getByTestId("activity-filter-opens")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("activity-filter-changes")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("activity-filter-full")).toHaveAttribute("aria-pressed", "false");

  // Changes filter hides routine item.open rows while keeping publishes & denials.
  await page.getByTestId("activity-filter-changes").click();
  await expect(page.getByTestId("activity-filter-changes")).toHaveAttribute("aria-pressed", "true");
  await expect(list).not.toContainText(`${a} opened version 1`);
  await expect(list).toContainText("published version 1");
  await expect(list).toContainText(`${b} was denied: not shared (tried to view the item)`);
  await page.getByTestId("activity-filter-opens").click();
  await expect(list).toContainText(`${a} opened version 1`);

  // Full audit includes metadata (item.get) and comment reads (comment.list) alongside opens & denials.
  await page.getByTestId("activity-filter-full").click();
  await expect(page.getByTestId("activity-filter-full")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Showing full audit log, including metadata & comment reads.")).toBeVisible();
  await expect(list).toContainText(`${a} read the comments (0 threads)`);
  const views = page.getByTestId("activity-row").filter({ hasText: `${a} viewed the item's details` });
  await expect(views).toHaveCount(2);
  await expect(list).toContainText(`${b} was denied: not shared (tried to view the item)`);

  await page.getByTestId("activity-filter-opens").click();
  await expect(list).not.toContainText("viewed the item's details");
  await expect(list).toContainText(`${a} opened version 1`);
});
