import { APP_ORIGIN } from "./env";
import {
  agentPublishHtml,
  devSignIn,
  expect,
  innerLocator,
  PDF_BYTES,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

test("D1. Library defaults cleanly while dedicated Needs my review inbox groups waiting items, deep-links to comments, and clears once reviewed", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice-dash");
  await devSignIn(page, alice);

  // Bob publishes an HTML artifact shared with Alice (commenter), leaves a comment, and requests Alice's sign-off.
  const bob = await person("bob-dash");
  const bobToken = await sessionToken(bob.page);
  const pub = await agentPublishHtml(request, bobToken, {
    title: "Q4 Pricing Proposal",
    html: "<!doctype html><h1>Q4 Pricing Proposal</h1><p>Draft numbers for review.</p>",
  });
  const itemId = pub.item.id;

  // Share with Alice as commenter via Bob's browser session.
  await shareWith(bob.page, itemId, [{ email: alice, role: "commenter" }]);

  // Bob leaves an open comment and requests Alice's approval.
  const commentRes = await bob.page.request.post(`/api/items/${itemId}/comments`, {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { body: "SECRET_BODY_DO_NOT_LEAK_TO_DASHBOARD" },
  });
  expect(commentRes.status()).toBe(201);

  const reqRes = await bob.page.request.post(`/api/items/${itemId}/approvals`, {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { email: alice },
  });
  expect(reqRes.status()).toBe(201);

  // Alice lands on `/` -> default view is Library (not conflated with Waiting on you or format filter),
  // with a live review count badge in the separate Review rail section and live badges in Library rows.
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("Library");
  await expect(page.getByTestId("review-count-badge")).toHaveText("1");
  await expect(page.getByTestId("dashboard-review-panel")).toHaveCount(0);
  await expect(page.getByTestId("kind-filter")).toHaveCount(0);

  const row = page.getByTestId("library-row").filter({ hasText: "Q4 Pricing Proposal" });
  await expect(row.getByTestId("open-comments-indicator")).toHaveText("1");
  await expect(row.getByTestId("approval-status-badge")).toHaveText("Review requested");

  // Open the dedicated "Needs my review" section in the left rail -> focused review inbox grouped by artifact.
  await page.getByTestId("nav-needs-review").click();
  await expect(page.locator("h1")).toHaveText("Needs my review");
  await expect(page.getByTestId("library-table")).toHaveCount(0);

  const reviewPanel = page.getByTestId("dashboard-review-panel");
  await expect(reviewPanel).toBeVisible();
  const card = reviewPanel.getByTestId("dashboard-review-card").filter({ hasText: "Q4 Pricing Proposal" });
  await expect(card).toBeVisible();
  await expect(card.getByTestId("dashboard-approval-badge")).toContainText("Review requested · v1");
  await expect(card.getByTestId("dashboard-thread-link")).toHaveCount(1);
  // raw comment body never rendered in the review inbox.
  await expect(reviewPanel).not.toContainText("SECRET_BODY_DO_NOT_LEAK_TO_DASHBOARD");

  // Click the waiting thread link -> jumps straight into /i/:id?panel=comments with Comments open!
  await card.getByTestId("dashboard-thread-link").click();
  await expect(page).toHaveURL(new RegExp(`/i/${itemId}\\?panel=comments$`));
  await waitForArtifact(page);
  await expect(page.getByTestId("comments-panel")).toBeVisible();
  await expect(page.getByTestId("comments-panel")).toContainText("SECRET_BODY_DO_NOT_LEAK_TO_DASHBOARD");

  // Alice resolves the thread, sees the persistent top-bar Review requested pill, drafts a note,
  // verifies clicking outside preserves the draft, and approves v1.
  await page.getByTestId("comments-panel").getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByTestId("comments-panel")).toContainText("Resolved");

  const approvalsPill = page.getByTestId("pill-approvals");
  await expect(approvalsPill).toHaveText("Review requested");
  await approvalsPill.click();
  const approvalsPanel = page.getByTestId("approvals-panel");
  await expect(approvalsPanel).toBeVisible();
  const noteInput = approvalsPanel.getByLabel("Review note (optional)");
  await noteInput.fill("Pricing tiers look accurate");
  // Click inside the HTML artifact iframe to dismiss the docked popover without losing the draft.
  await innerLocator(page).locator("h1").click();
  await expect(page.getByTestId("approvals-popover")).toHaveCount(0);
  await approvalsPill.click();
  await expect(approvalsPanel.getByLabel("Review note (optional)")).toHaveValue(
    "Pricing tiers look accurate",
  );
  await approvalsPanel.getByRole("button", { name: "Approve v1" }).click();
  await expect(approvalsPanel).toContainText("Approved");
  await expect(approvalsPanel).toContainText("Pricing tiers look accurate");
  await expect(approvalsPill).toHaveText("Approved");

  // Return to `/`: rail badge is gone, Library row shows Approved, and Needs my review shows "You're all caught up".
  await page.goto("/");
  await expect(page.getByTestId("library-table")).toBeVisible();
  await expect(page.getByTestId("review-count-badge")).toHaveCount(0);
  await expect(
    page
      .getByTestId("library-row")
      .filter({ hasText: "Q4 Pricing Proposal" })
      .getByTestId("approval-status-badge"),
  ).toHaveText("Approved");

  await page.getByTestId("nav-needs-review").click();
  await expect(page.getByText("You're all caught up")).toBeVisible();
});

test("D2. mobile viewport uses a slide-over navigation drawer and fits cleanly with zero horizontal overflow", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const alice = uniqueEmail("alice-mobile");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const mobileRes = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers: token,
    data: {
      kind: "html",
      title: "Mobile Layout Verification Artifact",
      html: "<!doctype html><h1>Mobile</h1>",
      data_class: "working",
      capabilities: ["viewer"],
    },
  });
  expect(mobileRes.status()).toBe(201);
  const mobilePub = (await mobileRes.json()) as { item: { id: string }; version: { id: string } };
  // Add a second version so we can also verify pinned ?v=1 on 375px phone widths.
  const v2Res = await request.post(`${APP_ORIGIN}/api/cli/items/${mobilePub.item.id}/versions`, {
    headers: token,
    data: { kind: "html", html: "<!doctype html><h1>Mobile v2</h1>", message: "v2" },
  });
  expect(v2Res.status()).toBe(201);
  // Populate 2 open comment threads and a pending approval so all status pills are active on phone widths.
  for (const body of ["Mobile comment 1", "Mobile comment 2"]) {
    const cRes = await page.request.post(`/api/items/${mobilePub.item.id}/comments`, {
      headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
      data: { body },
    });
    expect(cRes.status()).toBe(201);
  }
  const aRes = await page.request.post(`/api/items/${mobilePub.item.id}/approvals`, {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { email: alice },
  });
  expect(aRes.status()).toBe(201);

  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("Library");
  const toggle = page.getByTestId("lib-sidebar-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Open the mobile drawer, switch to Needs my review, and verify the drawer auto-closes + browser Back returns to Library.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.getByTestId("nav-needs-review").click();
  await expect(page.locator("h1")).toHaveText("Needs my review");
  await expect(page).toHaveURL(/\?scope=review$/);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  await page.goBack();
  await expect(page.locator("h1")).toHaveText("Library");
  await expect(page).toHaveURL(/\/$/);

  // Open an artifact from Library -> check 375px & 390px phone chrome with active presence collaborators:
  // More actions and Account stay unobstructed inside the viewport, and the docked approvals popover fits.
  await page.route(`**/api/items/${mobilePub.item.id}/presence*`, async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        item_id: mobilePub.item.id,
        viewers: [
          { userId: "u1", name: "Alice", email: alice, role: "owner", mode: "viewing", lastSeenAt: now },
          {
            userId: "u2",
            name: "Bob",
            email: "bob@nutrient.io",
            role: "editor",
            mode: "editing",
            lastSeenAt: now,
          },
          {
            userId: "u3",
            name: "Carol",
            email: "carol@nutrient.io",
            role: "commenter",
            mode: "viewing",
            lastSeenAt: now,
          },
          {
            userId: "u4",
            name: "Dan",
            email: "dan@nutrient.io",
            role: "viewer",
            mode: "viewing",
            lastSeenAt: now,
          },
        ],
      }),
    });
  });
  await page.getByTestId("library-row").first().getByRole("link").first().click();
  await expect(page).toHaveURL(/\/i\//);
  await waitForArtifact(page);
  for (const width of [961, 641, 390, 375]) {
    await page.setViewportSize({ width, height: 812 });
    const moreBtn = page.getByTestId("title-menu-trigger");
    const accountBtn = page.getByRole("button", { name: "Account", exact: true });
    await expect(moreBtn).toBeVisible();
    await expect(accountBtn).toBeVisible();
    const moreBox = await moreBtn.boundingBox();
    const accountBox = await accountBtn.boundingBox();
    expect(moreBox).toBeTruthy();
    expect(accountBox).toBeTruthy();
    expect(accountBox?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((accountBox?.x ?? 0) + (accountBox?.width ?? 0)).toBeLessThanOrEqual(width);
    const hitTestId = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest("[data-testid]")?.getAttribute("data-testid") ?? null;
      },
      { x: (moreBox?.x ?? 0) + (moreBox?.width ?? 0) / 2, y: (moreBox?.y ?? 0) + (moreBox?.height ?? 0) / 2 },
    );
    expect(hitTestId).toBe("title-menu-trigger");
    const hitAccount = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest("button")?.getAttribute("aria-label") ?? null;
      },
      {
        x: (accountBox?.x ?? 0) + (accountBox?.width ?? 0) / 2,
        y: (accountBox?.y ?? 0) + (accountBox?.height ?? 0) / 2,
      },
    );
    expect(hitAccount).toBe("Account");
    await moreBtn.click();
    await expect(page.getByTestId("title-menu")).toBeVisible();
    await expect(page.getByTestId("title-menu-page-access")).toBeVisible();
    // Collaborator presence remains visible inside More even when the top-bar avatar stack hides <= 960px.
    await expect(page.getByTestId("title-menu-presence")).toContainText("Bob");
    await expect(page.getByTestId("title-menu-presence")).toContainText("Editing");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("title-menu")).toHaveCount(0);

    await page.getByTestId("pill-approvals").click();
    const popover = page.getByTestId("approvals-popover");
    await expect(popover).toBeVisible();
    const popBox = await popover.boundingBox();
    expect(popBox).toBeTruthy();
    expect(popBox?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((popBox?.x ?? 0) + (popBox?.width ?? 0)).toBeLessThanOrEqual(width);
    if (width === 961) {
      await popover.getByRole("button", { name: "Request approval" }).click();
    }
    // Request form opens on the first width and stays preserved across subsequent viewport widths.
    await expect(popover.getByLabel("Reviewer email (must already have access)")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
  }

  // On a pinned older version at 375px, the redundant top-bar Latest pill hides cleanly and the
  // banner link returns to the current version without colliding with the Review pill.
  await page.goto(`/i/${mobilePub.item.id}?v=${mobilePub.version.id}`);
  await waitForArtifact(page);
  await expect(page.getByTestId("pinned-latest-link")).toBeHidden();
  await expect(page.getByTestId("version-banner")).toContainText("Back to the current version");
  await page.getByTestId("version-banner").getByRole("link", { name: "Back to the current version" }).click();
  await expect(page).toHaveURL(new RegExp(`/i/${mobilePub.item.id}$`));

  await expect(page.getByTestId("item-back-to-library")).toBeVisible();
  await page.getByTestId("item-back-to-library").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("h1")).toHaveText("Library");

  // Open again and verify browser Back returns cleanly to `/`.
  await page.getByTestId("library-row").first().getByRole("link").first().click();
  await expect(page).toHaveURL(/\/i\//);
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("h1")).toHaveText("Library");

  // Verify the native viewer remains read-only even if a server advertises an editor.
  // The 320px toolbar must still fit approvals, comments, Share and a clickable Account.
  await page.route("**/api/config", async (route) => {
    const upstream = await route.fetch();
    const body = (await upstream.json()) as { viewers?: Record<string, { status: string }> };
    body.viewers = { ...(body.viewers ?? {}), pdf: { status: "ready" } };
    await route.fulfill({ response: upstream, json: body });
  });
  await page.route(`**/api/items/${mobilePub.item.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const upstream = await route.fetch();
    const body = (await upstream.json()) as {
      item: { kind: string; comments?: Record<string, unknown> };
    };
    body.item.kind = "pdf";
    body.item.comments = {
      open_threads: 2,
      resolved_threads: 0,
      total_threads: 2,
      latest_comment_at: new Date().toISOString(),
    };
    await route.fulfill({ response: upstream, json: body });
  });
  await page.route(`**/api/items/${mobilePub.item.id}/approvals*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        item_id: mobilePub.item.id,
        approvals: [],
        summary: {
          version_id: mobilePub.version.id,
          pending: 1,
          approved: 0,
          changes_requested: 0,
          prior_approved: 0,
          pending_for_me: true,
        },
      }),
    });
  });
  await page.route("**/api/items/*/versions/*/pdf-inline", (route) =>
    route.fulfill({ contentType: "application/pdf", body: PDF_BYTES }),
  );

  await page.setViewportSize({ width: 1280, height: 812 });
  await page.goto(`/i/${mobilePub.item.id}`);
  await expect(page.getByTestId("native-pdf-frame")).toBeVisible();
  await expect(page.getByTestId("edit-markup")).toHaveCount(0);
  await page.getByTestId("title-menu-trigger").click();
  await expect(page.getByTestId("title-menu-edit-markup")).toBeHidden();
  await page.keyboard.press("Escape");

  // At <= 960px (with no pending Page permissions dot), the compact presence dot uses a defined
  // non-transparent color for both editing and viewing collaborators.
  await page.setViewportSize({ width: 640, height: 812 });
  const presenceDot = page.getByTestId("more-presence-dot");
  await expect(presenceDot).toBeVisible();
  const editingDotColor = await presenceDot.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(editingDotColor).not.toBe("rgba(0, 0, 0, 0)");

  // Switch Bob from editing to viewing and confirm the viewing presence dot color is also defined & distinct.
  await page.route(`**/api/items/${mobilePub.item.id}/presence`, async (route) => {
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        item_id: mobilePub.item.id,
        viewers: [
          { userId: "u1", name: "Alice", email: alice, role: "owner", mode: "viewing", lastSeenAt: now },
          {
            userId: "u2",
            name: "Bob",
            email: "bob@nutrient.io",
            role: "editor",
            mode: "viewing",
            lastSeenAt: now,
          },
        ],
      }),
    });
  });
  await page.goto(`/i/${mobilePub.item.id}`);
  await expect(presenceDot).toBeVisible();
  const viewingDotColor = await presenceDot.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(viewingDotColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(viewingDotColor).not.toBe(editingDotColor);

  await page.setViewportSize({ width: 320, height: 812 });
  await expect(page.getByTestId("pill-approvals")).toHaveText("Review requested");
  await expect(page.getByTestId("pill-comments")).toContainText("2");
  await expect(page.getByTestId("edit-markup")).toBeHidden();
  const narrowAccount = page.getByRole("button", { name: "Account", exact: true });
  await expect(narrowAccount).toBeVisible();
  const narrowAccountBox = await narrowAccount.boundingBox();
  expect(narrowAccountBox).toBeTruthy();
  expect(narrowAccountBox?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((narrowAccountBox?.x ?? 0) + (narrowAccountBox?.width ?? 0)).toBeLessThanOrEqual(320);
  const hitNarrowAccount = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? null,
    {
      x: (narrowAccountBox?.x ?? 0) + (narrowAccountBox?.width ?? 0) / 2,
      y: (narrowAccountBox?.y ?? 0) + (narrowAccountBox?.height ?? 0) / 2,
    },
  );
  expect(hitNarrowAccount).toBe("Account");

  await page.getByTestId("title-menu-trigger").click();
  await expect(page.getByTestId("title-menu-edit-markup")).toHaveCount(0);
  await expect(page.getByTestId("pdf-editor")).toHaveCount(0);
  await expect(page.getByTestId("pill-approvals")).toHaveText("Review requested");
});

test("D3. Library fills the window even when the list is short", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 1000 });
  await devSignIn(page, uniqueEmail("alice-height"));
  await page.goto("/?scope=shared");
  await expect(page.locator("h1")).toHaveText("Shared with me");

  const shellHeight = await page.evaluate(
    () => document.querySelector("main > div")?.getBoundingClientRect().height ?? 0,
  );
  expect(Math.round(shellHeight)).toBe(1000);
});
