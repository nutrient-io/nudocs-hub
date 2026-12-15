import { devSignIn, expect, test, uniqueEmail } from "./fixtures";

test("leads with AI one-link setup and keeps CLI instructions truthful and collapsible", async ({
  page,
  request,
}) => {
  // Public setup guide is readable by AI harnesses without authentication and reflects live org policy.
  const guideRes = await request.get("/api/public/setup.md");
  expect(guideRes.status()).toBe(200);
  expect(guideRes.headers()["content-type"]).toContain("text/markdown");
  expect(guideRes.headers()["cache-control"]).toContain("no-store");
  const guideText = await guideRes.text();
  expect(guideText).toContain("Claude Cowork");
  expect(guideText).toContain("ChatGPT Work");
  expect(guideText).toContain("/mcp");
  // Default dev Hub runs with agent_tokens=false, so setup.md truthfully directs admins to /settings/features.
  expect(guideText).toContain("/settings/features");

  await devSignIn(page, uniqueEmail("cli"));
  await page.goto("/getting-started");

  // Non-technical AI setup hero card appears first and reflects disabled agent_tokens policy.
  const quickSetup = page.getByRole("region", { name: "Set up with your AI" });
  await expect(quickSetup).toBeVisible();
  await expect(quickSetup.getByTestId("agent-tokens-disabled-notice")).toBeVisible();
  await expect(quickSetup.locator('a[href="/settings/features"]')).toBeVisible();
  await expect(quickSetup.getByRole("link", { name: "Open guide" })).toHaveAttribute(
    "href",
    "/api/public/setup.md",
  );

  // App-by-app tabs default to Claude Cowork and switch cleanly across all 4 apps without directing into a 403.
  const byApp = page.getByRole("region", { name: "Connect by app" });
  const mcpTabs = byApp.getByTestId("mcp-client-tabs");
  await expect(mcpTabs.getByRole("button", { name: "Claude Cowork" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(byApp.locator('a[href="/settings/features"]')).toBeVisible();

  for (const label of ["ChatGPT Work", "Claude Code", "Cursor / JSON"]) {
    await mcpTabs.getByRole("button", { name: label }).click();
    await expect(mcpTabs.getByRole("button", { name: label })).toHaveAttribute("aria-pressed", "true");
    await expect(byApp).toContainText(label);
    await expect(byApp.locator('a[href="/settings/features"]')).toBeVisible();
  }

  // Developer CLI section stays collapsed by default, then expands with source-build instructions
  // (omitting dead 404 release links AND omitting blocked nhub login while agent_tokens is off).
  const cliRegion = page.getByRole("region", { name: "Command-line tool (for developers)" });
  const cliPre = cliRegion.locator("pre").first();
  await expect(cliPre).toBeHidden();
  await cliRegion.locator("summary", { hasText: "Command-line tool (for developers)" }).click();
  await expect(cliPre).toBeVisible();
  await expect(cliPre).toContainText("go build -o");
  await expect(cliPre).not.toContainText("login --url");
  await expect(cliRegion.locator('a[href^="/api/public/release-cli/"]')).toHaveCount(0);
  await expect(cliRegion.getByRole("button", { name: "Copy" })).toBeVisible();
});

test("fetches hosted CLI inventory and switches OS and architecture from macOS to Windows when enabled", async ({
  page,
}) => {
  const darwinArmSha = "a".repeat(64);
  const windowsX64Sha = "e".repeat(64);
  const windowsArmSha = "f".repeat(64);
  let inventoryRequests = 0;

  await page.route("**/api/config", async (route) => {
    const res = await route.fetch();
    const cfg = (await res.json()) as Record<string, unknown>;
    const features = (cfg.features ?? {}) as Record<string, unknown>;
    await route.fulfill({
      response: res,
      json: {
        ...cfg,
        cli_downloads_hosted: true,
        mcp_available: true,
        cli_available: true,
        features: { ...features, agent_tokens: true },
      },
    });
  });

  await page.route("**/api/public/release-cli/latest.json?mode=interactive", async (route) => {
    inventoryRequests++;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        version: "2.14.0",
        assets: {
          "darwin-arm64": "nudocs-hub-darwin-arm64",
          "darwin-amd64": "nudocs-hub-darwin-amd64",
          "linux-amd64": "nudocs-hub-linux-amd64",
          "linux-arm64": "nudocs-hub-linux-arm64",
          "windows-amd64": "nudocs-hub-windows-amd64.exe",
          "windows-arm64": "nudocs-hub-windows-arm64.exe",
        },
        checksums: {
          "darwin-arm64": darwinArmSha,
          "darwin-amd64": "b".repeat(64),
          "linux-amd64": "c".repeat(64),
          "linux-arm64": "d".repeat(64),
          "windows-amd64": windowsX64Sha,
          "windows-arm64": windowsArmSha,
        },
        installer_ready: true,
      }),
    });
  });

  await devSignIn(page, uniqueEmail("cli-hosted"));
  await page.goto("/getting-started");

  const expectedOrigin = new URL(page.url()).origin;
  const quickSetup = page.getByRole("region", { name: "Set up with your AI" });
  await expect(quickSetup).toBeVisible();
  await expect(quickSetup.getByTestId("agent-tokens-disabled-notice")).toHaveCount(0);

  const cliRegion = page.getByRole("region", { name: "Command-line tool (for developers)" });
  await cliRegion.locator("summary", { hasText: "Command-line tool (for developers)" }).click();
  await expect.poll(() => inventoryRequests).toBeGreaterThan(0);

  const manualSummary = cliRegion.locator("summary", { hasText: "Manual download" });
  await expect(manualSummary).toBeVisible();
  await manualSummary.click();

  // Select macOS -> Apple silicon and verify versioned asset link, digest, and login origin.
  await cliRegion.getByLabel("Operating system").selectOption("darwin");
  await cliRegion.getByLabel("macOS processor").selectOption("arm64");
  await expect(cliRegion.getByRole("link", { name: "Download for macOS (Apple silicon)" })).toHaveAttribute(
    "href",
    "/api/public/release-cli/v/2.14.0/nudocs-hub-darwin-arm64",
  );
  const macCode = cliRegion.locator("pre").last();
  await expect(macCode).toContainText(darwinArmSha);
  await expect(macCode).toContainText(`login --url '${expectedOrigin}'`);

  // Switch from macOS to Windows -> x64 and verify updated asset URL, PowerShell digest, and login origin.
  await cliRegion.getByLabel("Operating system").selectOption("windows");
  await cliRegion.getByLabel("Windows processor").selectOption("amd64");
  await expect(cliRegion.getByRole("link", { name: "Download for Windows (x64)" })).toHaveAttribute(
    "href",
    "/api/public/release-cli/v/2.14.0/nudocs-hub-windows-amd64.exe",
  );
  const winCode = cliRegion.locator("pre").last();
  await expect(winCode).toContainText(windowsX64Sha.toUpperCase());
  await expect(winCode).toContainText(`login --url '${expectedOrigin}'`);

  // Switch Windows architecture to ARM64 and verify the versioned ARM64 binary and digest update too.
  await cliRegion.getByLabel("Windows processor").selectOption("arm64");
  await expect(cliRegion.getByRole("link", { name: "Download for Windows (ARM64)" })).toHaveAttribute(
    "href",
    "/api/public/release-cli/v/2.14.0/nudocs-hub-windows-arm64.exe",
  );
  await expect(winCode).toContainText(windowsArmSha.toUpperCase());
});
