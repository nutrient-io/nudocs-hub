import { APP_ORIGIN } from "./env";
import {
  agentAddVersion,
  agentPublishFile,
  agentPublishHtml,
  DOCX_BYTES,
  devSignIn,
  expect,
  innerLocator,
  openItemChrome,
  PDF_BYTES,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
  XLSX_BYTES,
} from "./fixtures";

const INTERACTIVE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Fullscreen Interactive</title></head>
  <body style="margin:0;padding:24px;font-family:sans-serif">
    <h1>Fullscreen Canvas</h1>
    <div id="nonce"></div>
    <button id="inc" type="button">Count: <span id="count">0</span></button>
    <script>
      document.getElementById("nonce").textContent = String(Math.random());
      let n = 0;
      document.getElementById("inc").addEventListener("click", () => {
        n += 1;
        document.getElementById("count").textContent = String(n);
      });
    </script>
  </body>
</html>`;

const VIEWER_CAP_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Viewer Cap</title></head>
  <body>
    <div id="who">pending</div>
    <script>
      window.addEventListener("load", async () => {
        try {
          const v = await window.hub.call("viewer.get", {});
          document.getElementById("who").textContent = v.email;
        } catch (err) {
          document.getElementById("who").textContent = "ERR:" + (err && err.code ? err.code : String(err));
        }
      });
    </script>
  </body>
</html>`;

for (const colorScheme of ["light", "dark"] as const) {
  test(`highlighted toolbar controls have a visible background in ${colorScheme} mode`, async ({
    page,
    request,
  }) => {
    await page.emulateMedia({ colorScheme });
    await devSignIn(page, uniqueEmail("owner"));
    const token = await sessionToken(page);
    const { item } = await agentPublishHtml(request, token, {
      title: "Toolbar colors",
      html: INTERACTIVE_HTML,
    });
    await page.goto(`/i/${item.id}`);
    await waitForArtifact(page);

    const toolbar = page.getByRole("toolbar", { name: "Artifact controls" });
    const share = toolbar.getByRole("button", { name: "Share", exact: true });
    await expect(share).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await share.hover();
    await expect(share).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    const dock = page.getByTestId("canvas-dock");
    await expect(dock).toBeVisible();
    await dock.getByTestId("dock-visibility-toggle").click();
    const showPins = page.getByRole("radio", { name: "Show comment pins" });
    await expect(showPins).toBeChecked();
    const selectedOption = dock.locator("label").filter({ has: showPins });
    await expect(selectedOption).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    const addComment = dock.getByRole("button", { name: "Add comment on page" });
    await addComment.click();
    await expect(addComment).toHaveAttribute("aria-pressed", "true");
    await expect(addComment).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });
}

test("F1. artifacts open full-canvas below a clean pure-white top bar across HTML, PDF, DOCX and XLSX", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const html = await agentPublishHtml(request, token, {
    title: "Full-bleed HTML",
    html: INTERACTIVE_HTML,
  });
  await page.goto(`/i/${html.item.id}`);
  await waitForArtifact(page);

  // Full-canvas below slim top bar: drawer closed, top bar anchored at y=0 (48px tall).
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);
  const account = page.getByRole("button", { name: "Account", exact: true });
  await expect(account).toBeVisible();
  await expect(account).toHaveText(/^[A-Z]{2}$/);
  const initialsOffset = await account.evaluate((button) => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const initials = range.getBoundingClientRect();
    const avatar = button.getBoundingClientRect();
    return Math.abs(initials.left + initials.width / 2 - (avatar.left + avatar.width / 2));
  });
  expect(initialsOffset, "account initials are horizontally centered").toBeLessThan(1);
  const topBar = page.getByTestId("chrome-pill");
  await expect(topBar).toBeVisible();
  await expect(page.getByTestId("item-title")).toHaveText("Full-bleed HTML");
  await expect(page.getByTestId("version-chip")).toHaveText("v1");

  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const barBox = await topBar.boundingBox();
  const frameBox = await page.getByTestId("artifact-frame").boundingBox();
  expect(barBox).not.toBeNull();
  expect(frameBox).not.toBeNull();
  if (!viewport || !barBox || !frameBox) throw new Error("missing viewport, bar, or frame bounding box");

  expect(barBox.x).toBe(0);
  expect(barBox.y).toBe(0);
  expect(barBox.width).toBe(viewport.width);
  expect(barBox.height).toBeGreaterThanOrEqual(40);
  expect(barBox.height).toBeLessThanOrEqual(52);

  expect(frameBox.x).toBe(0);
  expect(frameBox.y).toBeCloseTo(barBox.height, 0);
  expect(frameBox.width).toBe(viewport.width);
  expect(frameBox.height).toBeCloseTo(viewport.height - barBox.height, 0);

  // The artifact gets blank space after its last line, so the floating dock never covers it.
  const endSpace = await innerLocator(page)
    .locator("html")
    .evaluate((html) => getComputedStyle(html, "::after").height);
  expect(endSpace).toBe("130px");

  // Use locator hover so the browser waits for the dock button to receive pointer events.
  const visibilityToggle = page.getByTestId("dock-visibility-toggle");
  const moveToggle = page.getByTestId("dock-move-toggle");
  await visibilityToggle.hover();
  await moveToggle.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Move toolbar to left side");

  // The tab title names the item.
  await expect(page).toHaveTitle("Full-bleed HTML · NuDocs Hub");

  // Document formats (PDF, DOCX, XLSX) also open cleanly below the top bar with hidden drawer.
  for (const [kind, bytes, title, testId] of [
    ["pdf", PDF_BYTES, "Full-bleed PDF", "native-pdf-viewer"],
    ["docx", DOCX_BYTES, "Full-bleed DOCX", "viewer-unavailable"],
    ["xlsx", XLSX_BYTES, "Full-bleed XLSX", "viewer-unavailable"],
  ] as const) {
    const pub = await agentPublishFile(request, token, kind, title, bytes);
    await page.goto(`/i/${pub.item.id}`);
    await expect(page.getByTestId(testId)).toBeVisible();
    await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);
    await expect(page.getByTestId("chrome-pill")).toBeVisible();
    await expect(page.getByTestId("version-chip")).toHaveText("v1");
  }
});

test("F2. opening and closing the split-pane sidebars preserves live iframe state, supports floating dock snap, title popover & top-bar actions", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const pub = await agentPublishHtml(request, token, {
    title: "Stateful Canvas",
    html: INTERACTIVE_HTML,
  });
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);

  const frame = innerLocator(page);
  const initialNonce = (await frame.locator("#nonce").textContent()) ?? "";
  expect(initialNonce).toBeTruthy();
  const fullWidth = (await page.getByTestId("artifact-frame").boundingBox())?.width ?? 0;

  // Floating canvas dock snaps smoothly between bottom and left and persists across reloads.
  const dock = page.getByTestId("canvas-dock");
  await expect(dock).toHaveAttribute("data-dock", "bottom");
  // The page keeps blank room after its last line only while the dock is at the bottom.
  const endSpace = () =>
    frame.locator("html").evaluate((html) => getComputedStyle(html, "::after").content !== "none");
  await expect.poll(endSpace).toBe(true);
  await dock.getByTestId("dock-move-toggle").click();
  await expect(dock).toHaveAttribute("data-dock", "left");
  await expect.poll(endSpace).toBe(false);
  await dock.getByTestId("dock-move-toggle").click();
  await expect.poll(endSpace).toBe(true);
  await expect(dock).toHaveAttribute("data-dock", "bottom");

  // Open split-pane History sidebar via History button in the top bar.
  await page.getByTestId("toggle-chrome").click();
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
  await expect(page.getByTestId("chrome-pill")).toBeVisible();
  await expect(page.getByTestId("item-title")).toHaveText("Stateful Canvas");

  // Side panel pushes the artifact stage cleanly on desktop instead of covering it.
  const splitWidth = (await page.getByTestId("artifact-frame").boundingBox())?.width ?? 0;
  expect(splitWidth).toBeGreaterThan(0);
  expect(splitWidth).toBeLessThan(fullWidth);

  // Artifact was NOT remounted and remains live & clickable on the left beside the side panel.
  await expect(frame.locator("#nonce")).toHaveText(initialNonce);
  await frame.locator("#inc").click();
  await expect(frame.locator("#count")).toHaveText("1");

  // Return focus to the side panel and close via Escape: iframe state is preserved and width restores.
  await page.getByTestId("chrome-drawer").getByRole("heading", { name: "History" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);
  await expect(frame.locator("#nonce")).toHaveText(initialNonce);
  await expect(frame.locator("#count")).toHaveText("1");
  const restoredWidth = (await page.getByTestId("artifact-frame").boundingBox())?.width ?? 0;
  expect(restoredWidth).toBe(fullWidth);

  // Stateless '···' menu exposes metadata, Collections, Download, Page permissions, Delete (no duplicate Home or Approvals), and closes on Escape.
  await page.getByTestId("title-menu-trigger").click();
  const titleMenu = page.getByTestId("title-menu");
  await expect(titleMenu).toBeVisible();
  await expect(titleMenu.getByTestId("pill-library")).toHaveCount(0);
  await expect(titleMenu.getByTestId("approvals-panel")).toHaveCount(0);
  await expect(titleMenu.getByTestId("download-original")).toBeVisible();
  await expect(titleMenu.getByRole("button", { name: "Delete" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(titleMenu).toHaveCount(0);

  // Comments button opens dedicated Comments sidebar.
  await page.getByTestId("pill-comments").click();
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
  await expect(page.getByTestId("comments-panel")).toBeVisible();

  // Top bar Account dropdown: Escape closes it before the side panel.
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await expect(page.getByTestId("signed-in-as")).toContainText(alice);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("signed-in-as")).toHaveCount(0);
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();

  // The sidebar close button dismisses comments without remounting.
  await page.getByTestId("close-chrome").click();
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);
  await expect(frame.locator("#nonce")).toHaveText(initialNonce);
  await expect(frame.locator("#count")).toHaveText("1");

  // Share button in the top bar opens ShareDialog directly without opening the side panel.
  await page.getByTestId("chrome-pill").getByRole("button", { name: "Share" }).click();
  await expect(page.getByTestId("share-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("share-dialog")).toHaveCount(0);
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);

  // Direct 1-click Nutrient Home link top-left returns to the Library cleanly.
  await page.getByTestId("item-back-to-library").click();
  await expect(page.getByTestId("library-table")).toBeVisible();
  await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible();
});

test("F3. waiting-approval Page permissions pill opens unified Page permissions dialog and viewer-notice stays visible", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers: token,
    data: {
      kind: "html",
      title: "Viewer Identity Page",
      html: VIEWER_CAP_HTML,
      data_class: "working",
      capabilities: ["viewer"],
    },
  });
  expect(res.status()).toBe(201);
  const pub = (await res.json()) as { item: { id: string } };

  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);

  // Amber Page permissions (1) badge appears in the top bar when approval is waiting.
  const accessPill = page.getByTestId("pill-page-access");
  await expect(accessPill).toHaveText("Page permissions (1)");
  await accessPill.click();

  await expect(page.getByTestId("page-access-dialog")).toBeVisible();
  await expect(page.getByTestId("share-dialog")).toHaveCount(0);
  const panel = page.getByTestId("page-access");
  await expect(panel).toBeVisible();

  // Approve viewer, then close Page permissions dialog: viewer-notice appears unoccluded and viewer.get() succeeds immediately.
  await panel.getByRole("button", { name: "Approve viewer" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(panel.getByTestId("page-access-state")).toHaveText("Approved");
  await page.getByTestId("page-access-dialog").getByRole("button", { name: "Done" }).click();
  await expect(page.getByTestId("page-access-dialog")).toHaveCount(0);
  await expect(page.getByTestId("viewer-notice")).toBeVisible();
  await expect(innerLocator(page).locator("#who")).toHaveText(alice, { timeout: 15_000 });
  await expect(page.getByTestId("pill-page-access")).toHaveCount(0);

  // Re-opening History sidebar still keeps viewer-notice visible.
  await openItemChrome(page);
  await expect(page.getByTestId("viewer-notice")).toBeVisible();
});

test("F4. keyboard shortcuts toggle history (d), open comments (c), share (s), and shortcuts legend (?)", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const html = await agentPublishHtml(request, token, { title: "Shortcuts Demo", html: INTERACTIVE_HTML });

  await page.goto(`/i/${html.item.id}`);
  await waitForArtifact(page);
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);

  // `d` toggles History sidebar open and closed.
  await page.keyboard.press("d");
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
  await page.keyboard.press("d");
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);

  // `c` opens dedicated Comments sidebar.
  await page.keyboard.press("c");
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
  await expect(page.getByTestId("comments-panel")).toBeVisible();

  // `?` opens shortcuts legend; Escape closes legend first while keeping sidebar open.
  await page.keyboard.press("?");
  await expect(page.getByTestId("shortcuts-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("shortcuts-dialog")).toHaveCount(0);
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();

  // Second Escape closes sidebar; `s` opens Share dialog.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chrome-drawer")).toHaveCount(0);
  await page.keyboard.press("s");
  await expect(page.getByTestId("share-dialog")).toBeVisible();
});

test("F5. exclusive Comments vs History right sidebars, zero tab clipping, and persistent floating canvas dock", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Split-Pane Polish",
    html: INTERACTIVE_HTML,
  });
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);

  const commentsBtn = page.getByTestId("pill-comments");
  const historyBtn = page.getByTestId("toggle-chrome");
  const drawer = page.getByTestId("chrome-drawer");
  const dock = page.getByTestId("canvas-dock");

  await expect(commentsBtn).toHaveAttribute("aria-expanded", "false");
  await expect(historyBtn).toHaveAttribute("aria-expanded", "false");
  await expect(dock).toBeVisible();

  // Opening Comments activates ONLY Comments, titles sidebar "Comments", and has zero History/metadata bloat.
  await commentsBtn.click();
  await expect(drawer).toBeVisible();
  await expect(commentsBtn).toHaveAttribute("aria-expanded", "true");
  await expect(historyBtn).toHaveAttribute("aria-expanded", "false");
  await expect(drawer.getByRole("heading", { name: "Comments", exact: true })).toBeVisible();
  await expect(drawer.getByTestId("item-role")).toHaveCount(0);
  await expect(drawer.getByTestId("item-collections")).toHaveCount(0);
  await expect(drawer.getByTestId("render-mode")).toHaveCount(0);
  await expect(drawer.getByRole("tablist")).toHaveCount(0);
  await expect(dock).toBeVisible();

  // Clicking History while on Comments switches cleanly to History (Versions | Activity, hiding unused Files & moved render-mode/Owner/? chrome).
  await historyBtn.click();
  await expect(drawer).toBeVisible();
  await expect(historyBtn).toHaveAttribute("aria-expanded", "true");
  await expect(commentsBtn).toHaveAttribute("aria-expanded", "false");
  await expect(drawer.getByRole("heading", { name: "History", exact: true })).toBeVisible();
  await expect(drawer.getByTestId("item-role")).toBeVisible();
  await expect(drawer.getByTestId("open-shortcuts")).toHaveCount(0);
  await expect(drawer.getByTestId("render-mode")).toHaveCount(0);
  await expect(drawer.getByTestId("versions-table")).toBeVisible();

  const tablist = drawer.getByRole("tablist", { name: "History sections" });
  const overflow = await tablist.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(drawer.getByRole("tab", { name: "Page access" })).toHaveCount(0);
  await expect(drawer.getByRole("tab", { name: "Files" })).toHaveCount(0);
  await expect(dock).toBeVisible();

  // Clicking History again toggles the sidebar closed.
  await historyBtn.click();
  await expect(drawer).toHaveCount(0);
  await expect(historyBtn).toHaveAttribute("aria-expanded", "false");
  await expect(commentsBtn).toHaveAttribute("aria-expanded", "false");
});

test("F6. cold item open parallelizes /api/me with /api/config and renders the viewer without blocking on /versions", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Fast Waterfall Artifact",
    html: INTERACTIVE_HTML,
  });

  // 1. Hold both /api/me and /api/config until BOTH requests have arrived before releasing either,
  // proving true bidirectional parallelism (a waterfall in either order deadlocks here).
  let releaseSessionPair: () => void = () => {};
  const bothSessionArrived = new Promise<void>((resolve) => {
    releaseSessionPair = resolve;
  });
  let meArrived = false;
  let configArrived = false;
  let holdMeOnce = true;
  let holdConfigOnce = true;
  await page.route("**/api/me", async (route) => {
    if (holdMeOnce) {
      holdMeOnce = false;
      meArrived = true;
      if (configArrived) releaseSessionPair();
      else await bothSessionArrived;
    }
    await route.continue();
  });
  await page.route("**/api/config", async (route) => {
    if (holdConfigOnce) {
      holdConfigOnce = false;
      configArrived = true;
      if (meArrived) releaseSessionPair();
      else await bothSessionArrived;
    }
    await route.continue();
  });

  // 2. Hold both GET /api/items/:id and GET /api/items/:id/versions until BOTH have arrived, then
  // release the item while keeping /versions held and prove HTML renders without waiting for /versions.
  let releaseItemPair: () => void = () => {};
  const bothItemArrived = new Promise<void>((resolve) => {
    releaseItemPair = resolve;
  });
  let releaseVersions: () => void = () => {};
  const versionsHeld = new Promise<void>((resolve) => {
    releaseVersions = resolve;
  });
  let holdItemOnce = true;
  let itemArrived = false;
  let versionsArrived = false;
  await page.route(`**/api/items/${pub.item.id}`, async (route) => {
    if (route.request().method() === "GET" && holdItemOnce) {
      holdItemOnce = false;
      itemArrived = true;
      if (versionsArrived) releaseItemPair();
      else await bothItemArrived;
    }
    await route.continue();
  });
  await page.route(`**/api/items/${pub.item.id}/versions`, async (route) => {
    if (route.request().method() === "GET") {
      if (!versionsArrived) {
        versionsArrived = true;
        if (itemArrived) releaseItemPair();
      }
      await versionsHeld;
    }
    await route.continue();
  });

  try {
    await page.goto(`/i/${pub.item.id}`);
    await waitForArtifact(page);
    expect(meArrived && configArrived, "/api/me and /api/config both started before either answered").toBe(
      true,
    );
    expect(
      itemArrived && versionsArrived,
      "GET /api/items/:id and /versions both started before either answered",
    ).toBe(true);
    await expect(innerLocator(page).getByText("Fullscreen Canvas")).toBeVisible();
    await expect(page.getByText("This item has no versions.")).toHaveCount(0);

    // Releasing /versions populates the History Versions tab cleanly.
    releaseVersions();
    await page.getByTestId("toggle-chrome").click();
    await expect(page.getByRole("tab", { name: "Versions (1)" })).toBeVisible();
  } finally {
    releaseSessionPair();
    releaseItemPair();
    releaseVersions();
  }
});

test("F7. warm-cache visit to a pinned ?v= shows retry instead of spinning when /versions refresh fails", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Warm Cache Pinned",
    html: "<!doctype html><html><body><h1>Pinned v1</h1></body></html>",
  });

  // Warm the client cache with version 1 and wait for /versions to settle with [v1] before v2 exists.
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await expect(innerLocator(page).getByText("Pinned v1")).toBeVisible();
  await page.getByTestId("toggle-chrome").click();
  await expect(page.getByRole("tab", { name: "Versions (1)" })).toBeVisible();

  // Publish v2 and v3 out of band so v2 is a historical version absent from the cached [v1] list.
  const v2 = await agentAddVersion(
    request,
    token,
    pub.item.id,
    "<!doctype html><html><body><h1>Pinned v2</h1></body></html>",
    "v2",
  );
  await agentAddVersion(
    request,
    token,
    pub.item.id,
    "<!doctype html><html><body><h1>Pinned v3</h1></body></html>",
    "v3",
  );

  // Fail /versions refreshes so the warm cache retains [v1] with status=error, fetchStatus=idle.
  let failVersions = true;
  await page.route(`**/api/items/${pub.item.id}/versions`, async (route) => {
    if (route.request().method() === "GET" && failVersions) {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "rate_limited", message: "transient versions error" } }),
      });
      return;
    }
    await route.continue();
  });

  // Refresh the item so current_version_id advances to v3 while /versions retains [v1] in error state.
  await page.getByTestId("pill-comments").click();
  await page.getByTestId("comments-refresh").click();
  await expect(innerLocator(page).getByText("Pinned v3")).toBeVisible();

  // Leave for Library via the 1-click Home link and SPA-navigate to the historical v2 URL (remounting ItemPage with warm cache).
  await page.getByTestId("item-back-to-library").click();
  await expect(page.getByTestId("library-table")).toBeVisible();
  await page.evaluate((url) => {
    window.history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/i/${pub.item.id}?v=${v2.version.id}`);

  // Must surface a retryable error instead of staying stuck on "Loading versions…".
  await expect(page.getByText("Could not load the versions")).toBeVisible();
  await expect(page.getByText("Loading versions…")).toHaveCount(0);

  // Retrying reloads versions and renders pinned v2.
  failVersions = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await waitForArtifact(page);
  await expect(innerLocator(page).getByText("Pinned v2")).toBeVisible();
});

test("F8. a 401 from /api/config cancels the parallel /api/me boot so a later failure keeps Sign-In visible", async ({
  page,
}) => {
  let releaseMe: () => void = () => {};
  const meHeld = new Promise<void>((resolve) => {
    releaseMe = resolve;
  });
  let meAborted = false;
  page.on("requestfailed", (req) => {
    if (new URL(req.url()).pathname === "/api/me") meAborted = true;
  });
  await page.route("**/api/config", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "unauthenticated", message: "Sign in required" } }),
    });
  });
  await page.route("**/api/me", async (route) => {
    await meHeld;
    try {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "rate_limited", message: "late me failure" } }),
      });
    } catch {
      // Expected once cancelPendingLoad() aborts the in-flight /api/me request.
    }
  });

  try {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect.poll(() => meAborted, { message: "401 from /api/config aborted /api/me" }).toBe(true);
    releaseMe();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.getByText("Could not start")).toHaveCount(0);
  } finally {
    releaseMe();
  }
});

test("F9. approvals popover revalidates on reopen, preserves in-flight writes/errors, keeps Turn scripts off during viewer mount deferral, and keeps Files reachable on probe error", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice-f9");
  await devSignIn(page, alice);
  const token = await sessionToken(page);

  // Confidential HTML with `viewer` capability (testing deferred viewer mount on Allow scripts).
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers: token,
    data: {
      kind: "html",
      title: "Confidential Viewer Check",
      html: VIEWER_CAP_HTML,
      data_class: "confidential",
      capabilities: ["viewer"],
    },
  });
  expect(res.status()).toBe(201);
  const pub = (await res.json()) as { item: { id: string } };
  const itemId = pub.item.id;

  // 1. Failed /files probe on an HTML item without `files` capability must use a bounded `limit=1`
  // existence check and keep Files reachable to retry.
  let failFiles = true;
  const filesProbeUrls: string[] = [];
  await page.route(`**/api/items/${itemId}/files*`, async (route) => {
    filesProbeUrls.push(route.request().url());
    if (failFiles) {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "rate_limited", message: "files lookup temporarily unavailable" },
        }),
      });
      return;
    }
    await route.continue();
  });

  // 2. Count version-scoped approvals GETs and delay POST /approvals so we can close & reopen mid-write.
  let approvalGets = 0;
  let approvalGetStatus: 200 | 429 | 404 = 200;
  const approvalGetUrls: string[] = [];
  let releasePost: () => void = () => {};
  const postHeld = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  await page.route(`**/api/items/${itemId}/approvals*`, async (route) => {
    if (route.request().method() === "GET") {
      approvalGets++;
      approvalGetUrls.push(route.request().url());
      if (approvalGetStatus === 429) {
        await route.fulfill({
          status: 429,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "rate_limited", message: "approvals refresh limited" } }),
        });
        return;
      }
      if (approvalGetStatus === 404) {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "not_found", message: "item not found" } }),
        });
        return;
      }
      await route.continue();
      return;
    }
    if (route.request().method() === "POST") {
      await postHeld;
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "invalid", message: "Reviewer does not have access" } }),
      });
      return;
    }
    await route.continue();
  });

  try {
    await page.goto(`/i/${itemId}`);
    await waitForArtifact(page);
    await expect.poll(() => approvalGets).toBe(1);
    expect(approvalGetUrls[0]).toContain("version_id=");
    expect(approvalGetUrls[0]).toContain("summary=1");

    // Open History -> failed /files probe uses `limit=1` and keeps Files tab visible with ErrorState & Try again.
    await openItemChrome(page);
    const filesTab = page.getByRole("tab", { name: "Files" });
    await expect(filesTab).toBeVisible();
    expect(filesProbeUrls.some((u) => u.includes("limit=1"))).toBe(true);
    await filesTab.click();
    await expect(page.getByText("Could not load the files")).toBeVisible();
    failFiles = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(filesTab).toHaveCount(0);
    await page.getByTestId("close-chrome").click();

    // Open Approvals -> triggers exactly one full GET (without summary=1) and must not loop while idle,
    // then start a delayed request.
    await page.getByTestId("pill-approvals").click();
    await expect.poll(() => approvalGets).toBe(2);
    expect(approvalGetUrls[1]).toContain("version_id=");
    expect(approvalGetUrls[1]).not.toContain("summary=1");
    await page.waitForTimeout(250);
    expect(approvalGets).toBe(2);
    const popover = page.getByTestId("approvals-popover");
    await popover.getByRole("button", { name: "Request approval" }).click();
    await popover.getByLabel("Reviewer email (must already have access)").fill("nobody@nutrient.io");
    await popover.getByRole("button", { name: "Request sign-off on v1" }).click();
    await expect(popover.getByRole("button", { name: "Requesting…" })).toBeDisabled();

    // Close and reopen while still in flight: pending state and disabled input persist.
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await page.getByTestId("pill-approvals").click();
    await expect(popover.getByRole("button", { name: "Requesting…" })).toBeDisabled();
    await expect(popover.getByLabel("Reviewer email (must already have access)")).toBeDisabled();

    // Close again, let the request fail while closed, reopen: error is preserved and displayed.
    await page.keyboard.press("Escape");
    releasePost();
    await page.getByTestId("pill-approvals").click();
    await expect(popover).toContainText("Reviewer does not have access");
    await page.keyboard.press("Escape");

    // Failed revalidation when cached data exists must surface a warning + Try again inside the popover.
    approvalGetStatus = 429;
    await page.getByTestId("pill-approvals").click();
    await expect(popover.getByTestId("approvals-refresh-error")).toContainText("Showing last-known status");
    approvalGetStatus = 200;
    await popover.getByTestId("approvals-refresh-error").getByRole("button", { name: "Try again" }).click();
    await expect(popover.getByTestId("approvals-refresh-error")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // 3. Confidential + deferred viewer mount: when `/render` returns interactive + `viewer`,
    // HtmlViewer intentionally stays in `mounting` while Page permissions is open; the dialog
    // must still display the saved interactive mode and allow turning scripts off immediately.
    await page.route(`**/api/items/${itemId}/versions/*/render`, async (route) => {
      const upstream = await route.fetch();
      const body = (await upstream.json()) as { mode?: string; capabilities?: string[] };
      if (body.mode === "interactive") {
        body.capabilities = ["viewer"];
      }
      await route.fulfill({ response: upstream, json: body });
    });
    await page.getByTestId("title-menu-trigger").click();
    await page.getByTestId("title-menu-page-access").click();
    const dlg = page.getByTestId("page-access-dialog");
    await expect(dlg).toBeVisible();
    await dlg.getByRole("button", { name: "Allow scripts for this item" }).click();
    await page.getByTestId("confirm-dialog-confirm").click();
    await expect(page.getByTestId("artifact-frame")).toHaveAttribute("data-render-status", "mounting", {
      timeout: 10_000,
    });
    await expect(dlg.getByRole("button", { name: "Turn scripts off" })).toBeVisible({ timeout: 10_000 });
    await expect(dlg.getByTestId("render-mode")).toHaveAttribute("data-mode", "interactive");

    // 4. Delayed, rejected Turn scripts off write: dialog stays open & non-dismissable while pending and shows the failure.
    let releaseTurnOff: () => void = () => {};
    const turnOffHeld = new Promise<void>((resolve) => {
      releaseTurnOff = resolve;
    });
    let interceptTurnOff = true;
    await page.route(`**/api/items/${itemId}/render-mode`, async (route) => {
      if (interceptTurnOff && route.request().method() === "PUT") {
        interceptTurnOff = false;
        await turnOffHeld;
        await route.fulfill({
          status: 429,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "rate_limited", message: "try turning scripts off again" } }),
        });
        return;
      }
      await route.continue();
    });
    try {
      await dlg.getByRole("button", { name: "Turn scripts off" }).click();
      await expect(dlg.getByRole("button", { name: "Turning scripts off…" })).toBeDisabled();
      await expect(dlg.getByRole("button", { name: "Done" })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(dlg).toBeVisible();
      releaseTurnOff();
      await expect(dlg).toContainText("try turning scripts off again");
    } finally {
      releaseTurnOff();
    }

    await dlg.getByRole("button", { name: "Turn scripts off" }).click();
    await expect(dlg.getByRole("button", { name: "Allow scripts for this item" })).toBeVisible({
      timeout: 10_000,
    });
    await dlg.getByRole("button", { name: "Done" }).click();

    // 5. A 404 on approvals refresh (revoked access / deleted item) must close the item immediately.
    approvalGetStatus = 404;
    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("not-found")).toContainText("This item isn’t available");
    await expect(page.getByTestId("approvals-popover")).toHaveCount(0);

    // 6. If access is restored and the user revisits via SPA navigation without reloading the app,
    // the cached 404 must NOT permanently close the item before the fresh request succeeds.
    approvalGetStatus = 200;
    await page.getByTestId("not-found").getByRole("button", { name: "Back to the library" }).click();
    await expect(page.getByTestId("library-table")).toBeVisible();
    await page.evaluate((url) => {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/i/${itemId}`);
    await waitForArtifact(page);
    await expect(page.getByTestId("pill-approvals")).toBeVisible();
    await expect(page.getByTestId("not-found")).toHaveCount(0);

    // 7. A delayed item-open summary ("Approved") must never overwrite a newer full-detail read
    // ("Changes requested") when the summary finishes last.
    let releaseDelayedSummary: () => void = () => {};
    const delayedSummaryHeld = new Promise<void>((resolve) => {
      releaseDelayedSummary = resolve;
    });
    let delayedSummaryStarted = false;
    await page.unroute(`**/api/items/${itemId}/approvals*`);
    await page.route(`**/api/items/${itemId}/approvals*`, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const url = new URL(route.request().url());
      const verId = url.searchParams.get("version_id") ?? "ver_1";
      if (url.searchParams.get("summary") === "1") {
        delayedSummaryStarted = true;
        await delayedSummaryHeld;
        try {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              item_id: itemId,
              approvals: [],
              summary: {
                version_id: verId,
                pending: 0,
                approved: 1,
                changes_requested: 0,
                prior_approved: 0,
                pending_for_me: false,
              },
            }),
          });
        } catch {
          // Expected if AbortSignal cancels the superseded summary request.
        }
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          item_id: itemId,
          approvals: [
            {
              id: "apr_late_check",
              item_id: itemId,
              version_id: verId,
              version_number: 1,
              outdated: false,
              status: "changes_requested",
              note: "Fix the chart axis",
              reviewer: { id: "u_bob", email: "bob@nutrient.io", name: "Bob" },
              requested_by: { email: alice, name: "Alice" },
              requested_by_agent: null,
              created_at: new Date().toISOString(),
              decided_at: new Date().toISOString(),
            },
          ],
          summary: {
            version_id: verId,
            pending: 0,
            approved: 0,
            changes_requested: 1,
            prior_approved: 0,
            pending_for_me: false,
          },
        }),
      });
    });
    try {
      await page.goto(`/i/${itemId}`);
      await waitForArtifact(page);
      await expect.poll(() => delayedSummaryStarted).toBe(true);
      await page.getByTestId("pill-approvals").click();
      await expect(page.getByTestId("approvals-popover")).toContainText("Fix the chart axis");
      await expect(page.getByTestId("pill-approvals")).toHaveText("Changes requested");
      releaseDelayedSummary();
      await page.waitForTimeout(150);
      await expect(page.getByTestId("pill-approvals")).toHaveText("Changes requested");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("pill-approvals")).toHaveText("Changes requested");
    } finally {
      releaseDelayedSummary();
    }
  } finally {
    releasePost();
  }
});

test("F10. approval status ordering resists stale detail/429 rollbacks, cancelled 404 retries stay open on restored access, and role downgrade hides request drafts", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice-f10");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Approval Ordering & Downgrade Check",
    html: "<!doctype html><html><body><h1>Ordering check</h1></body></html>",
  });
  const itemId = pub.item.id;
  const verId = pub.version.id;

  const mkSummaryBody = (state: "approved" | "changes_requested" | "empty") => ({
    item_id: itemId,
    approvals: [],
    summary: {
      version_id: verId,
      pending: 0,
      approved: state === "approved" ? 1 : 0,
      changes_requested: state === "changes_requested" ? 1 : 0,
      prior_approved: 0,
      pending_for_me: false,
    },
  });
  const mkDetailBody = (state: "approved" | "changes_requested") => ({
    item_id: itemId,
    approvals: [
      {
        id: "apr_f10",
        item_id: itemId,
        version_id: verId,
        version_number: 1,
        outdated: false,
        status: state,
        note: state === "approved" ? "Old approval" : "Latest changes requested",
        reviewer: { id: "u_bob", email: "bob@nutrient.io", name: "Bob" },
        requested_by: { email: alice, name: "Alice" },
        requested_by_agent: null,
        created_at: new Date().toISOString(),
        decided_at: new Date().toISOString(),
      },
    ],
    summary: mkSummaryBody(state).summary,
  });

  // 1. Seed cached detail with "Approved", then test a delayed detail vs newer summary + 429 on reopen.
  let summaryMode: "approved" | "changes_requested" | "404" | "delayed_approved" = "approved";
  let detailMode: "approved" | "delayed_approved" | "429" | "changes_requested" = "approved";
  let releaseDelayedDetail: () => void = () => {};
  let delayedDetailHeld = new Promise<void>((resolve) => {
    releaseDelayedDetail = resolve;
  });
  let delayedDetailStarted = false;
  let releaseDelayedSummary: () => void = () => {};
  let delayedSummaryHeld = new Promise<void>((resolve) => {
    releaseDelayedSummary = resolve;
  });
  let delayedSummaryStarted = false;
  let downgradeToViewer = false;

  await page.route(`**/api/items/${itemId}`, async (route) => {
    if (route.request().method() !== "GET" || !downgradeToViewer) return route.continue();
    const upstream = await route.fetch();
    const body = (await upstream.json()) as { item: { role: string } };
    body.item.role = "viewer";
    await route.fulfill({ response: upstream, json: body });
  });

  await page.route(`**/api/items/${itemId}/approvals*`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const url = new URL(route.request().url());
    if (url.searchParams.get("summary") === "1") {
      if (summaryMode === "404") {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "not_found", message: "revoked" } }),
        });
        return;
      }
      if (summaryMode === "delayed_approved") {
        delayedSummaryStarted = true;
        await delayedSummaryHeld;
        try {
          await route.fulfill({ status: 200, json: mkSummaryBody("approved") });
        } catch {
          // Expected when detail query cancels the delayed summary retry.
        }
        return;
      }
      await route.fulfill({ status: 200, json: mkSummaryBody(summaryMode) });
      return;
    }
    if (detailMode === "429") {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "rate_limited", message: "detail refresh limited" } }),
      });
      return;
    }
    if (detailMode === "delayed_approved") {
      delayedDetailStarted = true;
      await delayedDetailHeld;
      try {
        await route.fulfill({ status: 200, json: mkDetailBody("approved") });
      } catch {
        // Expected when a newer summary cancels the in-flight detail read.
      }
      return;
    }
    await route.fulfill({ status: 200, json: mkDetailBody(detailMode) });
  });

  try {
    await page.goto(`/i/${itemId}`);
    await waitForArtifact(page);
    await expect(page.getByTestId("pill-approvals")).toHaveText("Approved");

    // Seed detail cache with "Approved" and open a request draft before testing downgrade later.
    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("approvals-popover")).toContainText("Old approval");
    await page.getByTestId("approvals-popover").getByRole("button", { name: "Request approval" }).click();
    await page
      .getByTestId("approvals-popover")
      .getByLabel("Reviewer email (must already have access)")
      .fill("carol@nutrient.io");
    await page.keyboard.press("Escape");

    // Start a delayed detail read ("Approved"), close popover, then trigger a newer summary refresh
    // ("Changes requested") by making the page revisit focus via SPA round-trip or re-entering.
    detailMode = "delayed_approved";
    delayedDetailStarted = false;
    delayedDetailHeld = new Promise<void>((resolve) => {
      releaseDelayedDetail = resolve;
    });
    await page.getByTestId("pill-approvals").click();
    await expect.poll(() => delayedDetailStarted).toBe(true);
    await page.keyboard.press("Escape");

    // Trigger a newer summary read returning "Changes requested" via comments refresh (invalidates approvals).
    summaryMode = "changes_requested";
    await page.getByTestId("pill-comments").click();
    await page.getByTestId("comments-refresh").click();
    await expect(page.getByTestId("pill-approvals")).toHaveText("Changes requested");
    await page.getByTestId("close-chrome").click();

    // Releasing the stale delayed detail read ("Approved") must NOT revert the pill.
    releaseDelayedDetail();
    await page.waitForTimeout(150);
    await expect(page.getByTestId("pill-approvals")).toHaveText("Changes requested");

    // Reopening the popover when detail refresh returns 429 must keep the pill at "Changes requested"
    // rather than rolling back to cached "Approved" detail rows.
    detailMode = "429";
    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("approvals-refresh-error")).toBeVisible();
    await expect(page.getByTestId("pill-approvals")).toHaveText("Changes requested");
    await page.keyboard.press("Escape");

    // Opening Share or Account via keyboard while Approvals is open dismisses Approvals and lets
    // Escape close the foreground dialog/popover cleanly.
    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("approvals-popover")).toBeVisible();
    await page.getByTestId("pill-share").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("share-dialog")).toBeVisible();
    await expect(page.getByTestId("approvals-popover")).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector('[data-testid="share-dialog"]')?.contains(document.activeElement) ?? false,
        ),
      )
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("share-dialog")).toHaveCount(0);

    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("approvals-popover")).toBeVisible();
    const accountBtn = page.getByRole("button", { name: "Account", exact: true });
    await accountBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("approvals-popover")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);

    // 2. Role downgrade from editor -> viewer hides any preserved Request approval draft on reopen.
    downgradeToViewer = true;
    detailMode = "changes_requested";
    await page.getByTestId("pill-comments").click();
    await page.getByTestId("comments-refresh").click();
    await page.getByTestId("close-chrome").click();
    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("approval-request-form")).toHaveCount(0);
    await expect(page.getByTestId("approvals-popover")).toContainText("Latest changes requested");
    await page.keyboard.press("Escape");
    downgradeToViewer = false;

    // 3. After a live summary 404 closes the item, a still-revoked SPA revisit must NOT show cached
    // item UI, and once access is restored, opening Review while the summary retry is still in flight
    // (cancelling the retry) must NOT re-trigger Not Found.
    let itemAccessRevoked = false;
    await page.route(`**/api/items/${itemId}`, async (route) => {
      if (route.request().method() === "GET" && itemAccessRevoked) {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "not_found", message: "revoked" } }),
        });
        return;
      }
      await route.fallback();
    });

    summaryMode = "404";
    itemAccessRevoked = true;
    await page.getByTestId("pill-comments").click();
    await page.getByTestId("comments-refresh").click();
    await expect(page.getByTestId("not-found")).toBeVisible();

    // Still-revoked SPA revisit must require a fresh GET /api/items/:id and render Not Found directly.
    await page.getByTestId("not-found").getByRole("button", { name: "Back to the library" }).click();
    await expect(page.getByTestId("library-table")).toBeVisible();
    await page.evaluate((url) => {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/i/${itemId}`);
    await expect(page.getByTestId("not-found")).toBeVisible();
    await expect(page.getByTestId("item-title")).toHaveCount(0);

    // Restored-access SPA revisit: opening Review before delayed summary finishes stays open cleanly.
    itemAccessRevoked = false;
    summaryMode = "delayed_approved";
    detailMode = "changes_requested";
    delayedSummaryStarted = false;
    delayedSummaryHeld = new Promise<void>((resolve) => {
      releaseDelayedSummary = resolve;
    });
    await page.getByTestId("not-found").getByRole("button", { name: "Back to the library" }).click();
    await expect(page.getByTestId("library-table")).toBeVisible();
    await page.evaluate((url) => {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/i/${itemId}`);
    await waitForArtifact(page);
    await expect.poll(() => delayedSummaryStarted).toBe(true);
    // Open Review BEFORE delayed summary finishes -> detail cancels retrying summary -> must stay open!
    await page.getByTestId("pill-approvals").click();
    await expect(page.getByTestId("approvals-popover")).toContainText("Latest changes requested");
    await expect(page.getByTestId("not-found")).toHaveCount(0);
    releaseDelayedSummary();
    await page.waitForTimeout(150);
    await expect(page.getByTestId("not-found")).toHaveCount(0);
  } finally {
    releaseDelayedDetail();
    releaseDelayedSummary();
  }
});
