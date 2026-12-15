import { devSignIn, expect, localPart, test, uniqueEmail } from "./fixtures";

test("1. sign in through the form; the header shows the person; a disallowed address shows the error", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in to NuDocs Hub" })).toBeVisible();

  // A refused address: the API's own message, and still signed out.
  await page.getByLabel("Email").fill("mallory@example.com");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByTestId("sign-in-error")).toContainText("email must be an address at nutrient.io");
  await expect(page.getByTestId("signed-in-as")).toHaveCount(0);
  expect((await page.context().cookies()).filter((c) => c.name === "ah_dev_user")).toEqual([]);

  // An allowed one.
  const alice = uniqueEmail("alice");
  await page.getByLabel("Email").fill(alice);
  await page.getByRole("button", { name: "Sign in" }).click();
  const account = page.getByRole("button", { name: "Account", exact: true });
  await expect(account).toBeVisible();
  await expect(page.getByRole("button", { name: "Agent tokens" })).toHaveCount(0);
  await account.focus();
  await page.keyboard.press("Enter");
  const who = page.getByTestId("signed-in-as");
  await expect(who).toContainText(alice);
  await expect(who).toContainText(localPart(alice));
  await expect(page.getByTestId("local-eval-badge")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(who).toHaveCount(0);
  await expect(account).toBeFocused();
  await account.click();
  await expect(who).toBeVisible();
  await expect(page.getByTestId("app-version")).toHaveText("dev");

  // In dev/OIDC with issuance disabled, the Agent tokens button is exposed so owners can inspect
  // and revoke existing tokens; clicking it navigates to /settings/tokens with the disabled notice.
  const agentTokensButton = page.getByRole("button", { name: "Agent tokens" });
  await expect(agentTokensButton).toBeVisible();
  await agentTokensButton.click();
  await expect(page).toHaveURL(/\/settings\/tokens$/);
  await expect(page.getByTestId("tokens-page")).toBeVisible();
  await expect(page.getByText("Agent token issuance is disabled")).toBeVisible();
  await expect(page.getByTestId("create-token-submit")).toHaveCount(0);

  await page.goto("/");
  await expect(account).toBeVisible();
  await account.click();
  await expect(who).toBeVisible();

  // Runtime version metadata is exposed on /healthz and /api/config.
  const health = (await (await page.request.get("/healthz")).json()) as {
    ok: boolean;
    version: string;
    git_sha: string;
  };
  expect(health).toEqual({ ok: true, version: "0.0.0-dev", git_sha: "dev" });
  const cfg = (await (await page.request.get("/api/config")).json()) as {
    version: string;
    git_sha: string;
  };
  expect(cfg.version).toBe("0.0.0-dev");
  expect(cfg.git_sha).toBe("dev");

  // Theme switcher toggles Light / Dark / System and persists across reload.
  const switcher = page.getByTestId("theme-switcher");
  await expect(switcher.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "true");
  await switcher.getByRole("button", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.mouse.click(12, 150);
  await expect(who).toHaveCount(0);

  // The session and theme preference survive a reload; signing out returns to the form.
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await account.click();
  await expect(page.getByTestId("signed-in-as")).toContainText(alice);
  await page.getByTestId("theme-switcher").getByRole("button", { name: "System" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to NuDocs Hub" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign in to NuDocs Hub" })).toBeVisible();
});

test("hides the Agent tokens button in the Account menu under Cloudflare Access auth", async ({ page }) => {
  await devSignIn(page, uniqueEmail("cf-menu"));
  await page.route("**/api/config", async (route) => {
    const res = await route.fetch();
    const cfg = (await res.json()) as Record<string, unknown>;
    await route.fulfill({
      response: res,
      json: { ...cfg, auth_mode: "cloudflare-access" },
    });
  });

  await page.goto("/");
  const account = page.getByRole("button", { name: "Account", exact: true });
  await expect(account).toBeVisible();
  await account.click();
  await expect(page.getByTestId("signed-in-as")).toBeVisible();
  await expect(page.getByRole("button", { name: "Agent tokens" })).toHaveCount(0);
  await expect(page.getByTestId("account-agent-tokens")).toHaveCount(0);
  await expect(page.getByTestId("local-eval-badge")).toHaveCount(0);
});

test("2. AccountMenu footer formats SemVer release version and commit SHA from /api/config", async ({
  page,
}) => {
  await page.route("**/api/config", async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as Record<string, unknown>;
    await route.fulfill({
      response: res,
      json: { ...json, version: "0.1.0", git_sha: "abc1234" },
    });
  });

  await page.goto("/");
  await page.getByLabel("Email").fill(uniqueEmail("semver"));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await expect(page.getByTestId("app-version")).toHaveText("v0.1.0 (abc1234)");
});
