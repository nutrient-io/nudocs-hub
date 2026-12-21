import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_ORIGIN, CONTENT_SUFFIX, PORT } from "./env";
import {
  agentPublishFile,
  agentPublishHtml,
  agentStartThread,
  closePageAccessPanel,
  devSignIn,
  expect,
  openItemChrome,
  openPageAccessPanel,
  PDF_BYTES,
  receiptShot,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const here = dirname(fileURLToPath(import.meta.url));

/** No <script> without src, and no inline event-handler attribute. */
function inlineScriptProblems(html: string): string[] {
  const problems: string[] = [];
  let hasScriptUrl = /javascript:/i.test(html);
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const script of doc.querySelectorAll("script")) {
    if (!script.getAttribute("src")?.trim() || script.textContent?.trim())
      problems.push(`inline script: ${script.outerHTML.slice(0, 80)}`);
  }
  for (const el of doc.querySelectorAll("*")) {
    for (const { name, value } of el.attributes) {
      if (/^on[a-z]+$/i.test(name)) problems.push(`inline handler: ${name}`);
      if (/javascript:/i.test(value)) hasScriptUrl = true;
    }
  }
  if (hasScriptUrl) problems.push("javascript: URL");
  return problems;
}

test("9. the built index.html has no inline script; every screen runs under the real page CSP without violations or console errors", async ({
  page,
  request,
  person,
  watch,
}) => {
  // Exercise the checker against noncanonical script tags, handlers and decoded URLs.
  const markup =
    '<SCRIPT>sample()</SCRIPT ><script data-src="x"></script><a ONCLICK="f()" href="javascript&#58;f()">x</a>';
  expect(await page.evaluate(inlineScriptProblems, markup)).toEqual([
    expect.stringContaining("inline script:"),
    expect.stringContaining("inline script:"),
    "inline handler: onclick",
    "javascript: URL",
  ]);

  // The build output on disk, and the page as the hub serves it (with the injected config meta).
  const built = readFileSync(join(here, "..", "dist", "index.html"), "utf8");
  expect(await page.evaluate(inlineScriptProblems, built)).toEqual([]);
  expect(built).toMatch(/<script type="module" crossorigin src="\/assets\/index-[\w-]+\.js"><\/script>/);

  // Signed out: the sign-in screen, served with the real CSP.
  const first = await page.goto("/");
  const csp = first?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("script-src 'self';");
  expect(csp).toContain("connect-src 'self';");
  expect(csp).toContain(`frame-src 'self' http://*.hubcontent.localhost:${PORT};`);
  expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
  expect(await page.evaluate(inlineScriptProblems, (await first?.text()) ?? "")).toEqual([]);
  await expect(page.getByRole("heading", { name: "Sign in to NuDocs Hub" })).toBeVisible();

  // Signed in: every screen.
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Start with a template" })).toBeVisible(); // empty library
  await expect(page.getByTestId("welcome-starter-link")).toHaveAttribute("href", "/welcome");
  await expect(page.getByRole("link", { name: "Connect Claude, ChatGPT, or another AI" })).toHaveAttribute(
    "href",
    "/getting-started",
  );
  await page.getByRole("link", { name: "Connect AI & CLI" }).click();
  await expect(page).toHaveURL(/\/getting-started$/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Getting started", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Set up with your AI" })).toBeVisible();
  const byApp = page.getByRole("region", { name: "Connect by app" });
  await expect(byApp).toContainText(`${APP_ORIGIN}/mcp`);
  await expect(byApp).toContainText("Claude Cowork");

  const token = await sessionToken(page);
  const html = await agentPublishHtml(request, token, {
    title: "CSP page",
    html: "<h1>hi</h1><script>document.body.dataset.x='1'</script>",
    data_class: "confidential",
  });
  const pdf = await agentPublishFile(request, token, "pdf", "CSP pdf", PDF_BYTES);

  await page.goto("/");
  await expect(page.getByTestId("library-row")).toHaveCount(2);
  await page.getByRole("searchbox", { name: "Search library" }).fill("pdf");
  await expect(page.getByTestId("library-row")).toHaveCount(1);

  // Owner token management page is mounted in dev/oidc modes (issuance gated by agent_tokens policy).
  const tokensPage = await page.request.get("/settings/tokens");
  expect(tokensPage.status()).toBe(200);
  await page.goto("/settings/tokens");
  await expect(page.getByTestId("tokens-page")).toBeVisible();
  await expect(page.getByText("Agent token issuance is disabled")).toBeVisible();
  await expect(page.getByTestId("create-token-submit")).toHaveCount(0);
  const removedSettings = await page.request.get("/settings");
  expect(removedSettings.status()).toBe(404);

  await page.goto(`/i/${html.item.id}`);
  await waitForArtifact(page);
  await page.getByRole("button", { name: "Share" }).click();
  await expect(page.getByTestId("share-dialog").getByTestId("grants")).toBeVisible();
  await page.keyboard.press("Escape");
  await openPageAccessPanel(page);
  await page.getByRole("button", { name: "Allow scripts for this item" }).click();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: "Cancel" }).click();
  await closePageAccessPanel(page);
  await openItemChrome(page);
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByTestId("activity-list")).toBeVisible();
  // Comments: a thread an agent started with a quote, a new thread, a reply, the delete dialog.
  await agentStartThread(request, token, html.item.id, { body: "From the agent", quote: "a quoted passage" });
  await page.getByTestId("pill-comments").click();
  const comments = page.getByTestId("comments-panel");
  await expect(comments.getByTestId("thread-quote")).toHaveText("a quoted passage");
  await comments.getByLabel("New comment on version 1").fill("Under the page policy");
  await comments.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(comments.getByTestId("thread")).toHaveCount(2);
  const second = comments.getByTestId("thread").nth(1);
  await second.getByLabel("Reply").fill("And a reply");
  await second.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(second.getByTestId("comment")).toHaveCount(2);
  await second.getByRole("button", { name: "Delete comment 3" }).click();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);

  await page.goto(`/i/${pdf.item.id}`);
  // A document item has Comments too (threads do not depend on DWS); PDFs render inline in OSS mode.
  await expect(page.getByTestId("native-pdf-viewer")).toBeVisible();
  await page.getByTestId("pill-comments").click();
  await expect(page.getByText("No comments yet")).toBeVisible();

  await page.goto(`/i/${pdf.item.id}`);
  await expect(page.getByTestId("native-pdf-viewer")).toBeVisible();
  await page.goto("/i/itm_does_not_exist");
  await expect(page.getByTestId("link-unavailable")).toBeVisible();

  // Another person's view of a closed item.
  const bob = await person("bob");
  await bob.page.goto(`/i/${html.item.id}`);
  await expect(bob.page.getByTestId("not-found")).toBeVisible();

  // The fixture fails this test at teardown on any console error, CSP report or outside request;
  // checked here too, so the evidence is in this test's own result.
  expect(watch.problems).toEqual([]);
  expect(watch.requests.some((u) => u.includes(`${CONTENT_SUFFIX}/__shim/static`))).toBe(true);
});

test.describe("dark", () => {
  test.use({ colorScheme: "dark" });

  test("9b. dark mode: the page and the overlays (dialogs) take the dark theme", async ({
    page,
    request,
  }) => {
    const alice = uniqueEmail("alice");
    await devSignIn(page, alice);
    const token = await sessionToken(page);
    const pub = await agentPublishHtml(request, token, { title: "Dark page", html: "<h1>dark</h1>" });
    await page.goto(`/i/${pub.item.id}`);
    await waitForArtifact(page);

    const luminance = (rgb: string) => {
      const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? ["255", "255", "255"]).map(Number);
      return (0.2126 * (r ?? 255) + 0.7152 * (g ?? 255) + 0.0722 * (b ?? 255)) / 255;
    };
    const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(luminance(bodyBg), `body background ${bodyBg}`).toBeLessThan(0.3);

    await page.getByRole("button", { name: "Share" }).click();
    const dialog = page.getByTestId("share-dialog");
    await expect(dialog.getByTestId("grants")).toBeVisible();
    const dialogColors = await dialog.evaluate((el) => {
      // The first ancestor-or-self with a painted background.
      let node: HTMLElement | null = el as HTMLElement;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent")
          return { bg, fg: getComputedStyle(el).color };
        node = node.parentElement;
      }
      return { bg: "none", fg: getComputedStyle(el).color };
    });
    expect(luminance(dialogColors.bg), `dialog background ${dialogColors.bg}`).toBeLessThan(0.3);
    const titleColor = await dialog
      .getByRole("heading")
      .first()
      .evaluate((el) => getComputedStyle(el).color);
    expect(luminance(titleColor), `dialog title colour ${titleColor}`).toBeGreaterThan(0.6);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // Comments sidebar: thread cards, their text, and the delete confirmation.
    await agentStartThread(request, token, pub.item.id, { body: "Dark body text", quote: "dark quote" });
    await page.getByTestId("pill-comments").click();
    const panel = page.getByTestId("comments-panel");
    await panel.getByTestId("comments-refresh").click();
    await panel.getByLabel("New comment on version 1").fill("Written in the dark");
    await panel.getByRole("button", { name: "Comment", exact: true }).click();
    const thread = panel.getByTestId("thread").first();
    await expect(thread.getByTestId("comment-body")).toHaveText("Dark body text");
    const cardBg = await thread.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(luminance(cardBg), `thread background ${cardBg}`).toBeLessThan(0.3);
    const bodyColor = await thread.getByTestId("comment-body").evaluate((el) => getComputedStyle(el).color);
    expect(luminance(bodyColor), `comment text colour ${bodyColor}`).toBeGreaterThan(0.6);
    await receiptShot(page, "comments-dark");
    await panel.getByTestId("thread").nth(1).getByRole("button", { name: "Delete comment 2" }).click();
    const confirm = page.getByTestId("confirm-dialog");
    await expect(confirm).toContainText("Delete comment 2?");
    const confirmBg = await confirm.evaluate((el) => {
      let node: HTMLElement | null = el as HTMLElement;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
        node = node.parentElement;
      }
      return "none";
    });
    expect(luminance(confirmBg), `confirm dialog background ${confirmBg}`).toBeLessThan(0.3);
  });
});
