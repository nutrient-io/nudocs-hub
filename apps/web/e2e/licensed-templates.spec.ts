import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { OIDC_HUB_PORT } from "./env";
import { waitForArtifact } from "./fixtures";
import { startHubProcess } from "./hubProcess";

test("a verified bundle imports privately, even after a retry, and revocation keeps the copy", async ({
  page,
  browser,
  browserName,
}, info) => {
  const folder = mkdtempSync(join(tmpdir(), "hub-delivery-"));
  const path = join(folder, "deliveries.json");
  const write = (deliveries: unknown[]) =>
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, mode: "sandbox", deliveries }), { mode: 0o600 });
  write([]);
  const origin = `http://hub.localhost:${OIDC_HUB_PORT}`;
  const catalog = join(folder, "free.json");
  const example = new URL("../../../examples/community/decision-check/", import.meta.url);
  writeFileSync(
    catalog,
    JSON.stringify({
      schemaVersion: 1,
      templates: [
        {
          manifest: JSON.parse(readFileSync(new URL("manifest.json", example), "utf8")),
          html: readFileSync(new URL("template.html", example), "utf8"),
          tryIt: "Try the free example.",
        },
      ],
    }),
  );
  const hub = await startHubProcess({
    port: OIDC_HUB_PORT,
    env: { TEMPLATE_DELIVERIES_PATH: path, TEMPLATE_CATALOG_PATH: catalog },
  });
  const visitor = await browser.newPage();
  const login = async (p: Page, name: string) => {
    const r = await p.request.post(`${origin}/api/dev/session`, {
      headers: { Origin: origin, "X-Hub-Request": "1" },
      data: { email: `${name}@nutrient.io` },
    });
    expect(r.status()).toBe(200);
    await p.goto(origin);
    return (await (await p.request.get(`${origin}/api/me`)).json()).user.id;
  };
  const launch = async (p: Page) => p.getByRole("button", { name: "Templates", exact: true }).click();
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const part = (id: string, title: string) => {
    const html = `<!doctype html><html lang="en"><title>${title}</title><h1>${title}</h1><p>Private sample for a test buyer.</p></html>`;
    return { id, title, html, sha256: digest(html), version: "1.0.0" };
  };
  try {
    const buyerId = await login(page, "test-owner");
    await login(visitor, "another-person");
    const planner = part("planner", "Workshop planner");
    const order = {
      orderId: "test-1",
      offerId: "studio-kit",
      sellerId: "example-studio",
      buyerId,
      licenseId: "individual",
      version: "1.0.0",
      reviewDigest: digest("approved test release"),
      status: "delivered",
      files: [planner, part("staff", "Staff schedule")],
    };
    write([order]);
    await launch(visitor);
    await expect(visitor.getByText("No active deliveries for this account.")).toBeVisible();
    await expect(visitor.getByText(planner.title)).toHaveCount(0);
    await launch(page);
    const dialog = page.getByTestId("template-dialog");
    const create = page.getByRole("button", { name: "Import Workshop planner privately" });
    await expect(create).toBeVisible();
    await expect(page.getByRole("button", { name: "Import Staff schedule privately" })).toBeVisible();
    const free = page.getByRole("button", { name: "Create private copy", exact: true });
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      "**/api/template-copies",
      async (route) => {
        await hold;
        await route.fulfill({
          status: 409,
          json: { error: { code: "conflict", message: "Choose a current version." } },
        });
      },
      { times: 1 },
    );
    try {
      await free.click();
      await expect(free).toBeDisabled();
      await expect(create).toBeDisabled({ timeout: 1500 });
    } finally {
      release();
    }
    await expect(free).toBeEnabled();
    await expect(create).toBeEnabled();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await launch(page);
    await expect(create).toBeVisible();
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 850 });
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      const file = `licensed-${width}-${browserName}.png`;
      await page.screenshot({
        path: process.env.TEMPLATE_TEST_OUTPUT
          ? join(process.env.TEMPLATE_TEST_OUTPUT, file)
          : info.outputPath(file),
      });
    }
    write([{ ...order, files: [planner, { ...order.files[1], html: "Mismatched file" }] }]);
    await create.click();
    await expect(page.getByText(/Couldn’t confirm this import/)).toBeVisible();
    expect((await (await page.request.get(`${origin}/api/items`)).json()).items).toHaveLength(0);
    write([order]);
    await page.getByRole("button", { name: "Refresh deliveries" }).click();
    await create.click();
    await expect(page).toHaveURL(/\/i\/[^/?#]+$/);
    const url = page.url();
    const item = `${origin}/api/items/${url.split("/").at(-1)}`;
    const frame = await waitForArtifact(page);
    await expect(frame.getByRole("heading", { name: planner.title })).toBeVisible();
    expect((await visitor.request.get(item)).ok()).toBe(false);
    expect((await (await page.request.get(`${item}/versions`)).json()).versions[0].sha256).toBe(
      planner.sha256,
    );
    await page.goto(origin);
    await launch(page);
    await expect(create).toBeVisible();
    write([]);
    await create.click();
    await expect(page.getByText("No active deliveries for this account.")).toBeVisible();
    expect((await (await page.request.get(`${origin}/api/items`)).json()).items).toHaveLength(1);
    await page.goto(url);
    await expect((await waitForArtifact(page)).getByRole("heading", { name: planner.title })).toBeVisible();
  } finally {
    await visitor.close();
    await hub.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});
