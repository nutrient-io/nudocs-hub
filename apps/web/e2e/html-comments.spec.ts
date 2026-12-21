import type { Page } from "@playwright/test";
import {
  agentAddVersion,
  agentPublishHtml,
  agentStartThread,
  devSignIn,
  expect,
  innerLocator,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

async function openVisibilityFlyout(page: Page) {
  const flyout = page.getByTestId("dock-visibility-flyout");
  if (await flyout.isVisible()) return flyout;
  await page.getByTestId("dock-visibility-toggle").click();
  await expect(flyout).toBeVisible();
  return flyout;
}

test("a commenter's pin follows its HTML element across scrolling, reflow and a reload", async ({
  page,
  person,
  request,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const token = await sessionToken(page);
  const html = `<!doctype html><style>
    body { margin: 0; min-height: 1800px }
    main { padding-top: 250px; width: min(60%, 820px); margin: auto }
    #target { display: block; padding: 18px; background: lightblue }
  </style>
  <main><section id="review"><span id="target">Revenue forecast</span></section></main>
  <noscript><p>Static fallback</p></noscript>
  <script>document.getElementById("target").textContent = "Uploaded script ran"</script>`;
  const pub = await agentPublishHtml(request, token, { title: "Forecast", html, data_class: "confidential" });
  const url = `/i/${pub.item.id}`;
  const reviewer = await person("reviewer");
  const reader = await person("reader");
  await shareWith(page, pub.item.id, [
    { email: reviewer.email, role: "commenter" },
    { email: reader.email, role: "viewer" },
  ]);
  const review = reviewer.page;
  await review.goto(url);
  const artifact = await waitForArtifact(review);
  await expect(innerLocator(review).getByText("Static fallback")).toBeVisible();
  const target = innerLocator(review).locator("#target");
  await expect(target).toHaveText("Revenue forecast");
  await review.getByRole("button", { name: "Add comment on page" }).click();
  await target.click({ position: { x: 70, y: 22 } });
  const composer = review.getByRole("dialog", { name: "New page comment" });
  await expect(composer.getByRole("textbox", { name: "Comment" })).toBeFocused();
  await composer.getByRole("textbox", { name: "Comment" }).fill("Can we link to the source?");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();
  const thread = review.getByRole("dialog", { name: "Page comment thread" });
  await expect(thread.getByText("Can we link to the source?")).toBeVisible();
  // An IME-composing Escape inside the page-thread editor must not dismiss the popover.
  await thread.getByRole("button", { name: "Edit comment 1" }).click();
  const popoverEdit = thread.getByRole("textbox", { name: "Edit comment 1" });
  await expect(popoverEdit).toBeFocused();
  await popoverEdit.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }),
    );
  });
  await expect(popoverEdit).toBeVisible();
  await review.keyboard.press("Escape");
  await expect(popoverEdit).toHaveCount(0);
  await expect(thread).toBeVisible();
  const reply = thread.getByRole("textbox", { name: "Reply" });
  await reply.fill("Added to the next version.");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.getByText("Added to the next version.")).toBeVisible();
  await thread.getByRole("button", { name: "Close comment" }).click();

  const pin = review.getByTestId("page-comment-pin");
  const highlight = review.getByTestId("page-comment-highlight");
  await openVisibilityFlyout(review);
  const showPins = review.getByRole("radio", { name: "Show comment pins" });
  const strongHighlight = review.getByRole("radio", { name: "Highlight commented elements" });
  const hidePins = review.getByRole("radio", { name: "Hide comment pins" });
  await expect(showPins).toBeChecked();
  await expect(highlight).toHaveCount(0);
  await showPins.focus();
  await showPins.press("ArrowRight");
  await expect(strongHighlight).toBeChecked();
  const highlightError = async () => {
    const box = await highlight.boundingBox();
    const element = await target.boundingBox();
    return box && element
      ? Math.max(
          ...(["x", "y", "width", "height"] as const).map((field) => Math.abs(box[field] - element[field])),
        )
      : Number.POSITIVE_INFINITY;
  };
  await expect.poll(highlightError).toBeLessThan(1);
  const offsetError = async (xRatio: number) => {
    const box = await pin.boundingBox();
    const element = await target.boundingBox();
    return box && element
      ? // The pin's pointed bottom-left corner sits on the spot that was clicked.
        Math.max(
          Math.abs(box.x - element.x - xRatio * element.width),
          Math.abs(box.y + box.height - element.y - 22),
        )
      : Number.POSITIVE_INFINITY;
  };
  const originalWidth = (await target.boundingBox())?.width ?? 0;
  expect(originalWidth).toBeGreaterThan(600);
  const xRatio = 70 / originalWidth;
  await expect.poll(() => offsetError(xRatio)).toBeLessThan(1);
  await artifact.evaluate(() => window.scrollTo(0, 100));
  await review.setViewportSize({ width: 900, height: 750 });
  await expect.poll(async () => (await target.boundingBox())?.width).toBeLessThan(600);
  await expect.poll(() => offsetError(xRatio)).toBeLessThan(1);
  await expect.poll(highlightError).toBeLessThan(1);
  await artifact.evaluate(() => window.scrollTo(0, 500));
  await expect(pin).toHaveCount(0);
  await expect(highlight).toHaveCount(0);
  await artifact.evaluate(() => window.scrollTo(0, 100));
  await expect(highlight).toBeVisible();
  await openVisibilityFlyout(review);
  await hidePins.check();
  await expect(pin).toHaveCount(0);
  await expect(highlight).toHaveCount(0);
  await artifact.evaluate(() => window.scrollTo(0, 500));
  // Show on page keeps the sidebar open: the card is selected and its element outlined, even
  // with pins hidden. Closing the sidebar lets go of it.
  await review.getByTestId("pill-comments").click();
  await review.getByRole("button", { name: "Show on page" }).click();
  const card = review
    .getByTestId("comments-panel")
    .getByTestId("thread")
    .filter({ hasText: "Can we link to the source?" });
  await expect(card).toHaveAttribute("data-focused", "true");
  await expect(highlight).toBeVisible();
  await expect(thread).toHaveCount(0);
  await openVisibilityFlyout(review);
  await expect(hidePins).toBeChecked();
  await review.getByTestId("close-chrome").click();
  await expect(highlight).toHaveCount(0);
  await openVisibilityFlyout(review);
  await showPins.check();
  await expect(pin).toBeVisible();

  await reader.page.goto(url);
  await reader.page.getByTestId("page-comment-pin").click();
  const readerThread = reader.page.getByRole("dialog", { name: "Page comment thread" });
  await expect(readerThread.getByText("Added to the next version.")).toBeVisible();
  await expect(readerThread.getByRole("textbox", { name: "Reply" })).toHaveCount(0);
  await expect(reader.page.getByRole("button", { name: "Add comment on page" })).toHaveCount(0);
  await openVisibilityFlyout(reader.page);
  await reader.page.getByRole("radio", { name: "Hide comment pins" }).check();
  await expect(readerThread).toHaveCount(0);
  await expect(reader.page.getByTestId("page-comment-pin")).toHaveCount(0);

  await agentAddVersion(request, token, pub.item.id, html, "New forecast");
  await review.reload();
  await expect(review.getByRole("button", { name: "Add comment on page" })).toBeVisible();
  await expect(pin).toHaveCount(0);
  await review.goto(`${url}?v=${pub.version.id}`);
  await pin.click();
  await expect(thread.getByText("Can we link to the source?")).toBeVisible();
});

test.describe("coarse input placement", () => {
  test.use({ hasTouch: true });

  test("a tap picks a heading exactly once and never activates a button in pin mode", async ({
    page,
    request,
  }) => {
    await devSignIn(page, uniqueEmail("touch"));
    const pub = await agentPublishHtml(request, await sessionToken(page), {
      title: "Campaign review",
      html: `<h1 style="padding:40px">Campaign recap</h1>
        <button ontouchstart="this.textContent='Started'" ontouchend="this.textContent='Ended'"
          onclick="this.textContent=42">Send report</button>`,
    });
    await page.goto(`/i/${pub.item.id}`);
    const frame = await waitForArtifact(page);
    const add = page.getByRole("button", { name: "Add comment on page" });
    const composer = page.getByRole("dialog", { name: "New page comment" });
    const button = innerLocator(page).getByRole("button");
    for (const target of [innerLocator(page).getByRole("heading"), button]) {
      await add.tap();
      await expect
        .poll(() => frame.evaluate(() => getComputedStyle(document.documentElement).cursor))
        .toBe("pointer");
      await target.tap();
      await expect(composer).toHaveCount(1);
      await expect(composer.getByRole("textbox")).toBeVisible();
      await expect(button).toHaveText("Send report");
      await composer.getByRole("button", { name: "Close comment" }).tap();
    }
    await button.tap();
    await expect(button).toHaveText("42");
  });
});

test("placement intercepts an interactive click and resolved pins can be revisited from Comments", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Interactive review",
    html: `<button style="margin:100px" onclick="this.textContent='Activated'">Run action</button>`,
  });
  await page.goto(`/i/${pub.item.id}`);
  const add = page.getByRole("button", { name: "Add comment on page" });
  await add.click();
  await expect(add).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(add).toHaveAttribute("aria-pressed", "false");

  await add.click();
  const artifact = await waitForArtifact(page);
  await expect
    .poll(() => artifact.evaluate(() => getComputedStyle(document.documentElement).cursor))
    .toBe("crosshair");
  await page.mouse.click(100, 60);
  const composer = page.getByRole("dialog", { name: "New page comment" });
  await expect(composer.getByRole("textbox")).toBeFocused();
  await composer.getByRole("button", { name: "Close comment" }).click();

  // With the Comments sidebar open, the page still takes a pin, and the comment is written,
  // resolved, reopened, edited and deleted in the sidebar, which stays open throughout.
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  await expect(panel).toBeVisible();
  await add.click();
  await expect(add).toHaveAttribute("aria-pressed", "true");
  const action = innerLocator(page).getByRole("button", { name: "Run action" });
  await action.click();
  await expect(action).toBeVisible();
  const sidebarComposer = panel.getByTestId("new-thread");
  // The unpinned composer is still mounted until the iframe reports the new anchor.
  // Wait for the pinned editor instead of also matching “New comment on version 1”.
  await sidebarComposer.getByRole("textbox", { name: "Comment", exact: true }).fill("Update this label.");
  await sidebarComposer.getByRole("button", { name: "Comment", exact: true }).click();
  const created = panel.getByTestId("thread").filter({ hasText: "Update this label." });
  await expect(created).toHaveAttribute("data-focused", "true");
  // The card by its thread id: its text changes when the comment is edited.
  const card = panel.locator(`[data-thread-id="${await created.getAttribute("data-thread-id")}"]`);
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Page comment thread" })).toHaveCount(0);
  const pin = page.getByTestId("page-comment-pin");
  await expect(pin).toHaveCount(1);
  // A click elsewhere on the page clears the selection; the pin selects its card again.
  await page.mouse.click(40, 400);
  await expect(card).not.toHaveAttribute("data-focused", "true");
  await pin.click();
  await expect(card).toHaveAttribute("data-focused", "true");
  await card.getByRole("button", { name: "Resolve" }).click();
  await expect(pin).toHaveCount(0);
  await action.click();
  await expect(innerLocator(page).getByRole("button", { name: "Activated" })).toBeVisible();
  await panel.getByRole("button", { name: "Show resolved threads" }).click();
  await expect(card.getByTestId("thread-resolved")).toBeVisible();
  await card.getByRole("button", { name: "Reopen" }).click();
  await expect(pin).toBeVisible();
  await card.getByRole("button", { name: "Edit comment 1" }).click();
  await card.getByRole("textbox", { name: "Edit comment 1" }).fill("Use a clearer label.");
  await card.getByRole("button", { name: "Save comment" }).click();
  await expect(panel.getByText("Use a clearer label.")).toBeVisible();
  await card.getByRole("button", { name: "Delete thread" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(pin).toHaveCount(0);
  await expect(panel.getByText("Use a clearer label.")).toHaveCount(0);
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
});

test("a comment on selected text highlights that passage, not its element, and opens from the highlight", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Text Selection Spec",
    html: `<!doctype html><body style="padding:80px;font-family:sans-serif"><p id="copy">Margin was 84.2% in Q3. The target is 84.2% next year.</p></body>`,
  });
  await page.goto(`/i/${pub.item.id}`);
  const artifact = await waitForArtifact(page);
  await expect(page.getByTestId("canvas-dock")).toBeVisible();

  // Select the second "84.2%": the anchor's context must tell it from the first.
  await artifact.evaluate(() => {
    const text = document.getElementById("copy")?.firstChild as Text | null;
    if (!text) throw new Error("missing text node");
    const at = text.data.lastIndexOf("84.2%");
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, at + "84.2%".length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });

  const pill = page.getByTestId("selection-comment-pill");
  await expect(pill).toBeVisible();
  await pill.click();

  // The composer shows the passage once, read-only: no quote box, no element outline.
  const composer = page.getByRole("dialog", { name: "New page comment" });
  await expect(composer.getByTestId("new-thread-passage")).toHaveText("84.2%");
  await expect(composer.getByTestId("new-thread-quote-box")).toHaveCount(0);
  await expect(page.getByTestId("page-comment-highlight")).toHaveCount(0);
  await composer.getByRole("textbox", { name: "Comment" }).fill("Is this still the target?");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();

  // The passage is highlighted beside the popover, so the popover does not repeat it.
  const thread = page.getByRole("dialog", { name: "Page comment thread" });
  await expect(thread.getByText("Is this still the target?")).toBeVisible();
  await expect(thread.getByTestId("thread-quote")).toHaveCount(0);
  await expect(thread.getByText("Is this still the target?")).toBeVisible();
  await thread.getByRole("button", { name: "Close comment" }).click();
  await expect(thread).toHaveCount(0);

  // A marker at the end of the passage instead of a pin, and the exact passage highlighted, also
  // after a reload. A browser without the Highlight API cannot tint it: its marker stays grown.
  const highlighted = (frame: typeof artifact) =>
    frame.evaluate(() =>
      typeof Highlight === "function" && CSS.highlights
        ? ([...(CSS.highlights.get("ah-comment") ?? [])] as Range[]).map((r) => ({
            text: r.toString(),
            at: r.startOffset,
          }))
        : "unsupported",
    );
  const second = "Margin was 84.2% in Q3. The target is ".length;
  const marker = page.getByTestId("page-comment-marker");
  await expect(marker).toHaveCount(1);
  await expect(page.getByTestId("page-comment-pin")).toHaveCount(0);
  const tinted = (await highlighted(artifact)) !== "unsupported";
  if (tinted) await expect.poll(() => highlighted(artifact)).toEqual([{ text: "84.2%", at: second }]);
  else await expect(marker).toHaveAttribute("data-expanded", "true");
  await page.reload();
  const reloaded = await waitForArtifact(page);
  await expect(marker).toHaveCount(1);
  if (tinted) await expect.poll(() => highlighted(reloaded)).toEqual([{ text: "84.2%", at: second }]);

  // Clicking the highlighted words opens the thread.
  const point = await reloaded.evaluate((at) => {
    const text = document.getElementById("copy")?.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, at + "84.2%".length);
    const r = range.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, second);
  const frame = await (await reloaded.frameElement()).boundingBox();
  if (!frame) throw new Error("artifact frame has no box");
  await page.mouse.click(frame.x + point.x, frame.y + point.y);
  await expect(
    page.getByRole("dialog", { name: "Page comment thread" }).getByText("Is this still the target?"),
  ).toBeVisible();

  // A click anywhere else on the page closes it.
  await page.mouse.click(frame.x + 20, frame.y + frame.height - 20);
  await expect(page.getByRole("dialog", { name: "Page comment thread" })).toHaveCount(0);

  // A new comment closes the same way while empty, but not once something is typed in it.
  const selectFirst = () =>
    reloaded.evaluate(() => {
      const text = document.getElementById("copy")?.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, "Margin".length);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
    });
  await selectFirst();
  await page.getByTestId("selection-comment-pill").click();
  const draft = page.getByRole("dialog", { name: "New page comment" });
  await expect(draft).toBeVisible();
  await page.mouse.click(frame.x + 20, frame.y + frame.height - 20);
  await expect(draft).toHaveCount(0);
  await selectFirst();
  await page.getByTestId("selection-comment-pill").click();
  await draft.getByRole("textbox", { name: "Comment" }).fill("half-written");
  await page.mouse.click(frame.x + 20, frame.y + frame.height - 20);
  await page.waitForTimeout(300);
  await expect(draft.getByRole("textbox", { name: "Comment" })).toHaveValue("half-written");
});

test("with the Comments sidebar open, selected text is commented on there, highlights select their card, and a passage that is not on the page says so", async ({
  page,
  request,
}) => {
  await devSignIn(page, uniqueEmail("owner"));
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Sidebar Spec",
    html: `<!doctype html><body style="padding:80px;font-family:sans-serif"><p id="copy">Churn fell to 2.1% after the pricing change.</p></body>`,
  });
  await agentStartThread(request, token, pub.item.id, { body: "Source?", quote: "fell to 2.1%" });
  await agentStartThread(request, token, pub.item.id, {
    body: "Old note",
    quote: "This sentence was removed",
  });
  await page.goto(`/i/${pub.item.id}`);
  const artifact = await waitForArtifact(page);
  await page.getByTestId("pill-comments").click();
  const panel = page.getByTestId("comments-panel");
  const found = panel.getByTestId("thread").filter({ hasText: "Source?" });
  const gone = panel.getByTestId("thread").filter({ hasText: "Old note" });

  // The passage that is not on the page says so, and offers no Show on page.
  await expect(gone.getByTestId("thread-passage-missing")).toBeVisible();
  await expect(gone.getByRole("button", { name: "Show on page" })).toHaveCount(0);
  await expect(found.getByTestId("thread-passage-missing")).toHaveCount(0);
  await expect(found.getByRole("button", { name: "Show on page" })).toBeVisible();
  await expect(page.getByTestId("page-comment-marker")).toHaveCount(1);

  // Clicking the highlighted words selects their card; the sidebar stays open.
  const frame = await (await artifact.frameElement()).boundingBox();
  if (!frame) throw new Error("artifact frame has no box");
  const centre = (from: string) =>
    artifact.evaluate((word) => {
      const text = document.getElementById("copy")?.firstChild as Text;
      const at = text.data.indexOf(word);
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + word.length);
      const r = range.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, from);
  const words = await centre("2.1%");
  await page.mouse.click(frame.x + words.x, frame.y + words.y);
  await expect(found).toHaveAttribute("data-focused", "true");
  await expect(page.getByRole("dialog", { name: "Page comment thread" })).toHaveCount(0);

  // Selecting text with the sidebar open: the new comment is written in the sidebar.
  await artifact.evaluate(() => {
    const text = document.getElementById("copy")?.firstChild as Text;
    const at = text.data.indexOf("pricing change");
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, at + "pricing change".length);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  });
  await page.getByTestId("selection-comment-pill").click();
  const composer = panel.getByTestId("new-thread");
  await expect(composer.getByTestId("new-thread-passage")).toHaveText("pricing change");
  await composer.getByRole("textbox", { name: "Comment" }).fill("Which change?");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();
  const added = panel.getByTestId("thread").filter({ hasText: "Which change?" });
  await expect(added).toHaveAttribute("data-focused", "true");
  await expect(page.getByTestId("page-comment-marker")).toHaveCount(2);
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
});
