import { devSignIn, expect, openCommentsPanel, test, uniqueEmail, waitForArtifact } from "./fixtures";

const examples = {
  marketing: "Campaign recap",
  project: "Release readiness",
  approval: "Subscription request",
  extraction: "Invoice reconciliation",
  sales: "Pipeline review",
  onboarding: "First week checklist",
};

test("empty owned view permits one retry and prevents duplicate copies", async ({ page }) => {
  await devSignIn(page, uniqueEmail("retry"));
  await page.goto("/");
  await page.getByRole("button", { name: "Owned by me" }).click();
  const picker = page.getByTestId("start-template-marketing");
  await expect(picker).toBeVisible();
  await page.getByRole("searchbox").fill("no matching reports");
  await expect(picker).toHaveCount(0);
  await page.getByRole("searchbox").fill("");
  await expect(picker).toBeVisible();

  let attempts = 0;
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/items", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (++attempts === 1)
      return route.fulfill({ status: 400, json: { error: { code: "invalid", message: "Try again" } } });
    await wait;
    await route.continue();
  });
  await picker.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "Could not create" })).toBeVisible();
  await expect(picker).toBeEnabled();
  try {
    await picker.evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    await expect(page.getByTestId("start-template-project")).toBeDisabled();
  } finally {
    release();
  }
  await waitForArtifact(page);
  await page.goto("/");
  await expect(page.getByTestId("library-row")).toHaveCount(1);
  expect(attempts).toBe(2);
});

for (const [slug, title] of Object.entries(examples)) {
  test(`first open creates a private, reviewable ${slug} report`, async ({ page, person }) => {
    if (slug === "onboarding") await page.setViewportSize({ width: 390, height: 844 });
    await devSignIn(page, uniqueEmail("starter"));
    await page.goto("/");
    await expect(page.getByTestId("welcome-starter-link")).toBeVisible();
    await expect(page.getByTestId(/^start-template-/)).toHaveCount(6);
    await expect(page.getByTestId("library-row")).toHaveCount(0);
    await page.getByTestId(`start-template-${slug}`).click();
    await expect(page).toHaveURL(/\/i\/[^/?#]+$/);
    const url = page.url();
    const report = await waitForArtifact(page);
    await expect(report.getByRole("heading", { level: 1 })).toHaveText(title);

    if (slug === "marketing") {
      const panel = await openCommentsPanel(page);
      await panel.getByLabel("New comment on version 1").fill("Which visits were counted?");
      await panel.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(panel.getByTestId("thread-version")).toHaveText("On version 1");
      await page.reload();
      await expect((await openCommentsPanel(page)).getByTestId("comment-body")).toHaveText(
        "Which visits were counted?",
      );
      const other = await person("other");
      await other.page.goto(url);
      await expect(other.page.getByTestId("not-found")).toBeVisible();
    }

    await page.goto("/");
    await expect(page.getByTestId("library-row")).toHaveCount(1);
    await expect(page.getByTestId(/^start-template-/)).toHaveCount(0);
  });
}
