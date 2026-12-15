import { APP_ORIGIN } from "./env";
import { agentPublishHtml, devSignIn, expect, sessionToken, test, uniqueEmail } from "./fixtures";

const FAKE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("T1. Library defaults to List view, toggles & persists Grid view, renders cached cover previews, and falls back gracefully without cover storms", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice-thumbs");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const cachedPub = await agentPublishHtml(request, token, {
    title: "Cached Cover Deck",
    html: "<!doctype html><h1>Cached Cover</h1>",
  });
  const uncachedPub = await agentPublishHtml(request, token, {
    title: "Uncached Plain Report",
    html: "<!doctype html><h1>Uncached Report</h1>",
  });
  const missingCoverPub = await agentPublishHtml(request, token, {
    title: "Stale Cover Fallback",
    html: "<!doctype html><h1>Fallback Test</h1>",
  });

  const coverRequests: string[] = [];

  // Intercept GET /api/items to set deterministic has_cover flags (matching a hub with one ready cover,
  // one uncached item, and one item whose cover returns 204 to prove graceful fallback).
  await page.route("**/api/items?*", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as {
      items: Array<{ id: string; has_cover?: boolean; [k: string]: unknown }>;
      next_cursor: string | null;
    };
    body.items = body.items.map((item) => {
      if (item.id === cachedPub.item.id || item.id === missingCoverPub.item.id) {
        return { ...item, has_cover: true };
      }
      return { ...item, has_cover: false };
    });
    await route.fulfill({
      status: res.status(),
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });

  // Intercept /cover requests to record every network call and serve PNG for cachedPub vs 204 for missingCoverPub.
  await page.route("**/api/items/*/versions/*/cover*", async (route) => {
    const url = route.request().url();
    coverRequests.push(url);
    if (url.includes(`/api/items/${cachedPub.item.id}/`)) {
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        headers: { "Cache-Control": "no-store" },
        body: FAKE_PNG,
      });
      return;
    }
    await route.fulfill({
      status: 204,
      headers: { "Cache-Control": "private, max-age=30" },
    });
  });

  // Default view is List so existing table ergonomics stay intact.
  await page.goto("/");
  await expect(page.getByTestId("library-table")).toBeVisible();
  await expect(page.getByTestId("library-view-list")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("library-view-grid")).toHaveAttribute("aria-pressed", "false");

  // In List view, the item with a cached cover renders a subtle mini-thumbnail; the uncached item does not.
  const cachedRow = page.getByTestId("library-row").filter({ hasText: "Cached Cover Deck" });
  const uncachedRow = page.getByTestId("library-row").filter({ hasText: "Uncached Plain Report" });
  const staleRow = page.getByTestId("library-row").filter({ hasText: "Stale Cover Fallback" });

  await expect(cachedRow.getByTestId("library-row-thumb")).toBeVisible();
  await expect(cachedRow.getByTestId("library-row-thumb")).toHaveAttribute(
    "src",
    `/api/items/${cachedPub.item.id}/versions/${cachedPub.version.id}/cover?cached=1`,
  );
  await expect
    .poll(async () =>
      cachedRow.getByTestId("library-row-thumb").evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBeGreaterThan(0);

  await expect(uncachedRow.getByTestId("library-row-thumb")).toHaveCount(0);
  // Stale cover returned 204 -> mini-thumbnail hides cleanly with zero broken image icon.
  await expect(staleRow.getByTestId("library-row-thumb")).toHaveCount(0);

  // Zero /cover network requests were made for the uncached item!
  expect(coverRequests.some((u) => u.includes(uncachedPub.item.id))).toBe(false);
  expect(coverRequests.every((u) => u.includes("cached=1"))).toBe(true);

  // Switch to Grid view -> renders cards and persists in localStorage across reload.
  await page.getByTestId("library-view-grid").click();
  await expect(page.getByTestId("library-grid")).toBeVisible();
  await expect(page.getByTestId("library-table")).toHaveCount(0);
  await expect(page.getByTestId("library-view-grid")).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  await expect(page.getByTestId("library-grid")).toBeVisible();
  await expect(page.getByTestId("library-view-grid")).toHaveAttribute("aria-pressed", "true");

  const cachedCard = page.getByTestId("library-card").filter({ hasText: "Cached Cover Deck" });
  const uncachedCard = page.getByTestId("library-card").filter({ hasText: "Uncached Plain Report" });
  const staleCard = page.getByTestId("library-card").filter({ hasText: "Stale Cover Fallback" });

  // Cached card renders loaded cover image; uncached and 204-fallback cards render crisp HTML fallback.
  await expect(cachedCard.getByTestId("library-cover-img")).toBeVisible();
  await expect
    .poll(async () =>
      cachedCard.getByTestId("library-cover-img").evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBeGreaterThan(0);

  await expect(uncachedCard.getByTestId("library-cover-img")).toHaveCount(0);
  await expect(uncachedCard.getByTestId("library-cover-fallback")).toBeVisible();
  await expect(uncachedCard.getByTestId("library-cover-fallback")).toHaveAttribute("data-kind", "html");
  await expect(uncachedCard.getByTestId("library-cover-fallback")).toContainText("HTML");

  // 204 response triggers clean fallback to crisp format icon.
  await expect(staleCard.getByTestId("library-cover-img")).toHaveCount(0);
  await expect(staleCard.getByTestId("library-cover-fallback")).toBeVisible();

  // Still zero /cover requests for the uncached item!
  expect(coverRequests.some((u) => u.includes(uncachedPub.item.id))).toBe(false);

  // Live non-mocked check: direct ?cached=1 request against real hub returns 204 without billing.
  const directMiss = await page.request.get(
    `${APP_ORIGIN}/api/items/${uncachedPub.item.id}/versions/${uncachedPub.version.id}/cover?cached=1`,
  );
  expect(directMiss.status()).toBe(204);
  expect(directMiss.headers()["cache-control"]).toBe("private, max-age=30");

  // Switch back to List view and verify persistence.
  await page.getByTestId("library-view-list").click();
  await expect(page.getByTestId("library-table")).toBeVisible();
  await expect(page.getByTestId("library-grid")).toHaveCount(0);
});
