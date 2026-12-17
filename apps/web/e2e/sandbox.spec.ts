import { APP_ORIGIN, CONTENT_SUFFIX } from "./env";
import {
  agentPublishHtml,
  artifactFrame,
  closePageAccessPanel,
  devSignIn,
  expect,
  innerLocator,
  openItemChrome,
  openPageAccessPanel,
  sessionToken,
  shimFrame,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

/** A page whose script replaces the text; with scripts off the original text stays. */
const SCRIPTED = [
  "<!doctype html><html><head><title>t</title></head><body>",
  '<h1 id="out">ORIGINAL TEXT</h1>',
  '<p><a href="https://example.com/report">the source</a></p>',
  "<button onclick=\"document.title='clicked'\">press</button>",
  "<script>document.getElementById('out').textContent = 'SCRIPT RAN';</script>",
  "</body></html>",
].join("");

test("a temporary HTML preview failure can be retried without weakening static mode", async ({
  page,
  request,
  watch,
}) => {
  await devSignIn(page, uniqueEmail("preview"));
  const pub = await agentPublishHtml(request, await sessionToken(page), {
    title: "Quarterly review",
    html: SCRIPTED,
    data_class: "confidential",
  });
  const endpoint = `**/api/items/${pub.item.id}/versions/*/render`;
  const injected: string[] = [];
  await page.route(endpoint, (route) => {
    injected.push(`HTTP 503 GET ${new URL(route.request().url()).pathname}`);
    return route.fulfill({
      status: 503,
      headers: { "Retry-After": "5" },
      json: { error: { code: "unavailable", message: "HTML preview temporarily unavailable." } },
    });
  });
  await page.goto(`/i/${pub.item.id}`);
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  await expect(page.getByTestId("cannot-render-static")).toHaveCount(0);
  await expect(page.locator("#shim-frame")).toHaveCount(0);
  await page.unroute(endpoint);
  await retry.click();
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("ORIGINAL TEXT");
  await expect(retry).toHaveCount(0);
  // Account for only the responses injected above, including Chromium's console notices.
  expect(injected.length).toBeGreaterThan(0);
  for (const response of injected) {
    const index = watch.problems.indexOf(response);
    expect(index).toBeGreaterThanOrEqual(0);
    watch.problems.splice(index, 1);
    const notice = watch.problems.findIndex((p) =>
      p.startsWith("console error: Failed to load resource: the server responded with a status of 503"),
    );
    if (notice >= 0) watch.problems.splice(notice, 1);
  }
});

for (const dataClass of ["working", "confidential"] as const) {
  test(`plain clicks in ${dataClass} HTML previews open web links in a new tab`, async ({
    page,
    request,
  }) => {
    const destination = `${APP_ORIGIN}/art-57-destination`;
    const referralHeaders: (string | undefined)[] = [];
    await page.context().route(destination, async (route) => {
      referralHeaders.push(route.request().headers().referer);
      await route.fulfill({ contentType: "text/html", body: "<h1>Destination</h1>" });
    });
    await devSignIn(page, uniqueEmail("links"));
    const pub = await agentPublishHtml(request, await sessionToken(page), {
      title: "Preview links",
      data_class: dataClass,
      html: `<a id="outbound" href="${destination}"><span>Open destination</span></a>
        <a role="link" data-ah-href="${destination}">Synthetic only</a>
        <a href="data:text/html,non-web">Non-web destination</a>
        <a href="#section">Jump to section</a>
        <h2 id="section" style="margin-top: 150vh">Section</h2>`,
    });
    const itemUrl = `/i/${pub.item.id}`;
    await page.goto(itemUrl);
    const art = await waitForArtifact(page);
    const inner = innerLocator(page);
    const link = inner.getByRole("link", { name: "Open destination" });
    await inner.getByRole("link", { name: "Synthetic only" }).evaluate((el) => (el as HTMLElement).click());
    await inner.getByRole("link", { name: "Non-web destination" }).click();
    await link.hover();
    expect(referralHeaders).toEqual([]);

    const popupPromise = page.context().waitForEvent("page");
    await link.locator("span").click();
    const popup = await popupPromise;
    await expect(popup.getByRole("heading", { name: "Destination" })).toBeVisible();
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    expect(referralHeaders).toEqual([undefined]);
    await popup.close();

    if (dataClass === "confidential") {
      const keyboardPopup = page.context().waitForEvent("page");
      await link.press("Enter");
      const opened = await keyboardPopup;
      await expect(opened).toHaveURL(destination);
      await opened.close();
    }

    await inner.getByRole("link", { name: "Jump to section" }).click();
    await expect.poll(() => art.url()).toBe("about:srcdoc#section");
    await expect(page).toHaveURL(`${APP_ORIGIN}${itemUrl}`);
    expect(page.context().pages()).toEqual([page]);
  });
}

test("3. a working HTML artifact renders interactive in the sandbox, on its own content origin", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Working page",
    html: SCRIPTED,
    data_class: "working",
  });

  await page.goto(`/i/${pub.item.id}`);
  await expect(page.getByTestId("item-title")).toHaveText("Working page");
  const art = await waitForArtifact(page);

  // The unified Page permissions dialog reports interactive mode.
  await openPageAccessPanel(page);
  const mode = page.getByTestId("render-mode");
  await expect(mode).toHaveAttribute("data-mode", "interactive");
  await expect(mode).toContainText("Interactive view");
  await closePageAccessPanel(page);

  // The script ran: its text is visible inside the artifact frame...
  await expect(innerLocator(page).locator("#out")).toHaveText("SCRIPT RAN");
  // ...and never in the app's own document (locators do not pierce frames).
  await expect(page.locator("body")).not.toContainText("SCRIPT RAN");
  await expect(page.locator("body")).not.toContainText("ORIGINAL TEXT");

  // The shim frame is on this item's content origin: a different site from the app.
  const shim = shimFrame(page);
  expect(shim).toBeTruthy();
  const shimUrl = new URL(shim?.url() ?? "");
  const label = `i${pub.item.id.toLowerCase()}`;
  expect(shimUrl.origin).toBe(`http://${label}${CONTENT_SUFFIX}`);
  expect(shimUrl.pathname).toBe("/__shim/interactive");
  expect(shimUrl.hostname.endsWith(".hubcontent.localhost")).toBe(true);
  expect(shimUrl.origin).not.toBe(APP_ORIGIN);

  // The artifact's own document is nested inside the shim, sandboxed with scripts only, and
  // its origin is opaque: it can reach neither the app nor the content origin.
  expect(art.parentFrame()).toBe(shim);
  expect(await art.evaluate(() => location.href)).toBe("about:srcdoc");
  expect(await art.evaluate(() => self.origin), "inner document origin is opaque").toBe("null");
  expect(await page.frameLocator("#shim-frame").locator("#artifact-frame").getAttribute("sandbox")).toBe(
    "allow-scripts",
  );
  const reach = await art.evaluate(() => {
    let parent = "readable";
    try {
      void window.parent.document;
    } catch {
      parent = "blocked";
    }
    let cookie = "readable";
    try {
      void document.cookie;
    } catch {
      cookie = "blocked";
    }
    return { parent, cookie };
  });
  expect(reach).toEqual({ parent: "blocked", cookie: "blocked" });
});

test("4. a confidential HTML artifact renders static; the owner's opt-in (confirmed) makes it interactive, and Activity shows it", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Confidential page",
    html: SCRIPTED,
    data_class: "confidential",
  });

  await page.goto(`/i/${pub.item.id}`);
  const art = await waitForArtifact(page);
  await openPageAccessPanel(page);
  const mode = page.getByTestId("render-mode");
  await expect(mode).toHaveAttribute("data-mode", "static");
  await expect(mode).toHaveText("Static view: scripts are turned off for confidential items.");
  await expect(page.getByTestId("render-report")).toHaveText(
    "Removed 1 script and 1 event handler. Web links open in a new tab.",
  );

  // The script did not run: the original text is there and the marker is not. The inner frame
  // admits the hash-authorized geometry helper and retains its opaque origin.
  await expect(innerLocator(page).locator("#out")).toHaveText("ORIGINAL TEXT");
  await expect(innerLocator(page).locator("script")).toHaveCount(1);
  expect(await innerLocator(page).locator("script").textContent()).toContain("html-comment-anchors");
  expect(await art.evaluate(() => self.origin)).toBe("null");
  expect(await page.frameLocator("#shim-frame").locator("#artifact-frame").getAttribute("sandbox")).toBe(
    "allow-scripts",
  );
  expect(new URL(shimFrame(page)?.url() ?? "").pathname).toBe("/__shim/static");
  expect(await innerLocator(page).locator("a").getAttribute("href")).toBeNull();
  expect(art.url()).toBe("about:srcdoc");

  // The owner opts in via Page permissions, through a confirmation that states the risk.
  await page.getByRole("button", { name: "Allow scripts for this item" }).click();
  const confirm = page.getByTestId("confirm-dialog");
  await expect(confirm).toContainText("can send out anything it can read");
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(mode).toHaveAttribute("data-mode", "interactive", { timeout: 15_000 });
  await waitForArtifact(page);
  await expect(mode).toContainText("the owner allowed scripts");
  await expect(innerLocator(page).locator("#out")).toHaveText("SCRIPT RAN");
  await expect(page.getByTestId("render-report")).toHaveCount(0);
  expect(new URL(shimFrame(page)?.url() ?? "").pathname).toBe("/__shim/interactive");
  await closePageAccessPanel(page);

  // Activity records the change, by the owner in person.
  await openItemChrome(page);
  await page.getByRole("tab", { name: "Activity" }).click();
  const activity = page.getByTestId("activity-list");
  await expect(activity).toContainText(
    `${alice.slice(0, alice.indexOf("@"))} allowed scripts for this item (interactive view)`,
  );
  await expect(activity).toContainText("opened version 1 (static view)");
  await expect(activity).toContainText("opened version 1 (interactive view)");

  // Turning it off again via Page permissions returns to static (no confirmation needed to reduce risk).
  await openPageAccessPanel(page);
  await page.getByRole("button", { name: "Turn scripts off" }).click();
  await expect(page.getByTestId("render-mode")).toHaveAttribute("data-mode", "static", { timeout: 15_000 });
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("ORIGINAL TEXT");
  expect(artifactFrame(page)).toBeTruthy();
});
