import type { Page } from "@playwright/test";
import {
  agentAddVersion,
  agentPublishHtml,
  agentReply,
  agentStartThread,
  devSignIn,
  expect,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const report = (content: string) => `<!doctype html>
  <style>body {padding: 24px; font: 18px/1.5 sans-serif; color: #31343b} h1 {font-size: 26px}</style>
  <h1>Quarterly review</h1>${content}`;

async function capture(page: Page, name: string) {
  const dir = process.env.E2E_SCREENS_DIR;
  if (dir)
    await page.screenshot({
      path: `${dir}/${test.info().project.name}-${name}-${page.viewportSize()?.width}.png`,
    });
}

test("a selected passage follows a move by context and retains its original thread and version", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("review"));
  const token = await sessionToken(page);
  const original = "<p>Revenue grew 12%.</p><p>Target: 84.2% next year</p>";
  const pub = await agentPublishHtml(request, token, {
    title: "Forecast",
    html: report(original),
    data_class: "confidential",
  });
  const url = `/i/${pub.item.id}`;
  await page.goto(url);
  const frame = await waitForArtifact(page);
  await expect(page.getByRole("button", { name: "Add comment on page" })).toBeVisible();
  await frame.evaluate(() => {
    const node = document.querySelectorAll("p")[1]?.firstChild;
    if (!node) throw new Error("No passage");
    const range = document.createRange();
    range.setStart(node, 8);
    range.setEnd(node, 13);
    getSelection()?.addRange(range);
  });
  await page.getByTestId("selection-comment-pill").click();
  const composer = page.getByRole("dialog", { name: "New page comment" });
  await composer.getByRole("textbox", { name: "Comment" }).fill("Confirm next year's target.");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Page comment thread" });
  const card = page.getByTestId("thread").filter({ hasText: "Confirm next year's target." });
  await expect(card).toBeVisible();
  const id = await card.getAttribute("data-thread-id");
  await dialog.getByRole("button", { name: "Close comment" }).click();
  // The old DOM path now points at a different instance of exactly the same number.
  const changed =
    "<p>Revenue grew 15%.</p><p>Actual: 84.2% last year</p><section><p>Target: <b>84.2%</b> next year</p></section>";
  await agentAddVersion(request, token, pub.item.id, report(changed), "Revise revenue");
  await page.reload();
  const next = await waitForArtifact(page);
  const marker = page.getByTestId("page-comment-marker");
  await expect(marker).toHaveCount(1);
  await expect(marker).toHaveAccessibleName(/from v1$/);
  const target = await next.locator("b").boundingBox();
  if (!target) throw new Error("No moved passage");
  const box = await marker.boundingBox();
  expect(Math.abs((box?.y ?? -100) - target.y)).toBeLessThan(24);
  await marker.click();
  await expect(card).toHaveAttribute("data-thread-id", id ?? "");
  await expect(card.getByTestId("thread-version")).toHaveText("From v1");
  await expect(card.getByText("Moved", { exact: true })).toBeVisible();
  await expect(card.getByRole("link", { name: "Open version 1" })).toHaveAttribute(
    "href",
    `${url}?v=${pub.version.id}`,
  );
  await capture(page, "moved");
  await dialog.getByRole("button", { name: "Close comment" }).click();
  await page.getByTestId("pill-comments").click();
  await expect(card.getByText("Outdated")).toHaveCount(0);
  await card.getByRole("button", { name: "Show on page" }).click();
  await expect(card).toHaveAttribute("data-focused", "true");
  await card.getByRole("button", { name: "Resolve" }).click();
  await expect(marker).toHaveCount(0);
  await page.getByRole("button", { name: "Show resolved threads" }).click();
  await card.getByRole("button", { name: "Reopen" }).click();
  await expect(marker).toHaveCount(1);
  await card.getByRole("link", { name: "Open version 1" }).click();
  await expect(page).toHaveURL(new RegExp(`/i/${pub.item.id}\\?v=${pub.version.id}$`));
  await expect(card.getByTestId("thread-version")).toHaveText("On version 1");
  await expect(marker).toHaveCount(1);
});

test("only unchanged unique passages carry forward, including at phone width", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await devSignIn(page, uniqueEmail("review"));
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Forecast",
    html: report("<p>Annual target</p><p>Revenue rose</p><p>Q3 actuals</p>"),
  });
  const url = `/i/${pub.item.id}`;
  for (const quote of ["Annual target", "Revenue rose", "Q3 actuals"])
    await agentStartThread(request, token, pub.item.id, { body: `Check ${quote}`, quote });
  await agentAddVersion(
    request,
    token,
    pub.item.id,
    report("<p>Annual target</p><p>Revenue fell</p><p>Q3 actuals</p><p>Q3 actuals</p>"),
    "Update figures",
  );
  await page.goto(url);
  const frame = await waitForArtifact(page);
  const marker = page.getByTestId("page-comment-marker");
  await expect(marker).toHaveCount(1);
  await marker.click();
  const dialog = page.getByRole("dialog", { name: "Page comment thread" });
  await expect(dialog.getByText("From v1")).toBeVisible();
  await expect(dialog.getByTestId("thread-quote")).toHaveText("Annual target");
  await expect(dialog.getByTestId("thread-quote")).toBeInViewport();
  await expect(dialog.getByText("Moved", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "Open version 1" })).toBeInViewport();
  await capture(page, "carried");
  await dialog.getByRole("button", { name: "Resolve" }).click();
  await expect(marker).toHaveCount(0);
  await dialog.getByRole("button", { name: "Reopen" }).click();
  await expect(marker).toHaveCount(1);
  await dialog.getByRole("button", { name: "Close comment" }).click();
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  const carried = panel.getByTestId("thread").filter({ hasText: "Check Annual target" });
  await expect(carried.getByText("From v1")).toBeVisible();
  await expect(panel.getByText("Outdated")).toHaveCount(2);
  await expect(panel.getByRole("link", { name: "Open version 1" })).toHaveCount(3);
  await expect(panel.getByRole("button", { name: "Show on page" })).toHaveCount(1);
  await expect(panel.getByText(/Multiple passages match/)).toBeVisible();
  await capture(page, "sidebar");
  // The interactive page changes again. A stale offset must never move the highlight to a guess.
  await frame.evaluate(() => {
    const p = document.querySelector("p");
    if (p) p.after(p.cloneNode(true));
  });
  await expect(marker).toHaveCount(0);
  await expect(carried.getByText("Outdated")).toBeVisible();
  await expect(carried.getByRole("button", { name: "Show on page" })).toHaveCount(0);
  // Model a covered frame whose animation callbacks are suspended. Restoring a unique
  // match must still deliver the initial geometry, without waiting for scroll or resize.
  await frame.evaluate(() => {
    window.requestAnimationFrame = () => 1;
    document.querySelector("p")?.remove();
  });
  await expect(carried.getByText("From v1")).toBeVisible();
  await expect(marker).toHaveCount(1);
  // An overly large snapshot cannot establish uniqueness. Do not match its visible prefix.
  await frame.evaluate(() => {
    const extra = document.createElement("p");
    extra.textContent = "x".repeat(360_000);
    document.body.append(extra);
  });
  await expect(marker).toHaveCount(0);
  await expect(carried.getByText("Outdated")).toBeVisible();
});

test("a responsive duplicate suspends and restores a carried comment on resize", async ({
  page,
  request,
}) => {
  const wide = { width: 1440, height: 800 };
  await page.setViewportSize(wide);
  await devSignIn(page, uniqueEmail("review"));
  const token = await sessionToken(page);
  const { item } = await agentPublishHtml(request, token, {
    title: "Responsive report",
    html: report("<p>Annual target</p>"),
  });
  await agentStartThread(request, token, item.id, { body: "Check the target", quote: "Annual target" });
  await agentAddVersion(
    request,
    token,
    item.id,
    report(
      "<style>@media (min-width: 760px) { .summary { display: none; } }</style>" +
        '<p>Annual target</p><p class="summary">Annual target</p>',
    ),
    "Add a compact summary",
  );
  await page.goto(`/i/${item.id}`);
  const frame = await waitForArtifact(page);
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  const marker = page.getByTestId("page-comment-marker");
  const duplicate = frame.locator(".summary");
  await expect(duplicate).toBeHidden();
  await expect(panel.getByText("From v1")).toBeVisible();
  await expect(marker).toHaveCount(1);
  // CSS changes visibility without touching the DOM. The old text no longer identifies one passage.
  await page.setViewportSize({ width: 980, height: 800 });
  await expect(duplicate).toBeVisible();
  await expect(panel.getByText(/Multiple passages match/)).toBeVisible();
  await expect(panel.getByText("Outdated")).toBeVisible();
  await expect(marker).toHaveCount(0);
  await page.setViewportSize(wide);
  await expect(duplicate).toBeHidden();
  await expect(panel.getByText("From v1")).toBeVisible();
  await expect(marker).toHaveCount(1);
});

test("line breaks, hidden text and signed changes stay outdated while offscreen passages remain reachable", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("review"));
  const token = await sessionToken(page);
  const quotes = ["123456", "Annual target", "Operating cost", "Joinwords", "12%", "Closing note"];
  const { item } = await agentPublishHtml(request, token, {
    title: "Projection",
    html: report(quotes.map((quote) => `<p>${quote}</p>`).join("")),
  });
  for (const quote of quotes) {
    await agentStartThread(request, token, item.id, { body: `Review ${quote}`, quote });
  }
  await agentAddVersion(
    request,
    token,
    item.id,
    report(
      '<p>123<br>456</p><p hidden>Annual target</p><section style="display:none"><p>Operating cost</p></section>' +
        '<p>Join<span hidden>discard</span>words</p><p>−12%</p><p style="margin-top:200vh">Closing note</p>',
    ),
    "Replace the forecast",
  );
  await page.goto(`/i/${item.id}`);
  await waitForArtifact(page);
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  const offscreen = panel.getByTestId("thread").filter({ hasText: "Review Closing note" });
  await expect(offscreen.getByText("From v1")).toBeVisible();
  await expect(panel.getByText("Outdated")).toHaveCount(5);
  await expect(panel.getByRole("button", { name: "Show on page" })).toHaveCount(1);
  await offscreen.getByRole("button", { name: "Show on page" }).click();
  await expect(page.getByTestId("page-comment-marker")).toHaveCount(1);
});

test("currency sign changes leave comments outdated while unchanged amounts keep their pins", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("review"));
  const token = await sessionToken(page);
  const changed = ["$84,000", "€135", "£360"];
  const unchanged = ["¥440", "−$510"];
  const amounts = [...changed, ...unchanged];
  const rows = (values: string[]) => report(values.map((amount) => `<p>${amount}</p>`).join(""));
  const { item } = await agentPublishHtml(request, token, {
    title: "Ledger",
    html: rows(amounts),
  });
  for (const quote of amounts) {
    await agentStartThread(request, token, item.id, { body: `Check ${quote}`, quote });
  }
  await agentAddVersion(
    request,
    token,
    item.id,
    rows(["−$84,000", "- €135", "(£360)", ...unchanged]),
    "Correct signs",
  );
  await page.goto(`/i/${item.id}`);
  await waitForArtifact(page);
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  const thread = (amount: string) => panel.getByTestId("thread").filter({ hasText: `Check ${amount}` });
  // Wait for a successful match before asserting the others stayed outdated.
  for (const amount of unchanged) await expect(thread(amount).getByText("From v1")).toBeVisible();
  for (const amount of changed) {
    await expect(thread(amount).getByText("Outdated")).toBeVisible();
    await expect(thread(amount).getByRole("button", { name: "Show on page" })).toHaveCount(0);
  }
  await expect(page.getByTestId("page-comment-marker")).toHaveCount(unchanged.length);
});

test("v3 keeps v1 and v2 origins separate and drops a deleted quote without losing replies", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("review"));
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Quarterly report",
    html: report("<p>2024 results</p>"),
  });
  const id = pub.item.id;
  const first = await agentStartThread(request, token, id, {
    body: "Review the year",
    quote: "2024 results",
  });
  await agentReply(request, token, id, first.id, "Use fiscal year");
  const second = await agentAddVersion(
    request,
    token,
    id,
    report("<p>2024 results</p><p>2025 plan</p>"),
    "Add plan",
  );
  await agentStartThread(request, token, id, { body: "Check the plan", quote: "2025 plan" });
  await agentAddVersion(request, token, id, report("<p>2025 plan</p><p>2024 results</p>"), "Swap paragraphs");
  await page.goto(`/i/${id}`);
  await waitForArtifact(page);
  const markers = page.getByTestId("page-comment-marker");
  await expect(markers).toHaveCount(2);
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  const original = panel.locator(`[data-thread-id="${first.id}"]`);
  await expect(original.getByText("From v1")).toBeVisible();
  await expect(panel.getByText("From v2")).toBeVisible();
  await expect(panel.getByRole("link", { name: "Open version 2" })).toHaveAttribute(
    "href",
    `/i/${id}?v=${second.version.id}`,
  );
  await original.getByRole("button", { name: "Delete comment 1" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(original.getByText("Use fiscal year")).toBeVisible();
  await expect(original.getByTestId("thread-quote")).toHaveCount(0);
  await expect(original.getByText("Outdated")).toBeVisible();
  await expect(markers).toHaveCount(1);
  await expect(markers).toHaveAccessibleName(/from v2$/);
});
