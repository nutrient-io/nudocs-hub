import { APP_ORIGIN } from "./env";
import {
  agentAddVersion,
  agentPublishHtml,
  devSignIn,
  expect,
  innerLocator,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

for (const width of [1280, 375]) {
  test(`prior approver opens the exact update and manages alerts at ${width}px`, async ({
    page,
    request,
    person,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 812 });
    const reviewer = uniqueEmail("reviewer");
    await devSignIn(page, reviewer);
    const owner = await person("publisher");
    const token = await sessionToken(owner.page);
    const { item } = await agentPublishHtml(request, token, {
      title: "Product brief",
      html: "<!doctype html><h1>Original</h1>",
    });
    const update = (message: string) =>
      agentAddVersion(request, token, item.id, `<!doctype html><h1>${message}</h1>`, message);
    await shareWith(owner.page, item.id, [{ email: reviewer, role: "viewer" }]);
    const url = `/api/items/${item.id}/approvals`;
    const headers = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };
    const assignment = await owner.page.request.post(url, { headers, data: { email: reviewer } });
    expect(assignment.status()).toBe(201);
    const { approval } = await assignment.json();
    const signed = await page.request.post(`${url}/${approval.id}/decide`, {
      headers,
      data: { decision: "approved" },
    });
    expect(signed.status()).toBe(200);
    const second = await update("Revised dates");
    await update("Updated budget");

    await page.goto("/?scope=review");
    const notices = page.getByTestId("version-alert");
    await expect(notices).toHaveCount(2);
    await expect(notices.first()).toContainText("Updated budget");
    await expect(notices.last()).toContainText("Your approval of v1 does not carry over to v2.");
    await expect(page.getByTestId("dashboard-approval-badge")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.E2E_SCREENS_DIR) {
      await page.screenshot({
        path: `${process.env.E2E_SCREENS_DIR}/alerts-${width}-${testInfo.project.name}.png`,
      });
    }
    const link = page.getByRole("link", { name: "Open v2" });
    await expect(link).toHaveAttribute("href", `/i/${item.id}?v=${second.version.id}`);
    await link.click();
    await waitForArtifact(page);
    await expect(innerLocator(page).locator("h1")).toHaveText("Revised dates");
    await expect(page.getByTestId("version-banner")).toContainText("You are viewing version 2 of 3");

    await page.goBack();
    await page.getByRole("button", { name: "Dismiss v2 alert" }).click();
    await expect(notices).toHaveCount(1);
    await expect(notices).toContainText("Updated budget");
    const mute = page.getByRole("button", { name: "Mute version alerts", exact: true });
    await mute.click();
    await expect(page.getByText("You're all caught up")).toBeVisible();
    await update("Muted update");
    await page.reload();
    await expect(page.getByText("You're all caught up")).toBeVisible();
    await page.goto(`/i/${item.id}`);
    await waitForArtifact(page);
    await page.getByTestId("pill-approvals").click();
    await page.getByRole("button", { name: "Unmute version alerts" }).click();
    await expect(mute).toBeEnabled();
    await update("New milestones");
    await page.goto("/?scope=review");
    await expect(notices).toHaveCount(1);
    await expect(notices).toContainText("New milestones");

    // Access changes while still in the Library must be respected on entering the inbox again.
    if (width === 375) await page.getByTestId("lib-sidebar-toggle").click();
    await page.getByTestId("scope-filter").getByRole("button", { name: "All", exact: true }).click();
    await expect(page.getByTestId("library-row").filter({ hasText: "Product brief" })).toBeVisible();
    const revoke = await owner.page.request.post(`/api/items/${item.id}/share`, {
      headers,
      data: { remove_people: [reviewer] },
    });
    expect(revoke.status()).toBe(200);
    if (width === 375) await page.getByTestId("lib-sidebar-toggle").click();
    await page.getByTestId("nav-needs-review").click();
    await expect(page.getByText("You're all caught up")).toBeVisible();
    await expect(notices).toHaveCount(0);
  });
}
