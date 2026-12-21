import { randomBytes } from "node:crypto";
import { test as browserTest } from "@playwright/test";
import { APP_ORIGIN, OIDC_HUB_PORT } from "./env";
import {
  agentPublishFile,
  agentPublishHtml,
  DOCX_BYTES,
  devSignIn,
  expect,
  innerLocator,
  PDF_BYTES,
  sessionToken,
  test,
  uniqueEmail,
  XLSX_BYTES,
} from "./fixtures";
import { startHubProcess } from "./hubProcess";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test("duplicated links offer an explicit clean URL and still enforce item permissions", async ({
  page,
  request,
  person,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const { item } = await agentPublishHtml(request, await sessionToken(page), {
    title: "Private report",
    html: "<h1>Only the owner can read this</h1>",
  });
  const other = await person("other");
  const path = `/i/${item.id}`;
  const url = `${path}%20${"x".repeat(559)}%20${APP_ORIGIN}${path}?diagnostics=1`;
  for (const reader of [page, other.page]) {
    const response = await reader.goto(url);
    expect(response?.status()).toBe(404);
    const clean = reader.getByTestId("link-unavailable").getByRole("link", { name: "Open artifact" });
    await expect(clean).toHaveAttribute("href", `${path}?diagnostics=1`);
    await expect(reader.locator("body")).not.toContainText("Private report");
    await clean.click();
    await expect(reader).toHaveURL(`${APP_ORIGIN}${path}?diagnostics=1`);
  }
  await expect(innerLocator(page).getByRole("heading")).toHaveText("Only the owner can read this");
  await expect(other.page.getByTestId("not-found")).toBeVisible();
  await expect(other.page.locator("iframe")).toHaveCount(0);
});

test("phone links retain pins, render once and keep a bounded local report across visits", async ({
  page,
  request,
  watch,
}) => {
  await devSignIn(page, uniqueEmail("private-viewer"));
  const { item, version } = await agentPublishHtml(request, await sessionToken(page), {
    title: "Private report",
    html: '<button onclick="this.textContent=123">Tap</button>',
  });
  const path = `/i/${item.id}`;
  const panel = page.getByTestId("viewer-diagnostics");
  // The frame can render before the owner's comment permissions arrive.
  const addComment = page.getByRole("button", { name: "Add comment on page" });
  await page.goto(path);
  await expect(innerLocator(page).getByRole("button")).toBeVisible();
  await expect(addComment).toBeVisible();
  await expect(panel).toHaveCount(0);
  const query = `?v=${version.id}&diagnostics=1`;
  await page.goto(`${path}/${query}&other=discard`);
  await expect(page).toHaveURL(APP_ORIGIN + path + query);
  const button = innerLocator(page).getByRole("button");
  await expect(addComment).toBeVisible();
  await button.tap();
  // Keep the full stability window and let the first comment poll finish before reloading.
  const [poll] = await Promise.all([
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === `/api/items/${item.id}/versions/${version.id}/comment-anchors`,
      { timeout: 25_000 },
    ),
    page.waitForTimeout(15_000),
  ]);
  expect(poll.status()).toBe(200);
  expect(await poll.finished()).toBeNull();
  await expect(button).toHaveText("123");
  await expect(page.locator("iframe")).toHaveCount(1);
  const report = panel.locator("textarea");
  await panel.locator("summary").click();
  await expect(report).toHaveValue(/New page[\s\S]*Frame ready/);
  const text = await report.inputValue();
  expect(text.match(/Render request/g)).toHaveLength(1);
  expect(text).not.toContain(item.id);
  expect(text).not.toContain(version.id);
  expect(text).not.toMatch(/http|private|@|discard/i);
  expect(watch.requests.filter((u) => new URL(u).pathname.endsWith("/render"))).toHaveLength(2);
  await page.reload();
  await expect(report).toHaveValue(/New page[\s\S]*Page reload[\s\S]*Frame ready/);
  await expect(addComment).toBeVisible();
  await page.goto("/");
  // Complete the library visit before navigating away during session startup.
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  await page.goto(path + query);
  await expect(report).toHaveValue(/Page reload[\s\S]*New page[\s\S]*Frame ready/);
  await expect(addComment).toBeVisible();
  await panel.locator("summary").click();
  await panel.getByRole("button", { name: "Stop and clear" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(`${APP_ORIGIN}${path}?v=${version.id}`);
  expect(await page.evaluate(() => sessionStorage.getItem("nudocs.viewer.events.v1"))).toBeNull();
});

test("a malformed version or item never loads the viewer or a different revision", async ({
  page,
  watch,
}) => {
  const path = "/i/01ARZ3NDEKTSV4RRFFQ69G5FAV";
  for (const tail of [
    "%",
    "%E0%A4",
    "%20extra",
    "?v=bad%20extra",
    "?v=&v=bad",
    "%20extra%20https://other.invalid/i/01ARZ3NDEKTSV4RRFFQ69G5FAV",
  ]) {
    const r = await page.goto(path + tail);
    expect(r?.status()).toBe(404);
    await expect(page.getByTestId("link-unavailable")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open artifact" })).toHaveCount(0);
  }
  expect(watch.requests.some((url) => new URL(url).pathname.startsWith("/api/"))).toBe(false);
});

test("diagnostics distinguish native PDF preview requests from Office download views", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("documents"));
  const agent = await sessionToken(page);
  for (const [kind, bytes] of [
    ["pdf", PDF_BYTES],
    ["docx", DOCX_BYTES],
    ["xlsx", XLSX_BYTES],
  ] as const) {
    const { item } = await agentPublishFile(request, agent, kind, "Example", bytes);
    const pdfResponse =
      kind === "pdf"
        ? page.waitForResponse(
            (r) => r.url().includes(`/api/items/${item.id}/versions/`) && r.url().endsWith("/pdf-inline"),
          )
        : null;
    await page.goto(`/i/${item.id}?diagnostics=1`);
    const report = page.getByTestId("viewer-diagnostics").locator("textarea");
    if (pdfResponse) {
      await expect(page.getByTestId("native-pdf-frame")).toBeVisible();
      const pdf = await pdfResponse;
      expect(pdf.ok()).toBe(true);
      expect(pdf.headers()["content-type"]).toBe("application/pdf");
      await expect(report).toHaveValue(/PDF preview requested/);
      await expect(report).not.toHaveValue(/Frame ready/);
    } else {
      await expect(page.getByTestId("viewer-unavailable")).toBeVisible();
      await expect
        .poll(async () => ((await report.inputValue()).match(/Download view/g) ?? []).length)
        .toBe(kind === "docx" ? 1 : 2);
    }
  }
});

// Real Hub in OIDC mode. Intercept the browser's /auth/login request to verify
// the button destination. oidc-oauth.test.ts exercises the server's login and
// callback handlers using its in-process identity provider fixture.
browserTest("OIDC sign-in keeps only the validated item destination", async ({ page }) => {
  const path = "/i/01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const query = "?v=01ARZ3NDEKTSV4RRFFQ69G5FAW&panel=comments&diagnostics=1";
  const origin = `http://hub.localhost:${OIDC_HUB_PORT}`;
  const hub = await startHubProcess({
    port: OIDC_HUB_PORT,
    env: {
      AUTH_MODE: "oidc",
      OIDC_ISSUER: "https://idp.example.test",
      OIDC_CLIENT_ID: "mobile-qa",
      SESSION_SECRET: randomBytes(48).toString("hex"),
    },
  });
  try {
    const unexpected: string[] = [];
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        unexpected.push(url.origin);
        return route.abort();
      }
      if (url.pathname === "/auth/login")
        return route.fulfill({ contentType: "text/html", body: "<p>Local sign-in</p>" });
      return route.continue();
    });
    await page.goto(`${origin}${path}/${query}&discard=extra`);
    await expect(page).toHaveURL(origin + path + query);
    await page.getByTestId("oidc-sign-in").tap({ timeout: 6000 });
    await expect(page.getByText("Local sign-in")).toBeVisible();
    expect(new URL(page.url()).searchParams.get("next")).toBe(path + query);
    expect(unexpected).toEqual([]);
  } finally {
    await hub.stop();
  }
});
