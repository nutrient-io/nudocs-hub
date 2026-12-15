import {
  agentPublishFile,
  agentPublishHtml,
  devSignIn,
  expect,
  PDF_BYTES,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const PAGE = "<!doctype html><title>Searchable</title><h1>Searchable Artifact</h1>";

test("S1. library server search, format filter, and flat collections tag/filter workflow with strict visibility isolation", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  const collectionName = `Board Pack ${alice.split("@")[0]?.slice(-8) ?? Date.now()}`;
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const html = await agentPublishHtml(request, token, {
    title: "Quarterly Launch Playbook",
    html: PAGE,
    message: "executive draft",
  });
  await agentPublishFile(request, token, "pdf", "Annual Security Report", PDF_BYTES);

  // Create a flat collection in the Library UI (auto-selected on create).
  await page.goto("/");
  await expect(page.getByTestId("library-table")).toBeVisible();
  await page.getByTestId("new-collection-button").click();
  await page.getByTestId("new-collection-input").fill(collectionName);
  await page.getByTestId("new-collection-submit").click();
  const chip = page.getByTestId("collection-chip").filter({ hasText: collectionName });
  await expect(chip).toBeVisible();
  await expect(chip).toContainText("0");
  await expect(chip).toHaveAttribute("aria-pressed", "true");

  // Clear collection filter and test server-backed search (both artifacts visible before search).
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("library-row")).toHaveCount(2);
  await page.getByRole("searchbox", { name: "Search library" }).fill("Playbook");
  await expect(page.getByTestId("library-row")).toHaveCount(1);
  await expect(page.getByTestId("library-row").first()).toContainText("Quarterly Launch Playbook");

  // Open the HTML item, open the Title Popover, and assign it to the collection.
  await page.goto(`/i/${html.item.id}`);
  await waitForArtifact(page);
  await page.getByTestId("title-menu-trigger").click();
  await page.getByTestId("edit-collections").click();
  const option = page.getByTestId("collection-option").filter({ hasText: collectionName });
  await option.click();
  // The open picker already contains the name before the assignment has been saved.
  await expect(option).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("edit-collections").click();
  await expect(page.getByTestId("item-collections")).toContainText(collectionName);

  // Back in the Library: collection now shows count 1 and filters directly to the tagged item.
  await page.goto("/");
  const chipAfter = page.getByTestId("collection-chip").filter({ hasText: collectionName });
  await expect(chipAfter).toContainText("1");
  await chipAfter.click();
  await expect(page.getByTestId("library-row")).toHaveCount(1);
  await expect(page.getByTestId("library-row").first()).toContainText("Quarterly Launch Playbook");

  // Another colleague (Bob) sees the collection with count 0 and cannot discover Alice's private item.
  const bob = await person("bob");
  await bob.page.goto("/");
  const bobChip = bob.page.getByTestId("collection-chip").filter({ hasText: collectionName });
  await expect(bobChip).toBeVisible();
  await expect(bobChip).toContainText("0");
  await bob.page.getByRole("searchbox", { name: "Search library" }).fill("Playbook");
  await expect(bob.page.getByTestId("library-row")).toHaveCount(0);
});

test("S2. library scope pills, exception-only data-class badges, sorting, / shortcut, and row copy link", async ({
  page,
  request,
  person,
  context,
  browserName,
}) => {
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const aliceToken = await sessionToken(page);

  const workingItem = await agentPublishHtml(request, aliceToken, {
    title: "Alpha Working Notes",
    html: "<h1>Alpha</h1>",
    data_class: "working",
  });
  const confidentialItem = await agentPublishHtml(request, aliceToken, {
    title: "Zeta Confidential Deck",
    html: "<h1>Zeta</h1>",
    data_class: "confidential",
  });

  // Enable org-link on the confidential item to verify the Org link indicator in the Library.
  await page.goto(`/i/${confidentialItem.item.id}`);
  await waitForArtifact(page);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const shareDialog = page.getByTestId("share-dialog");
  await expect(shareDialog.getByTestId("grants")).toBeVisible();
  await shareDialog.getByText("Anyone at Nutrient with the link").click();
  await expect(shareDialog.getByRole("switch", { name: /Anyone at Nutrient with the link/ })).toBeChecked();
  await shareDialog.getByRole("button", { name: "Done" }).click();

  // Bob publishes a PDF and shares it with Alice so Alice has both Owned and Shared items.
  const bob = await person("bob");
  const bobToken = await sessionToken(bob.page);
  const sharedPdf = await agentPublishFile(request, bobToken, "pdf", "Midday Shared Spec", PDF_BYTES);
  await bob.page.goto(`/i/${sharedPdf.item.id}`);
  await bob.page.getByRole("button", { name: "Share", exact: true }).click();
  const bobShare = bob.page.getByTestId("share-dialog");
  await expect(bobShare.getByTestId("grants")).toBeVisible();
  await bobShare.getByLabel("Add people").fill(alice);
  await bobShare.getByRole("button", { name: "Share", exact: true }).click();
  await expect(bobShare.getByTestId("grant-row").filter({ hasText: alice })).toBeVisible();
  await bobShare.getByRole("button", { name: "Done" }).click();

  await page.goto("/");
  await expect(page.getByTestId("library-row")).toHaveCount(3);

  // Exception-only data-class badges: working has no badge; confidential shows Confidential + Org link.
  const workingRow = page.getByTestId("library-row").filter({ hasText: "Alpha Working Notes" });
  const confidentialRow = page.getByTestId("library-row").filter({ hasText: "Zeta Confidential Deck" });
  const sharedRow = page.getByTestId("library-row").filter({ hasText: "Midday Shared Spec" });
  await expect(workingRow.getByTestId("data-class-badge")).toHaveCount(0);
  await expect(confidentialRow.getByTestId("data-class-badge")).toHaveText("Confidential");
  await expect(confidentialRow.getByTestId("org-link-indicator")).toBeVisible();

  // Quieter owner/role scan: own items show "You" + plain Owner; shared items show owner + role badge.
  await expect(workingRow.getByTestId("owner-cell")).toHaveText("You");
  await expect(workingRow.getByTestId("role-badge")).toHaveCount(0);
  await expect(sharedRow.getByTestId("owner-cell")).not.toHaveText("You");
  await expect(sharedRow.getByTestId("role-badge")).toBeVisible();

  // Relative timestamp renders with ISO dateTime and exact tooltip title.
  const timeEl = workingRow.locator("time");
  await expect(timeEl).toHaveText("just now");
  await expect(timeEl).toHaveAttribute("dateTime", /.+/);
  await expect(timeEl).toHaveAttribute("title", /.+/);

  // Scope filter pills: Owned by me vs Shared with me + filter summary + Clear filters.
  const scopeBar = page.getByTestId("scope-filter");
  await scopeBar.getByRole("button", { name: "Owned by me" }).click();
  await expect(page.getByTestId("library-row")).toHaveCount(2);
  await expect(page.getByTestId("filter-summary")).toContainText("Showing 2 items");

  await scopeBar.getByRole("button", { name: "Shared with me" }).click();
  await expect(page.getByTestId("library-row")).toHaveCount(1);
  await expect(page.getByTestId("library-row").first()).toContainText("Midday Shared Spec");

  await page.getByTestId("clear-filters").click();
  await expect(page.getByTestId("library-row")).toHaveCount(3);
  await expect(page.getByTestId("filter-summary")).toHaveCount(0);

  // Column sorting on Title (asc then desc) updates aria-sort and row order.
  const titleHeader = page.locator("th", { has: page.getByTestId("sort-title") });
  await expect(page.locator("th", { has: page.getByTestId("sort-updated") })).toHaveAttribute(
    "aria-sort",
    "descending",
  );
  await page.getByTestId("sort-title").click();
  await expect(titleHeader).toHaveAttribute("aria-sort", "ascending");
  await expect(page.getByTestId("library-row").first()).toContainText("Alpha Working Notes");
  await expect(page.getByTestId("library-row").last()).toContainText("Zeta Confidential Deck");

  await page.getByTestId("sort-title").click();
  await expect(titleHeader).toHaveAttribute("aria-sort", "descending");
  await expect(page.getByTestId("library-row").first()).toContainText("Zeta Confidential Deck");

  // Hover quick action Copy link copies the item URL and shows inline Copied confirmation.
  await workingRow.hover();
  const copyBtn = workingRow.getByTestId("row-copy-link");
  await copyBtn.click();
  await expect(copyBtn).toContainText("Copied");
  if (browserName === "chromium") {
    const copiedText = await page.evaluate(() => navigator.clipboard.readText());
    expect(copiedText).toMatch(new RegExp(`/i/${workingItem.item.id}$`));
  }

  // `/` shortcut focuses the Library search box.
  await page.locator("h1").click();
  await page.keyboard.press("/");
  const searchBox = page.getByRole("searchbox", { name: "Search library" });
  await expect(searchBox).toBeFocused();
});

test("S3. empty collections row collapses until user clicks + New collection", async ({ page }) => {
  const alice = uniqueEmail("alice-empty-col");
  await devSignIn(page, alice);

  // Stub an empty collections list so this stays deterministic even when earlier specs created collections.
  await page.route("**/api/collections", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ collections: [] }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/");
  await expect(page.getByTestId("scope-filter")).toBeVisible();
  await expect(page.getByTestId("collections-bar")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "All collections" })).toHaveCount(0);

  // Clicking + New collection expands the collections row with the inline input focused.
  await page.getByTestId("new-collection-button").click();
  await expect(page.getByTestId("collections-bar")).toBeVisible();
  await expect(page.getByTestId("new-collection-input")).toBeFocused();

  // Pressing Escape cancels creation and collapses the empty collections row again.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("collections-bar")).toHaveCount(0);
  await expect(page.getByTestId("new-collection-button")).toBeVisible();
});
