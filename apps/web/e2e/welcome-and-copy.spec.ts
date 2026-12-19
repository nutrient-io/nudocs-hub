import { agentPublishHtml, devSignIn, expect, sessionToken, test, uniqueEmail } from "./fixtures";

test("empty library links to the read-only interactive Welcome artifact and never exposes manual file upload", async ({
  page,
  watch,
}) => {
  await devSignIn(page, uniqueEmail("welcome"));
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Start with a template" })).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);

  const starter = page.getByTestId("welcome-starter-link");
  await expect(starter).toBeVisible();
  await expect(starter).toContainText("Welcome to NuDocs Hub");
  await expect(starter).toContainText("Read-only");
  await expect(starter).toHaveAttribute("href", "/welcome");

  await starter.click();
  await expect(page).toHaveURL(/\/welcome$/);
  await expect(page.getByRole("heading", { name: "Welcome to NuDocs Hub" })).toBeVisible();
  await expect(page.getByTestId("welcome-readonly-badge")).toContainText("Read-only");

  // Direct reload of /welcome is served cleanly by the hub SPA routes under strict CSP.
  await page.reload();
  await expect(page.getByTestId("welcome-page")).toBeVisible();
  await expect(page.getByTestId("welcome-milestone-row")).toHaveCount(3);

  // Interactive local filtering & checklist state work without any server writes.
  await page.getByRole("button", { name: "In review", exact: true }).click();
  await expect(page.getByTestId("welcome-milestone-row")).toHaveCount(1);
  await page.getByRole("button", { name: "All", exact: true }).click();
  await expect(page.getByTestId("welcome-milestone-row")).toHaveCount(3);

  const firstCheckbox = page.getByTestId("welcome-milestone-row").first().locator('input[type="checkbox"]');
  await expect(firstCheckbox).toBeChecked();
  await firstCheckbox.uncheck();
  await expect(firstCheckbox).not.toBeChecked();

  // Review comments tab reachable via ArrowRight keyboard navigation (roving tabIndex).
  const reportTab = page.getByRole("tab", { name: "Interactive report" });
  const commentsTab = page.getByRole("tab", { name: "Review comments" });
  await expect(reportTab).toHaveAttribute("tabindex", "0");
  await expect(commentsTab).toHaveAttribute("tabindex", "-1");
  await reportTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(commentsTab).toBeFocused();
  await expect(commentsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("welcome-thread-card")).toHaveCount(1);
  await page.getByLabel("Show resolved").check();
  await expect(page.getByTestId("welcome-thread-card")).toHaveCount(2);

  // Private by default tab reachable via ArrowRight from the comments tab.
  await commentsTab.press("ArrowRight");
  await expect(page.getByTestId("welcome-panel-sharing")).toContainText("no manual uploads");
  await expect(page.getByTestId("welcome-panel-sharing")).toContainText("unless you ask your AI to share");

  // CTA navigates cleanly to /getting-started.
  await page.getByTestId("welcome-connect-link").click();
  await expect(page).toHaveURL(/\/getting-started$/);
  await expect(page.getByRole("heading", { name: "Getting started", exact: true })).toBeVisible();

  expect(watch.problems).toEqual([]);
});

test("404 screen uses identical softened copy for missing and unshared items (zero-existence-leak parity)", async ({
  page,
  request,
  person,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const token = await sessionToken(page);
  const privateItem = await agentPublishHtml(request, token, {
    title: "Private strategy doc",
    html: "<h1>Secret</h1>",
  });

  const bob = await person("other");
  await bob.page.goto("/i/itm_00000000-0000-0000-0000-000000000000");
  await expect(bob.page.getByTestId("not-found")).toBeVisible();
  const missingText = await bob.page.getByTestId("not-found").textContent();
  expect(missingText).toContain("This item isn’t available");

  await bob.page.goto(`/i/${privateItem.item.id}`);
  await expect(bob.page.getByTestId("not-found")).toBeVisible();
  const unsharedText = await bob.page.getByTestId("not-found").textContent();
  expect(unsharedText).toBe(missingText);
});
