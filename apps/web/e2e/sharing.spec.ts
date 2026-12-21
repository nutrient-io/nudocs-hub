import type { Page } from "@playwright/test";
import { APP_ORIGIN } from "./env";
import {
  agentPublishHtml,
  devSignIn,
  expect,
  openItemChrome,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const NOT_FOUND = "This item isn’t available";

async function expectClosed(page: Page, itemId: string, title: string) {
  await page.goto(`/i/${itemId}`);
  await expect(page.getByTestId("not-found")).toContainText(NOT_FOUND);
  await expect(page.locator("#shim-frame")).toHaveCount(0);
  // The API agrees, with the same body as a missing item.
  const api = await page.request.get(`/api/items/${itemId}`);
  expect(api.status()).toBe(404);
  expect(await api.json()).toEqual({ error: { code: "not_found", message: "not found" } });
  const render = await page.request.get(`/api/items/${itemId}/versions/current/render`);
  expect(render.status()).toBe(404);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  await expect(page.getByText(title)).toHaveCount(0);
}

async function openShare(page: Page) {
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByTestId("share-dialog");
  await expect(dialog.getByTestId("grants")).toBeVisible();
  return dialog;
}

test("5. a second person cannot open the item until it is shared with them; then with the given role; removing closes it", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const title = "Alice's private plan";
  const pub = await agentPublishHtml(request, token, {
    title,
    html: "<h1 id='out'>PLAN</h1>",
    data_class: "working",
  });

  const bob = await person("bob");
  await expectClosed(bob.page, pub.item.id, title);

  // Alice shares with Bob as commenter through the Share dialog. An outside address is refused inline.
  await page.goto(`/i/${pub.item.id}`);
  let dialog = await openShare(page);
  await expect(dialog.getByTestId("item-link-access")).toContainText("Only people with access");
  await expect(dialog.getByTestId("local-link-warning")).toBeVisible();
  await dialog.getByLabel("Add people").fill("eve@example.com");
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByTestId("share-error")).toContainText(
    "can only share with addresses at nutrient.io",
  );
  await dialog.getByLabel("Add people").fill(bob.email);
  const role = dialog.getByRole("button", { name: "Role" });
  await role.click();
  await page.getByRole("option", { name: "Commenter" }).click();
  // Check the completed selection before submitting. Distinguish a missed submit
  // or a rejected request from a successful grant that never appears in the UI.
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(role).toContainText("Commenter");
  await expect(dialog.getByLabel("Add people")).toHaveValue(bob.email);
  const [grant] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" && new URL(r.url()).pathname === `/api/items/${pub.item.id}/share`,
      { timeout: 10_000 },
    ),
    dialog.getByRole("button", { name: "Share", exact: true }).click(),
  ]);
  expect(grant.status()).toBe(200);
  const bobRow = dialog.getByTestId("grant-row").filter({ hasText: bob.email });
  await expect(bobRow).toBeVisible();
  await expect(bobRow.getByRole("button", { name: `Role for ${bob.email}` })).toContainText("Commenter");
  await expect(dialog.getByTestId("share-error")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Done" }).click();

  // Bob can now open it, with that role, and sees it in his library.
  await bob.page.goto(`/i/${pub.item.id}`);
  await openItemChrome(bob.page);
  await expect(bob.page.getByTestId("item-title")).toHaveText(title);
  await expect(bob.page.getByTestId("item-role")).toContainText("Commenter");
  await waitForArtifact(bob.page);
  await expect(bob.page.getByRole("button", { name: "Share" })).toHaveCount(0);
  await expect(bob.page.getByText("Only the owner can change sharing")).toBeVisible();
  // Copy the canonical URL without exposing grants, guest links or owner controls.
  const accessCalls: string[] = [];
  bob.page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith(`/api/items/${pub.item.id}/`) && /\/(share|grants|guests)(\/|$)/.test(path)) {
      accessCalls.push(req.method());
    }
  });
  await bob.page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value;
        },
      },
    });
  });
  await bob.page.getByTestId("pill-copy-link").click();
  const copy = bob.page.getByTestId("item-link-dialog");
  await expect(copy.getByTestId("local-link-warning")).toBeVisible();
  await expect(copy.getByTestId("item-link-access")).toContainText("Only people with access");
  await expect(copy.getByText(alice)).toHaveCount(0);
  await expect(copy.getByRole("switch")).toHaveCount(0);
  await expect(copy.getByTestId("copy-link")).toBeVisible();
  await copy.getByTestId("copy-link").click();
  await expect(bob.page.locator("body")).toHaveAttribute("data-copied", `${APP_ORIGIN}/i/${pub.item.id}`);
  await copy.getByRole("button", { name: "Done" }).click();
  await bob.page.emulateMedia({ colorScheme: "dark" });
  await bob.page.setViewportSize({ width: 320, height: 844 });
  await bob.page.getByTestId("pill-copy-link").click();
  await expect(copy.getByTestId("copy-link")).toBeInViewport();
  await expect(copy.getByTestId("item-link-access")).toContainText("does not change permissions");
  await copy.getByRole("button", { name: "Done" }).click();
  await bob.page.setViewportSize({ width: 1280, height: 800 });
  expect(accessCalls).toEqual([]);
  await bob.page.goto("/");
  await expect(bob.page.getByTestId("library-row").filter({ hasText: title })).toContainText("Commenter");

  // Alice removes Bob: closed again.
  await page.reload();
  dialog = await openShare(page);
  await dialog.getByRole("button", { name: `Remove ${bob.email}` }).click();
  await expect(dialog.getByTestId("grant-row").filter({ hasText: bob.email })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expectClosed(bob.page, pub.item.id, title);
});

test("5b. with a people directory, the share dialog suggests people by name and fills in the email (S9)", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  const bob = uniqueEmail("bob");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Picker plan", html: "<h1>x</h1>" });

  // The browser-test hub has no Slack, so the directory's answers are stubbed here; the search
  // itself is tested against a fake Slack in apps/hub/test/people.test.ts.
  await page.route("**/api/config", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), people_search: true } });
  });
  const asked: string[] = [];
  let refuse = false;
  await page.route("**/api/people?*", async (route) => {
    const q = new URL(route.request().url()).searchParams.get("q") ?? "";
    asked.push(q);
    if (refuse) {
      await route.fulfill({
        status: 429,
        json: { error: { code: "too_many_searches", message: "too many searches; try again in a moment" } },
      });
      return;
    }
    const people = [
      { email: bob, name: "Bob <b id='markup'>Example</b>" },
      { email: alice, name: "Alice Owner" },
    ].filter((p) => p.name.toLowerCase().includes(q.toLowerCase()) || p.email.includes(q.toLowerCase()));
    await route.fulfill({ json: { available: true, people } });
  });

  await page.goto(`/i/${pub.item.id}`);
  const dialog = await openShare(page);
  const field = dialog.getByLabel("Add people");
  await expect(field).toHaveAttribute("placeholder", "Name or work email address");
  const suggestions = dialog.getByTestId("people-suggestions");

  // One letter asks nothing; a name lists the person, as plain text.
  await field.fill("b");
  await expect(suggestions).toHaveCount(0);
  await field.fill("bob");
  await expect(suggestions.getByRole("button")).toHaveCount(1);
  await expect(suggestions).toContainText("Bob <b id='markup'>Example</b>");
  await expect(suggestions).toContainText(bob);
  await expect(page.locator("#markup")).toHaveCount(0);
  expect(asked).not.toContain("b");

  // Choosing fills in the email and nothing else; sharing is the same button as before.
  await suggestions.getByRole("button").click();
  await expect(field).toHaveValue(bob);
  await expect(suggestions).toHaveCount(0);
  await expect(dialog.getByTestId("grant-row")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByTestId("grant-row").filter({ hasText: bob })).toBeVisible();

  // People who already have access (the owner, and now Bob) are not suggested again.
  await field.fill("alice");
  await expect.poll(() => asked).toContain("alice");
  await field.fill("bob");
  await expect(suggestions).toHaveCount(0);

  // A refused search suggests nothing and shows no error; a typed address still works.
  refuse = true;
  await field.fill("carol");
  await expect.poll(() => asked).toContain("carol");
  await expect(suggestions).toHaveCount(0);
  await expect(dialog.getByTestId("share-error")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);

  // ApprovalsPanel also uses people suggestions when requesting sign-off from the top-bar Review pill.
  refuse = false;
  const approvalsPill = page.getByTestId("pill-approvals");
  await expect(approvalsPill).toHaveText("Review");
  await approvalsPill.click();
  const approvalsPanel = page.getByTestId("approvals-panel");
  await expect(approvalsPanel).toBeVisible();
  await approvalsPanel.getByRole("button", { name: "Request approval" }).click();
  const reviewerField = approvalsPanel.getByLabel("Reviewer email (must already have access)");
  await reviewerField.fill("bob");
  const approvalSuggestions = approvalsPanel.getByTestId("approval-people-suggestions");
  await expect(approvalSuggestions.getByRole("button")).toHaveCount(1);
  await expect(approvalSuggestions).toContainText("Bob <b id='markup'>Example</b>");
  await expect(approvalSuggestions).toContainText(bob);
  await expect(page.locator("#markup")).toHaveCount(0);
  await approvalSuggestions.getByRole("button").click();
  await expect(reviewerField).toHaveValue(bob);
  await approvalsPanel.getByRole("button", { name: "Request sign-off on v1" }).click();
  await expect(approvalsPanel).toContainText("Pending review");
  await expect(approvalsPill).toHaveText("In review");
});

test("10. organisation link: on, a third person opens it with the link but it is not in their library (C6); off, not found", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const title = "Team-wide notes";
  const pub = await agentPublishHtml(request, token, { title, html: "<h1>notes</h1>" });

  const carol = await person("carol");
  await expectClosed(carol.page, pub.item.id, title);

  await page.goto(`/i/${pub.item.id}`);
  let dialog = await openShare(page);
  const link = dialog.getByRole("switch", { name: /Anyone at Nutrient with the link/ });
  await expect(link).not.toBeChecked();
  await dialog.getByText("Anyone at Nutrient with the link").click();
  await expect(link).toBeChecked();
  await expect(dialog.getByTestId("item-link-access")).toContainText("Anyone in your organisation");
  await expect(dialog.getByRole("button", { name: "Role for anyone with the link" })).toContainText("Viewer");
  await dialog.getByRole("button", { name: "Done" }).click();

  await carol.page.goto(`/i/${pub.item.id}`);
  await openItemChrome(carol.page);
  await expect(carol.page.getByTestId("item-title")).toHaveText(title);
  await expect(carol.page.getByTestId("item-role")).toContainText("Viewer");
  await waitForArtifact(carol.page);
  await carol.page.goto("/");
  await expect(carol.page.getByRole("heading", { name: "Library" })).toBeVisible();
  await expect(carol.page.getByText(title)).toHaveCount(0);

  await page.reload();
  dialog = await openShare(page);
  const again = dialog.getByRole("switch", { name: /Anyone at Nutrient with the link/ });
  await expect(again).toBeChecked();
  await dialog.getByText("Anyone at Nutrient with the link").click();
  await expect(again).not.toBeChecked();
  await expect(dialog.getByTestId("item-link-access")).toContainText("Only people with access");
  await dialog.getByRole("button", { name: "Done" }).click();
  const reopened = await openShare(page);
  await expect(reopened.getByTestId("item-link-access")).toContainText("Only people with access");
  await reopened.getByRole("button", { name: "Done" }).click();
  await expectClosed(carol.page, pub.item.id, title);
});

test("delete: the owner deletes in person after a confirmation naming the item; it is gone for everyone", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const title = "Throwaway draft";
  const pub = await agentPublishHtml(request, token, { title, html: "<h1>bye</h1>" });
  // An agent can never delete.
  const agentDelete = await request.delete(`${APP_ORIGIN}/api/cli/items/${pub.item.id}`, {
    headers: token,
  });
  expect(agentDelete.status()).toBe(403);
  const bob = await person("bob");
  await page.goto(`/i/${pub.item.id}`);
  const dialog = await openShare(page);
  await dialog.getByLabel("Add people").fill(bob.email);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByTestId("grant-row")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Done" }).click();

  await page.getByTestId("title-menu-trigger").click();
  await page.getByTestId("title-menu").getByRole("button", { name: "Delete" }).click();
  const confirm = page.getByTestId("confirm-dialog");
  await expect(confirm).toContainText(`Delete “${title}”?`);
  await expect(confirm).toContainText("This cannot be undone");
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  await expect(page.getByText(title)).toHaveCount(0);
  await expectClosed(page, pub.item.id, title);
  await expectClosed(bob.page, pub.item.id, title);
});

test("11. two-tab Share modal: People & Org and External guests with active count badge, and customer restriction", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const working = await agentPublishHtml(request, token, {
    title: "Partner Brief",
    html: "<h1>Partner Brief</h1>",
    data_class: "working",
  });

  // Working item shows both People & Org and External guests tabs.
  await page.goto(`/i/${working.item.id}`);
  await waitForArtifact(page);
  const dialog = await openShare(page);
  await expect(dialog.getByRole("tab", { name: "People & Org" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("tab", { name: "External guests" })).toBeVisible();

  // Switch to External guests, create a guest link with watermark, verify badge increments to (1).
  await dialog.getByRole("tab", { name: "External guests" }).click();
  const guestsSection = dialog.getByTestId("guest-invites-section");
  await expect(guestsSection).toBeVisible();
  await guestsSection.getByLabel("External email").fill("partner@acme.test");
  await guestsSection.getByLabel("Watermark (optional)").fill("Confidential — Acme");
  await guestsSection.getByTestId("create-guest-link").click();

  await expect(guestsSection.getByTestId("created-guest-url")).toBeVisible();
  await expect(dialog.getByRole("tab", { name: "External guests (1)" })).toBeVisible();
  const guestRow = guestsSection.getByTestId("guest-row").filter({ hasText: "partner@acme.test" });
  await expect(guestRow).toBeVisible();
  await expect(guestRow).toContainText("Confidential — Acme");

  // Revoke guest link -> active count badge drops back to bare "External guests".
  await guestRow.getByRole("button", { name: "Revoke partner@acme.test" }).click();
  await expect(dialog.getByRole("tab", { name: "External guests", exact: true })).toBeVisible();
  await expect(guestRow).toContainText("revoked");
  await dialog.getByRole("button", { name: "Done" }).click();

  // Customer data item strictly forbids external guest links (no External guests tab).
  // The e2e hub runs without ALLOW_CUSTOMER_DATA_CLASS, so stub the item metadata response to customer.
  await page.route(`**/api/items/${working.item.id}`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const res = await route.fetch();
    const json = (await res.json()) as { item: Record<string, unknown> };
    await route.fulfill({ response: res, json: { ...json, item: { ...json.item, data_class: "customer" } } });
  });
  await page.reload();
  await waitForArtifact(page);
  const customerDialog = await openShare(page);
  await expect(customerDialog.getByRole("tab", { name: /External guests/ })).toHaveCount(0);
  await expect(customerDialog.getByTestId("guest-disabled-notice")).toBeVisible();
  await customerDialog.getByRole("button", { name: "Done" }).click();
});
