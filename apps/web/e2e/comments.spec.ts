import type { Page } from "@playwright/test";
import { APP_ORIGIN } from "./env";
import {
  type ApiThread,
  agentAddVersion,
  agentPublishHtml,
  agentReply,
  agentStartThread,
  CLI_AGENT_NAME,
  devSignIn,
  expect,
  innerLocator,
  localPart,
  receiptShot,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const V1 = "<!doctype html><title>c</title><h1 id='out'>VERSION ONE</h1>";
const V2 = "<!doctype html><title>c</title><h1 id='out'>VERSION TWO</h1>";
const SESSION_WRITE = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };

const commentsBtn = (page: Page) => page.getByTestId("pill-comments");
const historyBtn = (page: Page) => page.getByTestId("toggle-chrome");
// Only the History sidebar holds the Versions tab.
const versionsTab = (page: Page) => page.getByRole("tab", { name: /^Versions/ });

/** Opens the item and its dedicated Comments sidebar; waits for the list (or the empty state). */
async function openComments(page: Page, itemId: string, opts: { versionId?: string } = {}) {
  await page.goto(`/i/${itemId}${opts.versionId ? `?v=${opts.versionId}` : ""}`);
  await waitForArtifact(page);
  await commentsBtn(page).click();
  await expect(page.getByTestId("comments-panel")).toBeVisible();
  return page.getByTestId("comments-panel");
}

/** Counts this page's GET requests that list the item's comments (each one is audited). */
function countLists(page: Page, itemId: string) {
  const seen = { n: 0 };
  const path = `/api/items/${itemId}/comments`;
  page.on("request", (r) => {
    if (r.method() === "GET" && new URL(r.url()).pathname === path) seen.n++;
  });
  return seen;
}

/** Counts this page's GET requests for the item's (unaudited) comment activity marker. */
function countProbes(page: Page, itemId: string) {
  const seen = { n: 0 };
  const path = `/api/items/${itemId}/comments/activity`;
  page.on("request", (r) => {
    if (r.method() === "GET" && new URL(r.url()).pathname === path) seen.n++;
  });
  return seen;
}

/** The Comments tab's poll interval (COMMENT_ACTIVITY_POLL_MS). */
const POLL_MS = 15_000;

/**
 * Installs the test clock and counts the page's pending poll timers (setTimeout with the poll's
 * delay). The tab arms its next poll only after it has handled the previous answer, which can be
 * after the test saw that answer on the network: nextPoll waits for the arming before it moves
 * the clock, or the jump would land before the timer exists.
 */
async function installClock(page: Page) {
  await page.clock.install();
  // Registered after the clock's own script, so it wraps the clock's setTimeout.
  await page.addInitScript((pollMs) => {
    const pending = new Set<number>();
    const set = window.setTimeout.bind(window);
    const clear = window.clearTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay !== pollMs || typeof handler !== "function") return set(handler, delay, ...args);
      const id: number = set(
        (...a: unknown[]) => {
          pending.delete(id);
          handler(...a);
        },
        delay,
        ...args,
      );
      pending.add(id);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      if (id !== undefined) pending.delete(id);
      clear(id);
    }) as typeof window.clearTimeout;
    (window as unknown as { __pendingPolls: () => number }).__pendingPolls = () => pending.size;
  }, POLL_MS);
}

/** Moves the page's clock past one poll and waits for that poll's answer (asserted, not a timeout). */
async function nextPoll(page: Page, itemId: string) {
  // The next poll is armed before the clock moves (installClock).
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __pendingPolls?: () => number }).__pendingPolls?.() ?? 1),
    )
    .toBeGreaterThan(0);
  const path = `/api/items/${itemId}/comments/activity`;
  const answered = page
    .waitForResponse((r) => new URL(r.url()).pathname === path, { timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
  await page.clock.fastForward(POLL_MS);
  expect(await answered, "the tab polled once the clock passed 15 s").toBe(true);
}

/** Makes the page report itself hidden or shown, as switching browser tabs would. */
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (h ? "hidden" : "visible"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

/** The body text exactly as the DOM holds it (toHaveText would normalise whitespace). */
const bodyTexts = (page: Page) =>
  page.getByTestId("comment-body").evaluateAll((els) => els.map((e) => e.textContent));

test.describe.configure({ mode: "parallel" });

test("11. comments by role: the owner starts a thread, a commenter replies and resolves, a viewer only reads, an outsider gets not-found", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Quarterly numbers", html: V1 });
  const bob = await person("bob");
  const carol = await person("carol");
  const dave = await person("dave");
  await shareWith(page, pub.item.id, [
    { email: bob.email, role: "commenter" },
    { email: carol.email, role: "viewer" },
  ]);

  // Alice (owner): empty, then a thread on version 1. The list is fetched once, when Comments opens.
  const lists = countLists(page, pub.item.id);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (0 open)");
  expect(lists.n, "nothing is listed before Comments is opened").toBe(0);
  await commentsBtn(page).click();
  const panel = page.getByTestId("comments-panel");
  await expect(panel.getByText("No comments yet")).toBeVisible();
  await panel.getByLabel("New comment on version 1").fill("The EMEA total looks wrong.\nShould be 14.");
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  const thread = panel.getByTestId("thread");
  await expect(thread).toHaveCount(1);
  await expect(thread).toHaveAttribute("data-state", "open");
  await expect(thread.getByTestId("thread-version")).toHaveText("On version 1");
  await expect(thread.getByTestId("comment")).toContainText(localPart(alice));
  expect(await bodyTexts(page)).toEqual(["The EMEA total looks wrong.\nShould be 14."]);
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (1 open)");
  await expect(panel.getByText("No comments yet")).toHaveCount(0);
  // Switching to History and back does not list again; the write updated the list from its response.
  await historyBtn(page).click();
  await commentsBtn(page).click();
  await expect(thread).toHaveCount(1);
  expect(lists.n, "one list for Comments, none after the write or panel switch").toBe(1);
  await receiptShot(page, "comments-open-thread");
  // Leaving the item page inside the app (no reload) drops the list; coming back and opening
  // Comments lists again, once.
  await page.getByTestId("item-back-to-library").click();
  await page.getByTestId("library-table").getByRole("link", { name: "Quarterly numbers" }).click();
  await waitForArtifact(page);
  await commentsBtn(page).click();
  await expect(thread).toHaveCount(1);
  expect(lists.n, "a fresh visit lists again").toBe(2);

  // Bob (commenter) sees it, replies and resolves.
  const b = await openComments(bob.page, pub.item.id);
  await expect(commentsBtn(bob.page)).toHaveAttribute("aria-label", "Comments (1 open)");
  const bobThread = b.getByTestId("thread");
  await expect(bobThread.getByTestId("comment")).toHaveCount(1);
  await bobThread.getByLabel("Reply").fill("Fixed in the next draft.");
  await bobThread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(bobThread.getByTestId("comment")).toHaveCount(2);
  await expect(bobThread.getByTestId("comment").nth(1)).toContainText(localPart(bob.email));
  await bobThread.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(b.getByTestId("thread")).toHaveCount(0); // resolved threads are collapsed
  await expect(b.getByText("No open threads.")).toBeVisible();
  await expect(commentsBtn(bob.page)).toHaveAttribute("aria-label", "Comments (0 open)");
  await b.getByRole("button", { name: "Show resolved threads" }).click();
  const resolved = b.getByTestId("thread");
  await expect(resolved).toHaveAttribute("data-state", "resolved");
  await expect(resolved.getByTestId("thread-resolved")).toContainText(`Resolved by ${localPart(bob.email)}`);
  await expect(resolved.getByText("This thread is resolved: replying reopens it.")).toBeVisible();
  await expect(resolved.getByLabel("Reply")).toHaveAccessibleDescription(
    "This thread is resolved: replying reopens it.",
  );
  await receiptShot(bob.page, "comments-resolved-thread");

  // Carol (viewer) reads both comments, has no composer, reply box or resolve button.
  const c = await openComments(carol.page, pub.item.id);
  await expect(c.getByTestId("comments-read-only")).toContainText(
    "You can read these comments but not add to them: your role on this item is viewer.",
  );
  await expect(c.getByTestId("new-thread")).toHaveCount(0);
  await c.getByRole("button", { name: "Show resolved threads" }).click();
  const carolThread = c.getByTestId("thread");
  await expect(carolThread.getByTestId("comment")).toHaveCount(2);
  await expect(carolThread.getByLabel("Reply")).toHaveCount(0);
  await expect(carolThread.getByRole("button", { name: /^(Resolve|Reopen)$/ })).toHaveCount(0);
  await expect(carolThread.getByRole("button", { name: /^Delete comment/ })).toHaveCount(0);
  await receiptShot(carol.page, "comments-viewer-read-only");

  // The API refuses the viewer's writes (403), whatever the page shows.
  const threadId = (await carolThread.getAttribute("data-thread-id")) ?? "";
  const write = await carol.page.request.post(`/api/items/${pub.item.id}/comments`, {
    headers: SESSION_WRITE,
    data: { body: "can I?" },
  });
  expect(write.status()).toBe(403);
  const replyRes = await carol.page.request.post(`/api/items/${pub.item.id}/comments/${threadId}/replies`, {
    headers: SESSION_WRITE,
    data: { body: "can I?" },
  });
  expect(replyRes.status()).toBe(403);
  const reopen = await carol.page.request.put(`/api/items/${pub.item.id}/comments/${threadId}/resolved`, {
    headers: SESSION_WRITE,
    data: { resolved: false },
  });
  expect(reopen.status()).toBe(403);

  // Dave (not shared): the page is not-found, and so are the comments.
  await dave.page.goto(`/i/${pub.item.id}`);
  await expect(dave.page.getByTestId("not-found")).toBeVisible();
  const daveList = await dave.page.request.get(`/api/items/${pub.item.id}/comments`);
  expect(daveList.status()).toBe(404);
  expect(await daveList.json()).toEqual({ error: { code: "not_found", message: "not found" } });

  // Alice's Activity says what happened, in words.
  await historyBtn(page).click();
  await page.getByRole("tab", { name: "Activity" }).click();
  const activity = page.getByTestId("activity-list");
  await expect(activity).toContainText(`${localPart(bob.email)} resolved a thread`);
  await expect(activity).toContainText(`${localPart(bob.email)} replied (comment 2)`);
  await expect(activity).toContainText(`${localPart(alice)} started a thread on version 1 (comment 1)`);
  await expect(activity).toContainText(`${localPart(carol.email)} was denied: their role does not allow it`);

  // Alice reopens Bob's resolved thread without replying: after Refresh, Bob's card says so.
  const reopenedRes = await page.request.put(`/api/items/${pub.item.id}/comments/${threadId}/resolved`, {
    headers: SESSION_WRITE,
    data: { resolved: false },
  });
  expect(reopenedRes.status()).toBe(200);
  await b.getByRole("button", { name: "Refresh", exact: true }).click();
  const bobReopened = b.getByTestId("thread");
  await expect(bobReopened).toHaveAttribute("data-state", "open");
  await expect(bobReopened.getByTestId("thread-reopened")).toContainText(`Reopened by ${localPart(alice)}`);
  await expect(bobReopened.getByTestId("thread-reopened")).toContainText("no reply yet");
  await receiptShot(bob.page, "comments-reopened-thread");
  // Bob's reply answers it: the line goes.
  await bobReopened.getByLabel("Reply").fill("Looking again.");
  await bobReopened.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(bobReopened.getByTestId("comment")).toHaveCount(3);
  await expect(bobReopened.getByTestId("thread-reopened")).toHaveCount(0);
});

test("12. edit and delete comments, then delete the thread", async ({ page, request, person }) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Draft for review", html: V1 });
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "commenter" }]);

  const a = await openComments(page, pub.item.id);
  await a.getByLabel("New comment on version 1").fill("Alice's note");
  await a.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(a.getByTestId("comment")).toHaveCount(1);

  const b = await openComments(bob.page, pub.item.id);
  const thread = b.getByTestId("thread");
  for (const text of ["Bob's first", "Bob's second"]) {
    await thread.getByLabel("Reply").fill(text);
    await thread.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(thread.getByTestId("comment-body").filter({ hasText: text })).toBeVisible();
  }
  await nextPoll(page, pub.item.id);
  await expect(a.getByTestId("comment-body").filter({ hasText: "Bob's second" })).toHaveCount(1);

  await expect(thread.getByRole("button", { name: "Edit comment 1" })).toHaveCount(0);
  await expect(thread.getByRole("button", { name: "Delete thread" })).toHaveCount(0);
  await thread.getByRole("button", { name: "Edit comment 3" }).click();
  await expect(thread.getByRole("textbox", { name: "Edit comment 3" })).toHaveValue("Bob's second");
  await thread.getByRole("textbox", { name: "Edit comment 3" }).fill("Bob's revised second");
  await thread.getByRole("button", { name: "Save comment" }).click();
  await expect(thread.getByTestId("comment-body").filter({ hasText: "Bob's revised second" })).toBeVisible();
  await expect(thread.locator('[data-number="3"]')).toContainText("Edited");
  await nextPoll(page, pub.item.id);
  await expect(a.getByTestId("comment-body").filter({ hasText: "Bob's revised second" })).toHaveCount(1);

  // Bob may delete his own (2 and 3), not Alice's (1).
  await expect(thread.getByRole("button", { name: "Delete comment 1" })).toHaveCount(0);
  await expect(thread.getByRole("button", { name: "Delete comment 2" })).toBeVisible();
  await expect(thread.getByRole("button", { name: "Delete comment 3" })).toBeVisible();
  await thread.getByRole("button", { name: "Delete comment 2" }).click();
  const confirm = bob.page.getByTestId("confirm-dialog");
  await expect(confirm).toContainText("Delete comment 2?");
  await expect(confirm).toContainText("This cannot be undone");
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  const second = thread.locator('[data-testid="comment"][data-number="2"]');
  await expect(second.getByTestId("comment-deleted")).toHaveText("comment deleted");
  await expect(second.getByRole("button", { name: /^Delete/ })).toHaveCount(0);
  await expect(thread.getByTestId("comment")).toHaveCount(3); // the deleted one keeps its place

  // The API refuses Bob deleting Alice's comment.
  const threadId = (await thread.getAttribute("data-thread-id")) ?? "";
  const list = (await (await bob.page.request.get(`/api/items/${pub.item.id}/comments`)).json()) as {
    threads: ApiThread[];
  };
  const first = list.threads[0]?.comments[0];
  expect(first?.number).toBe(1);
  const refused = await bob.page.request.delete(
    `/api/items/${pub.item.id}/comments/${threadId}/comments/${first?.id}`,
    { headers: SESSION_WRITE },
  );
  expect(refused.status()).toBe(403);

  // Alice (owner) refreshes and may delete Bob's remaining comment and her own.
  await a.getByTestId("comments-refresh").click();
  const aThread = a.getByTestId("thread");
  await expect(aThread.getByTestId("comment")).toHaveCount(3);
  await expect(aThread.getByTestId("comment-body").filter({ hasText: "Bob's revised second" })).toBeVisible();
  await expect(aThread.getByRole("button", { name: "Edit comment 3" })).toHaveCount(0);
  await expect(aThread.getByRole("button", { name: "Delete comment 1" })).toBeVisible();
  await expect(aThread.getByRole("button", { name: "Delete comment 2" })).toHaveCount(0); // already deleted
  await expect(aThread.getByRole("button", { name: "Delete comment 3" })).toBeVisible(); // Bob's
  await aThread.getByRole("button", { name: "Delete comment 3" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(aThread.getByTestId("comment")).toHaveCount(1);
  expect(await bodyTexts(page)).toEqual(["Alice's note"]);
  await aThread.getByRole("button", { name: "Delete thread" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await expect(aThread).toHaveCount(0);
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (0 open)");
});

test("13. a thread started on version 1 is outdated once an agent publishes version 2, and links back to version 1", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Moving target", html: V1 });

  const panel = await openComments(page, pub.item.id);
  await panel.getByLabel("New comment on version 1").fill("About the heading");
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  const thread = panel.getByTestId("thread");
  await expect(thread.getByTestId("thread-version")).toHaveText("On version 1");
  await expect(thread.getByText("Outdated")).toHaveCount(0);

  await agentAddVersion(request, token, pub.item.id, V2, "second draft");
  await panel.getByTestId("comments-refresh").click();
  await expect(page.getByTestId("version-chip")).toHaveText("v2");
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION TWO");
  await expect(thread.getByText("Outdated")).toBeVisible();
  await expect(panel.getByLabel("New comment on version 2")).toBeVisible();

  // The link opens the thread's version; there it is not outdated.
  await thread.getByRole("link", { name: "Open version 1" }).click();
  await expect(page).toHaveURL(new RegExp(`/i/${pub.item.id}\\?v=${pub.version.id}$`));
  await expect(page.getByTestId("version-banner")).toContainText("You are viewing version 1 of 2");
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION ONE");
  await expect(thread.getByText("Outdated")).toHaveCount(0);
  await expect(thread.getByRole("link", { name: "Open version 1" })).toHaveCount(0);
  await expect(panel.getByLabel("New comment on version 1")).toBeVisible();
});

test("14. the loop: an agent waits, the person comments, the wait returns it, the agent adds a version and replies; after Refresh the person sees both", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Regional report", html: V1 });

  // The agent starts waiting before anyone has commented.
  let settled = false;
  const waiting = request
    .get(`${APP_ORIGIN}/api/cli/items/${pub.item.id}/comments/wait?timeout_seconds=40`, {
      headers: token,
      timeout: 50_000,
    })
    .finally(() => {
      settled = true;
    });

  const panel = await openComments(page, pub.item.id);
  await expect(panel.getByText("No comments yet")).toBeVisible();
  expect(settled, "the wait is still blocked before the comment").toBe(false);
  const text = "EMEA should be 14, not 12.";
  await panel.getByLabel("New comment on version 1").fill(text);
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(panel.getByTestId("thread")).toHaveCount(1);

  const res = await waiting;
  expect(res.status()).toBe(200);
  const got = (await res.json()) as { feedback: ApiThread[]; timed_out: boolean; wait_cursor: string };
  expect(got.timed_out).toBe(false);
  expect(got.feedback).toHaveLength(1);
  expect(got.feedback[0]?.comments.map((c) => c.body)).toEqual([text]);
  const threadId = got.feedback[0]?.id ?? "";

  // The agent addresses it: a new version, then a reply.
  await agentAddVersion(request, token, pub.item.id, V2, "EMEA corrected");
  await agentReply(request, token, pub.item.id, threadId, "Fixed in version 2: EMEA is 14 now.");

  // Refresh shows it at once (the panel's own poll would list it within 15 s: test 21), and the
  // versions with it.
  await expect(page.getByTestId("version-chip")).toHaveText("v1");
  await panel.getByTestId("comments-refresh").click();
  const thread = panel.getByTestId("thread");
  await expect(thread.getByTestId("comment")).toHaveCount(2);
  const reply = thread.getByTestId("comment").nth(1);
  await expect(reply).toContainText(`${localPart(alice)} via ${CLI_AGENT_NAME}`);
  await expect(reply.getByTestId("comment-body")).toHaveText("Fixed in version 2: EMEA is 14 now.");
  await expect(page.getByTestId("version-chip")).toHaveText("v2");
  await waitForArtifact(page);
  await expect(innerLocator(page).locator("#out")).toHaveText("VERSION TWO");
  await expect(thread.getByText("Outdated")).toBeVisible();
  await receiptShot(page, "comments-agent-reply");
  await historyBtn(page).click();
  await expect(versionsTab(page)).toHaveText("Versions (2)");
  await expect(page.getByTestId("version-row").first()).toContainText("EMEA corrected");
  await expect(page.getByTestId("version-row").first()).toContainText(`· ${CLI_AGENT_NAME}`);
});

test("15. comment text with HTML in it is shown as text and nothing runs", async ({
  page,
  request,
  watch,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Hostile comments", html: V1 });
  let dialogs = 0;
  page.on("dialog", (d) => {
    dialogs++;
    void d.dismiss();
  });

  // An agent writes a quote and a body with markup; the person writes one in the browser.
  const agentQuote = "<b>bold?</b><script>window.__quote = 1</script>";
  const agentBody = '<img src="/x-agent" onerror="window.__pwned = 1; alert(1)">';
  await agentStartThread(request, token, pub.item.id, { body: agentBody, quote: agentQuote });
  const personBody =
    '<script>window.__pwned = 2</script>\n<img src=/x-person onerror="alert(2)"> **not bold**';

  const panel = await openComments(page, pub.item.id);
  await panel.getByLabel("New comment on version 1").fill(personBody);
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(panel.getByTestId("thread")).toHaveCount(2);

  // Exactly the text, as text nodes: no element was made from it.
  expect(await bodyTexts(page)).toEqual([agentBody, personBody]);
  await expect(panel.getByTestId("thread-quote")).toHaveText(agentQuote);
  expect(await panel.locator("img, script, b").count()).toBe(0);
  const childElements = await panel
    .locator('[data-testid="comment-body"], [data-testid="thread-quote"]')
    .evaluateAll((els) => els.map((e) => e.childElementCount));
  expect(childElements).toEqual([0, 0, 0]);
  // Line breaks are kept by CSS, not by markup.
  const whiteSpace = await panel
    .getByTestId("comment-body")
    .nth(1)
    .evaluate((e) => getComputedStyle(e).whiteSpace);
  expect(whiteSpace).toBe("pre-wrap");

  // Nothing ran and nothing was fetched.
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__pwned)).toBeUndefined();
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__quote)).toBeUndefined();
  expect(dialogs).toBe(0);
  expect(watch.requests.filter((u) => /\/x-(agent|person)/.test(u))).toEqual([]);
  // The fixture also fails the test on any CSP violation or console error (checked here too).
  expect(watch.problems).toEqual([]);
});

test("16. deleting a thread's first comment removes its quoted passage; deleting a reply does not, and the dialog says which", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Quoted review", html: V1 });
  const quote = "EMEA total: 12";
  const started = await agentStartThread(request, token, pub.item.id, { body: "Should be 14", quote });
  await agentReply(request, token, pub.item.id, started.id, "And the date is wrong");

  const panel = await openComments(page, pub.item.id);
  const thread = panel.getByTestId("thread");
  await expect(thread.getByTestId("thread-quote")).toHaveText(quote);
  const confirm = page.getByTestId("confirm-dialog");

  // A reply: only its text goes, the quote stays.
  await thread.getByRole("button", { name: "Delete comment 2" }).click();
  await expect(confirm.getByTestId("delete-confirm-text")).toHaveText(
    "Its text is removed for everyone who can open this item. A “comment deleted” marker stays while there are later comments. This cannot be undone.",
  );
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(thread.locator('[data-testid="comment"][data-number="2"]')).toHaveCount(0);
  await expect(thread.getByTestId("thread-quote")).toHaveText(quote);

  await thread.getByLabel("Reply").fill("A later reply");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.locator('[data-testid="comment"][data-number="3"]')).toHaveCount(1);
  // The first comment: the dialog names the quoted passage, and it disappears after the delete.
  await thread.getByRole("button", { name: "Delete comment 1" }).click();
  await expect(confirm.getByTestId("delete-confirm-text")).toHaveText(
    "Its text and the thread's quoted passage are removed for everyone who can open this item. A “comment deleted” marker stays while there are later comments. This cannot be undone.",
  );
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(thread.getByTestId("thread-quote"), "the quoted passage is gone from the page").toHaveCount(0);
  // And from the server: a fresh list has no quote.
  const list = (await (await page.request.get(`/api/items/${pub.item.id}/comments`)).json()) as {
    threads: ApiThread[];
  };
  expect(list.threads[0]?.quote).toBeNull();
  await page.getByTestId("comments-refresh").click();
  await expect(thread).toHaveCount(1);
  await expect(thread.getByTestId("thread-quote")).toHaveCount(0);
});

test("19. Resolve says which comments the person saw: a comment that arrived meanwhile is refused with a notice and shown; Resolve again resolves", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Seen before resolve", html: V1 });
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "commenter" }]);
  const started = await agentStartThread(request, token, pub.item.id, { body: "Is EMEA 12 or 14?" });

  // Alice has the thread on screen with #1.
  const lists = countLists(page, pub.item.id);
  const resolveBodies: unknown[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && new URL(r.url()).pathname.endsWith(`/comments/${started.id}/resolved`)) {
      resolveBodies.push(r.postDataJSON());
    }
  });
  const panel = await openComments(page, pub.item.id);
  const thread = panel.getByTestId("thread");
  await expect(thread.getByTestId("comment")).toHaveCount(1);
  expect(lists.n).toBe(1);

  // Bob adds #2 through the API while she reads.
  const late = await bob.page.request.post(`/api/items/${pub.item.id}/comments/${started.id}/replies`, {
    headers: SESSION_WRITE,
    data: { body: "Also: the date in the title is wrong." },
  });
  expect(late.status()).toBe(201);

  // Resolve is refused: the notice, the new comment, still open. The request is checked as soon
  // as its answer is in, before anything on the page.
  const [answer] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith(`/${started.id}/resolved`),
    ),
    thread.getByRole("button", { name: "Resolve", exact: true }).click(),
  ]);
  expect(resolveBodies, "Resolve sent the newest comment number on screen").toEqual([
    { resolved: true, last_seen_comment: 1 },
  ]);
  expect(answer.status(), "the hub refused it").toBe(409);
  await expect(thread.getByTestId("thread-notice")).toContainText("A new comment arrived.");
  await expect(thread.getByTestId("thread-notice")).toContainText("Read it, then resolve again.");
  const second = thread.locator('[data-testid="comment"][data-number="2"]');
  await expect(second.getByTestId("comment-body")).toHaveText("Also: the date in the title is wrong.");
  await expect(thread).toHaveAttribute("data-state", "open");
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (1 open)");
  expect(lists.n, "the refusal listed the comments again, once").toBe(2);
  await receiptShot(page, "resolve-refused-new-comment");

  // Resolve again, now that #2 is on screen: resolved.
  await thread.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(panel.getByText("No open threads.")).toBeVisible();
  expect(resolveBodies[1]).toEqual({ resolved: true, last_seen_comment: 2 });
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (0 open)");
  await panel.getByRole("button", { name: "Show resolved threads" }).click();
  await expect(thread).toHaveAttribute("data-state", "resolved");
  await expect(thread.getByTestId("thread-resolved")).toContainText(`Resolved by ${localPart(alice)}`);
  await expect(thread.getByTestId("thread-notice")).toHaveCount(0);
  await expect(thread.getByTestId("comment")).toHaveCount(2);
  expect(lists.n, "no list after the successful resolve").toBe(2);
  await receiptShot(page, "resolve-after-reading");

  // Reopen sends no last_seen_comment.
  await thread.getByRole("button", { name: "Reopen", exact: true }).click();
  await expect(panel.getByTestId("thread")).toHaveAttribute("data-state", "open");
  expect(resolveBodies[2]).toEqual({ resolved: false });
});

test("21. the Comments tab updates by itself: an agent's reply and thread appear within 15 s without Refresh, one audited list per change and none per poll; nothing is asked while the page is hidden or another tab is shown", async ({
  page,
  request,
}) => {
  // The page's timers run on a clock the test moves forward, so no test waits 15 real seconds.
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Updates by itself", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "First pass done." });

  const lists = countLists(page, pub.item.id);
  const probes = countProbes(page, pub.item.id);
  // The page loads before the agent's second thread: the button's count comes from the first list.
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (1 open)");
  await agentStartThread(request, token, pub.item.id, { body: "Before the tab was opened." });
  await commentsBtn(page).click();
  const panel = page.getByTestId("comments-panel");
  const thread = panel.locator(`[data-thread-id="${first.id}"]`);
  await expect(thread.getByTestId("comment")).toHaveCount(1);
  await expect(panel.getByTestId("thread")).toHaveCount(2);
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (2 open)");
  await expect(panel.getByTestId("comments-live-status")).toHaveText("Live updates");
  expect(lists.n).toBe(1);
  expect(probes.n, "the first poll is 15 s after the list, not at once").toBe(0);

  // A quiet round: no poll before 15 s, one at 15 s, no list.
  await page.clock.fastForward(14_000);
  await page.waitForTimeout(300);
  expect(probes.n, "no poll before 15 s").toBe(0);
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === `/api/items/${pub.item.id}/comments/activity`),
    page.clock.fastForward(1_000),
  ]);
  expect(probes.n).toBe(1);
  expect(lists.n, "nothing changed, nothing listed").toBe(1);

  // The agent replies: the next poll lists once and the reply is on screen, no Refresh pressed.
  await agentReply(request, token, pub.item.id, first.id, "Second pass: EMEA fixed.");
  await nextPoll(page, pub.item.id);
  await expect(thread.getByTestId("comment")).toHaveCount(2);
  await expect(thread.getByTestId("comment").nth(1).getByTestId("comment-body")).toHaveText(
    "Second pass: EMEA fixed.",
  );
  expect(lists.n).toBe(2);

  // A new thread by the agent: listed once, and the button's count follows without an item read.
  await agentStartThread(request, token, pub.item.id, { body: "One more thing." });
  await nextPoll(page, pub.item.id);
  await expect(panel.getByTestId("thread")).toHaveCount(3);
  await expect(commentsBtn(page)).toHaveAttribute("aria-label", "Comments (3 open)");
  expect(lists.n).toBe(3);

  // Alice's own reply updates the list from its answer and the next polls do not list for it.
  await thread.getByLabel("Reply").fill("Thanks.");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.getByTestId("comment")).toHaveCount(3);
  await nextPoll(page, pub.item.id);
  await nextPoll(page, pub.item.id);
  expect(lists.n, "the page's own write is not a change to list for").toBe(3);

  // Hidden: nothing is asked, however long, and a change waits.
  await setHidden(page, true);
  const hiddenAt = probes.n;
  await agentReply(request, token, pub.item.id, first.id, "Written while the page was hidden.");
  await page.clock.fastForward(60_000);
  await page.waitForTimeout(300);
  expect(probes.n, "no poll while hidden").toBe(hiddenAt);
  await expect(thread.getByTestId("comment")).toHaveCount(3);
  // Shown again: it asks at once and lists the change.
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === `/api/items/${pub.item.id}/comments/activity`),
    setHidden(page, false),
  ]);
  await expect(thread.getByTestId("comment")).toHaveCount(4);
  expect(lists.n).toBe(4);

  // History sidebar shown: the Comments panel is gone, and so is the poll.
  await historyBtn(page).click();
  const elsewhere = probes.n;
  await page.clock.fastForward(45_000);
  await page.waitForTimeout(300);
  expect(probes.n, "no poll while another tab is shown").toBe(elsewhere);

  // The audit log has one comment.list per list and nothing for the polls.
  const audit = await page.request.get(`/api/items/${pub.item.id}/audit?limit=100`);
  expect(audit.status()).toBe(200);
  const actions = ((await audit.json()) as { events: { action: string; outcome: string }[] }).events;
  expect(actions.filter((e) => e.action === "comment.list").length).toBe(lists.n);
  expect(actions.filter((e) => e.action === "comment.activity")).toEqual([]);
  await receiptShot(page, "comments-updated-by-themselves");
});

test("21b. the Comments tab's poll when things go wrong: a failed list keeps the comments and is tried again; a probe that returns while the page is hidden lists nothing; an unsent reply survives its thread being resolved by someone else", async ({
  page,
  request,
  watch,
}) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Poll trouble", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "Check the totals." });
  const lists = countLists(page, pub.item.id);
  const panel = await openComments(page, pub.item.id);
  const thread = panel.locator(`[data-thread-id="${first.id}"]`);
  await expect(thread.getByTestId("comment")).toHaveCount(1);
  const listPath = `/api/items/${pub.item.id}/comments`;

  // The list the poll asks for fails (twice: the app tries a 5xx once more): the comments stay,
  // with a notice; the next round lists.
  let failures = 2;
  await page.route(
    (url) => url.pathname === listPath,
    (route) => {
      if (route.request().method() === "GET" && failures > 0) {
        failures--;
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "unavailable", message: "try again" } }),
        });
      }
      return route.continue();
    },
  );
  await agentReply(request, token, pub.item.id, first.id, "Totals fixed.");
  await nextPoll(page, pub.item.id);
  await expect(panel.getByTestId("comments-list-error")).toBeVisible();
  await expect(thread.getByTestId("comment")).toHaveCount(1);
  await nextPoll(page, pub.item.id);
  await expect(thread.getByTestId("comment")).toHaveCount(2);
  await expect(panel.getByTestId("comments-list-error")).toHaveCount(0);
  const afterRetry = lists.n;
  // The two 503s were this test's own: take exactly them (and the browser's console line for each)
  // out of what the fixture checks at the end; anything else still fails the test.
  const injected = (p: string) =>
    p === `HTTP 503 GET ${listPath}` || (p.startsWith("console error: ") && p.includes("status of 503"));
  expect(watch.problems.filter(injected).length).toBeGreaterThanOrEqual(2);
  watch.problems.splice(0, watch.problems.length, ...watch.problems.filter((p) => !injected(p)));

  // A probe still out when the page is hidden: its answer lists nothing; shown again, it lists.
  const activityPath = `/api/items/${pub.item.id}/comments/activity`;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdNext = true;
  await page.route(
    (url) => url.pathname === activityPath,
    async (route) => {
      if (holdNext) {
        holdNext = false;
        await held;
      }
      await route.continue();
    },
  );
  await agentReply(request, token, pub.item.id, first.id, "One more while you were away.");
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === activityPath);
  await page.clock.fastForward(15_000);
  await expect.poll(() => holdNext, { message: "the probe was sent and is held" }).toBe(false);
  await setHidden(page, true);
  release();
  await answered;
  await page.waitForTimeout(300);
  expect(lists.n, "no list while hidden").toBe(afterRetry);
  await setHidden(page, false);
  await expect(thread.getByTestId("comment")).toHaveCount(3);
  expect(lists.n).toBe(afterRetry + 1);

  // An unsent reply, then the agent resolves the thread: the card moves to Resolved, the draft stays.
  await thread.getByLabel("Reply").fill("Half-written answer");
  const resolved = await request.put(
    `${APP_ORIGIN}/api/cli/items/${pub.item.id}/comments/${first.id}/resolved`,
    {
      headers: token,
      data: { resolved: true },
    },
  );
  expect(resolved.status()).toBe(200);
  await nextPoll(page, pub.item.id);
  await expect(panel.getByText("No open threads.")).toBeVisible();
  await panel.getByRole("button", { name: "Show resolved threads" }).click();
  await expect(thread).toHaveAttribute("data-state", "resolved");
  await expect(thread.getByLabel("Reply")).toHaveValue("Half-written answer");
});

test("23. a thread too large for one page of comments comes in parts: the panel says what is not loaded, Load more comments brings the rest into the same card", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Long thread", html: V1 });
  // Five comments of 10000 characters: a page of 40000 holds the oldest four.
  const long = await agentStartThread(request, token, pub.item.id, { body: "a".repeat(10_000) });
  for (let i = 0; i < 4; i++)
    await agentReply(request, token, pub.item.id, long.id, `${i}`.padEnd(10_000, "b"));
  await agentStartThread(request, token, pub.item.id, { body: "A short thread after it." });

  const lists = countLists(page, pub.item.id);
  const panel = await openComments(page, pub.item.id);
  const card = panel.locator(`[data-thread-id="${long.id}"]`);
  await expect(card.getByTestId("comment")).toHaveCount(4);
  await expect(card.getByTestId("thread-more")).toHaveText(
    "1 more comment in this thread is not loaded yet: Load more below. Resolve once it is loaded.",
  );
  await expect(panel.getByTestId("thread")).toHaveCount(1);
  // Not resolved from a card that is not loaded to its end.
  await expect(card.getByRole("button", { name: "Resolve", exact: true })).toBeDisabled();
  await panel.getByRole("button", { name: "Load more comments" }).click();
  await expect(card.getByTestId("comment")).toHaveCount(5);
  await expect(card.locator('[data-testid="comment"][data-number="5"]')).toBeVisible();
  await expect(card.getByTestId("thread-more")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Resolve", exact: true })).toBeEnabled();
  await expect(panel.getByTestId("thread")).toHaveCount(2);
  await expect(panel.getByRole("button", { name: /^Load more/ })).toHaveCount(0);
  expect(lists.n, "one list per page").toBe(2);
});

test("24. a deleted comment does not come back: the reply's own answer arrives after a list that shows it deleted, and its text stays gone", async ({
  page,
  request,
}) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Late answer", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "Check the totals." });
  const panel = await openComments(page, pub.item.id);
  const card = panel.locator(`[data-thread-id="${first.id}"]`);
  await expect(card.getByTestId("comment")).toHaveCount(1);

  // Hold the reply's answer: the hub commits the reply, the page does not hear back yet.
  const replyPath = `/api/items/${pub.item.id}/comments/${first.id}/replies`;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let committed: (id: string) => void = () => {};
  const replyId = new Promise<string>((resolve) => {
    committed = resolve;
  });
  await page.route(
    (url) => url.pathname === replyPath,
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { comment: { id: string } };
      committed(body.comment.id);
      await held;
      await route.fulfill({ response });
    },
  );
  await card.getByLabel("Reply").fill("A reply whose answer is late.");
  await card.getByRole("button", { name: "Reply", exact: true }).click();
  const id = await replyId;

  // Meanwhile the reply is deleted (by Alice's agent, its author), and the next poll updates the list.
  const deleted = await request.delete(
    `${APP_ORIGIN}/api/cli/items/${pub.item.id}/comments/${first.id}/comments/${id}`,
    {
      headers: token,
    },
  );
  expect(deleted.status()).toBe(200);
  await agentStartThread(request, token, pub.item.id, { body: "Another thread for the next poll." });
  await nextPoll(page, pub.item.id);
  await expect(
    panel.getByTestId("comment-body").filter({ hasText: "Another thread for the next poll." }),
  ).toHaveCount(1);
  const shown = card.locator('[data-testid="comment"][data-number="2"]');
  await expect(shown).toHaveCount(0);
  await expect(
    card.getByTestId("comment-body").filter({ hasText: "A reply whose answer is late." }),
  ).toHaveCount(0);

  // The late answer arrives: the text must not come back, now or after the next poll.
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === replyPath);
  release();
  await answered;
  await expect(card.getByLabel("Reply")).toHaveValue("");
  await expect(
    card.getByTestId("comment-body").filter({ hasText: "A reply whose answer is late." }),
  ).toHaveCount(0);
  await nextPoll(page, pub.item.id);
  await expect(
    card.getByTestId("comment-body").filter({ hasText: "A reply whose answer is late." }),
  ).toHaveCount(0);
  await expect(shown).toHaveCount(0);
});

test("25. the tab notices a change of the viewer's own rights: made a commenter while the tab is open, the composer appears with the next poll", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Rights change", html: V1 });
  await agentStartThread(request, token, pub.item.id, { body: "A point to discuss." });
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "viewer" }]);

  await installClock(bob.page);
  const lists = countLists(bob.page, pub.item.id);
  const panel = await openComments(bob.page, pub.item.id);
  await expect(panel.getByTestId("comments-read-only")).toBeVisible();
  await expect(panel.getByLabel("New comment on version 1")).toHaveCount(0);
  expect(lists.n).toBe(1);

  // Alice makes Bob a commenter; no comment changes.
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "commenter" }]);
  await nextPoll(bob.page, pub.item.id);
  await expect(panel.getByLabel("New comment on version 1")).toBeVisible();
  await expect(panel.getByTestId("comments-read-only")).toHaveCount(0);
  expect(lists.n, "one list for the change of rights").toBe(2);
  // And nothing more while nothing changes.
  await nextPoll(bob.page, pub.item.id);
  expect(lists.n).toBe(2);
});

test("26. a thread started in the panel does not vanish when the poll lists again and the first page no longer holds it: a placeholder says it is further down", async ({
  page,
  request,
}) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Many threads", html: V1 });
  // Fifty threads fill the first page (50 threads, 50 comments).
  const first = await agentStartThread(request, token, pub.item.id, { body: "thread 1" });
  for (let i = 2; i <= 50; i++) await agentStartThread(request, token, pub.item.id, { body: `thread ${i}` });
  const panel = await openComments(page, pub.item.id);
  await expect(panel.getByTestId("thread")).toHaveCount(50);

  // Alice starts the 51st in the panel: on screen at once.
  await panel.getByLabel("New comment on version 1").fill("Started in the panel.");
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  const mine = panel.getByTestId("comment-body").filter({ hasText: "Started in the panel." });
  await expect(mine).toHaveCount(1);

  // Someone replies to thread 1; the poll lists the first page again, which no longer holds hers
  // (with the reply, 51 comments: the page's comment bound now ends it after 49 threads).
  await agentReply(request, token, pub.item.id, first.id, "A reply to thread 1.");
  await nextPoll(page, pub.item.id);
  await expect(panel.getByTestId("comment-body").filter({ hasText: "A reply to thread 1." })).toHaveCount(1);
  // Not gone without a word: a placeholder for it, with no text (its kept copy is not refreshed).
  const placeholder = panel.getByTestId("thread-kept");
  await expect(placeholder, "the thread she just started is still on screen").toHaveCount(1);
  await expect(placeholder).toContainText("further down the list");
  await expect(mine).toHaveCount(0);
  // Loading more brings it from the hub, once, and the placeholder goes.
  await panel.getByRole("button", { name: "Load more threads" }).click();
  await expect(mine).toHaveCount(1);
  await expect(placeholder).toHaveCount(0);
  await expect(panel.getByTestId("thread")).toHaveCount(51);
});

test("27. a deleted thread disappears even when it has moved to a later page", async ({ page, request }) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Kept and deleted", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "thread 1" });
  for (let i = 2; i <= 49; i++) await agentStartThread(request, token, pub.item.id, { body: `thread ${i}` });
  const panel = await openComments(page, pub.item.id);
  await expect(panel.getByTestId("thread")).toHaveCount(49);

  // The fiftieth is started in the panel (kept beside the list).
  await panel.getByLabel("New comment on version 1").fill("Started here, deleted elsewhere.");
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  const text = panel.getByTestId("comment-body").filter({ hasText: "Started here, deleted elsewhere." });
  await expect(text).toHaveCount(1);

  const listed = await request.get(`${APP_ORIGIN}/api/cli/items/${pub.item.id}/comments?limit=100`, {
    headers: token,
  });
  const threads = ((await listed.json()) as { threads: ApiThread[] }).threads;
  const mine = threads.find((x) => x.comments[0]?.body === "Started here, deleted elsewhere.") as ApiThread;
  // Fill the first page so this thread and a second thread move to the next page.
  await agentReply(request, token, pub.item.id, first.id, "A reply to thread 1.");
  await agentStartThread(request, token, pub.item.id, { body: "A thread after the placeholder." });
  const placeholder = panel.locator(`[data-testid="thread-kept"][data-thread-id="${mine.id}"]`);
  await nextPoll(page, pub.item.id);
  await expect(placeholder).toHaveCount(1);

  const gone = await request.delete(
    `${APP_ORIGIN}/api/cli/items/${pub.item.id}/comments/${mine.id}/comments/${mine.comments[0]?.id}`,
    { headers: token },
  );
  expect(gone.status()).toBe(200);
  await nextPoll(page, pub.item.id);
  await expect(placeholder).toHaveCount(0);
  await expect(text).toHaveCount(0);

  await panel.getByRole("button", { name: "Load more threads" }).click();
  await expect(
    panel.getByTestId("comment-body").filter({ hasText: "A thread after the placeholder." }),
  ).toHaveCount(1);
  await expect(panel.locator(`[data-thread-id="${mine.id}"]`)).toHaveCount(0);
});

/** Moves the page's clock by `ms` and says whether a probe was answered meanwhile (within 5 s). */
async function pollAfter(page: Page, itemId: string, ms: number) {
  const path = `/api/items/${itemId}/comments/activity`;
  const answered = page
    .waitForResponse((r) => new URL(r.url()).pathname === path, { timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
  await page.clock.fastForward(ms);
  return answered;
}

test("28. a refused probe does not end the poll: the tab lists once, goes on (more slowly), and stops only when the list is refused too", async ({
  page,
  request,
  person,
}) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Refused probe", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "First point." });
  const lists = countLists(page, pub.item.id);
  const panel = await openComments(page, pub.item.id);
  const card = panel.locator(`[data-thread-id="${first.id}"]`);
  expect(lists.n).toBe(1);

  // One probe answered 404, as a hub without the route (an older release) or a lost item answers.
  const activityPath = `/api/items/${pub.item.id}/comments/activity`;
  let refuseNext = true;
  await page.route(
    (url) => url.pathname === activityPath,
    (route) => {
      if (refuseNext) {
        refuseNext = false;
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "not_found", message: "not found" } }),
        });
      }
      return route.continue();
    },
  );
  const listPath = `/api/items/${pub.item.id}/comments`;
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === listPath);
  expect(await pollAfter(page, pub.item.id, 15_000), "the refused probe").toBe(true);
  await listed;
  expect(lists.n, "the refused probe led to one list").toBe(2);

  // The list worked, so the poll goes on: a reply written now appears with a later probe. (How
  // much longer it waits is probeDelayMs's, pinned by its unit test: the page's clock runs on by
  // itself, so a browser test cannot tell a 30 s wait from a 15 s one without a fixed wait.)
  await agentReply(request, token, pub.item.id, first.id, "Written after the refused probe.");
  let seen = false;
  for (let i = 0; i < 4 && !seen; i++) seen = await pollAfter(page, pub.item.id, 30_000);
  expect(seen, "a probe again after the refused one").toBe(true);
  await expect(card.getByTestId("comment")).toHaveCount(2);

  // Bob, whose access is then removed: his probe and his list are both refused, and he stops.
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "viewer" }]);
  await installClock(bob.page);
  const bobLists = countLists(bob.page, pub.item.id);
  const bobProbes = countProbes(bob.page, pub.item.id);
  await openComments(bob.page, pub.item.id);
  const removed = await page.request.delete(`/api/items/${pub.item.id}/grants`, {
    headers: SESSION_WRITE,
    data: { principal: { type: "user", email: bob.email } },
  });
  expect(removed.status(), "access removed").toBe(200);
  const bobListPath = `/api/items/${pub.item.id}/comments`;
  const refusedList = bob.page.waitForResponse(
    (r) => new URL(r.url()).pathname === bobListPath && r.status() === 404,
  );
  expect(await pollAfter(bob.page, pub.item.id, 15_000), "Bob's refused probe").toBe(true);
  await refusedList;
  expect(bobLists.n, "one list to check").toBe(2);
  // The refused list's answer has reached the panel before the clock moves on.
  await expect(bob.page.getByTestId("comments-list-error")).toBeVisible();
  // And it promises no retry: the poll has stopped (press Refresh).
  await expect(bob.page.getByTestId("comments-list-error")).not.toContainText("15 seconds");
  await expect(bob.page.getByTestId("comments-list-error")).toContainText("press Refresh");
  const probesThen = bobProbes.n;
  await bob.page.clock.fastForward(10 * 60_000);
  await bob.page.waitForTimeout(300);
  expect(bobProbes.n, "no probe once the list was refused too").toBe(probesThen);
});

/**
 * Holds the answers of this page's lists of the item's comments. The first list after `arm()`
 * reaches the hub, which answers it; that answer is held until `releaseFirst()`. Every list after
 * it is held the same way until `releaseAll()`, so no later list can correct the screen while a
 * test looks at what the first one left. `firstAnswered` resolves once the hub has answered the
 * first (its answer is then held, not yet given to the page); `first()` is that answer's status
 * and body, so a test can check it is the list it means to deliver.
 */
async function holdListAnswers(page: Page, itemId: string) {
  const path = `/api/items/${itemId}/comments`;
  let armed = false;
  let held = 0;
  let firstAnswer: { status: number; body: { threads: ApiThread[] } | null } | null = null;
  let releaseFirst: () => void = () => {};
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let releaseLater: () => void = () => {};
  const later = new Promise<void>((resolve) => {
    releaseLater = resolve;
  });
  let answered: () => void = () => {};
  const firstAnswered = new Promise<void>((resolve) => {
    answered = resolve;
  });
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (!armed || route.request().method() !== "GET") return route.continue();
      const n = ++held;
      const response = await route.fetch();
      if (n === 1) {
        const body = (await response.json().catch(() => null)) as { threads: ApiThread[] } | null;
        firstAnswer = { status: response.status(), body };
        answered();
        await first;
      } else {
        await later;
      }
      // The page may have gone (the test ended): nothing to deliver to.
      await route.fulfill({ response }).catch(() => {});
    },
  );
  return {
    arm: () => {
      armed = true;
    },
    firstAnswered,
    releaseFirst: () => releaseFirst(),
    releaseAll: () => {
      releaseFirst();
      releaseLater();
    },
    held: () => held,
    first: () => firstAnswer,
  };
}

/** Bounded: true when `p` settles within `ms`, false otherwise. */
const within = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

test("29. a comment deleted while a Refresh is on its way stays deleted when the Refresh answers: its text, its Delete button and the thread's quote do not come back", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Delete during a list", html: V1 });
  const quote = "EMEA total: 12";
  const started = await agentStartThread(request, token, pub.item.id, { body: "Should be 14", quote });
  const panel = await openComments(page, pub.item.id);
  const card = panel.locator(`[data-thread-id="${started.id}"]`);
  await expect(card.getByTestId("thread-quote")).toHaveText(quote);

  const lists = await holdListAnswers(page, pub.item.id);
  try {
    // Refresh: the hub reads the thread (comment and quote alive) and answers; the answer is held.
    lists.arm();
    await page.getByTestId("comments-refresh").click();
    expect(await within(lists.firstAnswered, 10_000), "the hub answered the Refresh's list").toBe(true);
    // The held answer is a list from before the delete: a 200 with the comment live and the quote.
    expect(lists.first()?.status, "the held list answered 200").toBe(200);
    const heldThread = lists.first()?.body?.threads.find((t) => t.id === started.id);
    expect(heldThread?.quote, "the held list shows the quote").toBe(quote);
    expect(heldThread?.comments[0]?.body, "the held list shows the comment live").toBe("Should be 14");

    // Meanwhile Alice deletes the thread's first comment; its answer is applied at once.
    const confirm = page.getByTestId("confirm-dialog");
    await card.getByRole("button", { name: "Delete comment 1" }).click();
    await confirm.getByTestId("confirm-dialog-confirm").click();
    await expect(confirm).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(card.getByTestId("thread-quote")).toHaveCount(0);

    // The list's answer, read before the delete, reaches the page; the Refresh ends with it.
    lists.releaseFirst();
    await expect(page.getByTestId("comments-refresh"), "the Refresh's list was taken in").toHaveText(
      "Refresh",
    );
    await expect(page.getByTestId("comments-list-error"), "the Refresh's list did not fail").toHaveCount(0);
    await expect(card.getByTestId("comment-body"), "the deleted text does not come back").toHaveCount(0);
    await expect(card.getByRole("button", { name: "Delete comment 1" })).toHaveCount(0);
    await expect(card.getByTestId("thread-quote"), "the quote does not come back").toHaveCount(0);
    await expect(card).toHaveCount(0);
  } finally {
    lists.releaseAll();
    // Let in-flight refreshes finish before Playwright tears down the page.
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("29b. a comment deleted while Load more is on its way stays deleted when the next page arrives: the pages captured before the delete do not bring it back", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Delete during Load more", html: V1 });
  const quote = "APAC total: 9";
  const started = await agentStartThread(request, token, pub.item.id, { body: "Should be 11", quote });
  // Fifty threads fill the first page; the fifty-first is on the second.
  for (let i = 2; i <= 51; i++) await agentStartThread(request, token, pub.item.id, { body: `thread ${i}` });
  const panel = await openComments(page, pub.item.id);
  await expect(panel.getByTestId("thread")).toHaveCount(50);
  const card = panel.locator(`[data-thread-id="${started.id}"]`);
  await expect(card.getByTestId("thread-quote")).toHaveText(quote);

  const lists = await holdListAnswers(page, pub.item.id);
  try {
    // Load more captures the loaded pages when it starts; the hub answers the second page, held.
    lists.arm();
    await panel.getByRole("button", { name: "Load more threads" }).click();
    expect(await within(lists.firstAnswered, 10_000), "the hub answered the second page").toBe(true);
    // A 200 with the fifty-first thread: the page that Load more adds to the captured first page.
    expect(lists.first()?.status, "the held list answered 200").toBe(200);
    expect(lists.first()?.body?.threads.map((t) => t.comments[0]?.body)).toEqual(["thread 51"]);

    const confirm = page.getByTestId("confirm-dialog");
    await card.getByRole("button", { name: "Delete comment 1" }).click();
    await confirm.getByTestId("confirm-dialog-confirm").click();
    await expect(confirm).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(card.getByTestId("thread-quote")).toHaveCount(0);

    lists.releaseAll();
    await expect(
      panel.getByTestId("comment-body").filter({ hasText: /^thread 51$/ }),
      "pagination still loads its next page",
    ).toHaveCount(1);
    await expect(panel.getByTestId("thread")).toHaveCount(50);
    await expect(page.getByTestId("comments-list-error"), "the second page did not fail").toHaveCount(0);
    await expect(card.getByTestId("comment-body"), "the deleted text does not come back").toHaveCount(0);
    await expect(card.getByRole("button", { name: "Delete comment 1" })).toHaveCount(0);
    await expect(card.getByTestId("thread-quote"), "the quote does not come back").toHaveCount(0);
    await expect(card).toHaveCount(0);
  } finally {
    lists.releaseAll();
    // Let in-flight refreshes finish before Playwright tears down the page.
    await page.unrouteAll({ behavior: "wait" });
  }
});

/**
 * Holds the answer of this page's next POST to `path`: the request reaches the hub, which commits
 * the write and answers; the answer is held until `release()`. `answered` resolves once the hub
 * has answered.
 */
async function holdWriteAnswer(page: Page, path: string) {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let done: () => void = () => {};
  const answered = new Promise<void>((resolve) => {
    done = resolve;
  });
  let taken = false;
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (taken || route.request().method() !== "POST") return route.continue();
      taken = true;
      const response = await route.fetch();
      done();
      await held;
      await route.fulfill({ response }).catch(() => {});
    },
  );
  return { answered, release: () => release() };
}

test("30. a thread started in the panel that a list shows before the start's own answer arrives still gets its placeholder when a later list no longer holds it", async ({
  page,
  request,
}) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Listed before its answer", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "thread 1" });
  for (let i = 2; i <= 49; i++) await agentStartThread(request, token, pub.item.id, { body: `thread ${i}` });
  const panel = await openComments(page, pub.item.id);
  await expect(panel.getByTestId("thread")).toHaveCount(49);

  const mine = panel.getByTestId("comment-body").filter({ hasText: "Started here, listed first." });
  const start = await holdWriteAnswer(page, `/api/items/${pub.item.id}/comments`);
  try {
    // Alice starts the fiftieth thread; the hub commits it, its answer is held.
    await panel.getByLabel("New comment on version 1").fill("Started here, listed first.");
    await panel.getByRole("button", { name: "Comment", exact: true }).click();
    expect(await within(start.answered, 10_000), "the hub committed the thread").toBe(true);
    // The poll lists first, and page 1 still holds it (50 threads, 50 comments).
    await nextPoll(page, pub.item.id);
    await expect(mine, "the poll's list shows it").toHaveCount(1);
    // Then the start's own answer arrives, and the composer is cleared with it.
    start.release();
    await expect(panel.getByLabel("New comment on version 1"), "the start's answer was taken in").toHaveValue(
      "",
    );
  } finally {
    start.release();
  }

  // A reply to thread 1 fills page 1's comment bound before hers: the next list no longer holds it.
  await agentReply(request, token, pub.item.id, first.id, "A reply to thread 1.");
  await nextPoll(page, pub.item.id);
  await expect(panel.getByTestId("comment-body").filter({ hasText: "A reply to thread 1." })).toHaveCount(1);
  await expect(mine).toHaveCount(0);
  await expect(panel.getByTestId("thread-kept"), "the thread she started has its placeholder").toHaveCount(1);
});

test("30b. a reply's answer that arrives after a list moved its thread off the loaded pages does not make it a thread started here", async ({
  page,
  request,
}) => {
  await installClock(page);
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Replied, not started", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "thread 1" });
  for (let i = 2; i <= 49; i++) await agentStartThread(request, token, pub.item.id, { body: `thread ${i}` });
  const fiftieth = await agentStartThread(request, token, pub.item.id, { body: "thread 50" });
  const panel = await openComments(page, pub.item.id);
  await expect(panel.getByTestId("thread")).toHaveCount(50);
  const card = panel.locator(`[data-testid="thread"][data-thread-id="${fiftieth.id}"]`);

  const reply = await holdWriteAnswer(page, `/api/items/${pub.item.id}/comments/${fiftieth.id}/replies`);
  try {
    // Alice replies to thread 50, the last on page 1 (an agent started it); its answer is held.
    await card.getByLabel("Reply").fill("Alice's reply to thread 50.");
    await card.getByRole("button", { name: "Reply", exact: true }).click();
    expect(await within(reply.answered, 10_000), "the hub committed the reply").toBe(true);
    // A reply to thread 1 fills page 1's comment bound: the poll's list no longer holds thread 50.
    await agentReply(request, token, pub.item.id, first.id, "A reply to thread 1.");
    await nextPoll(page, pub.item.id);
    await expect(panel.getByTestId("comment-body").filter({ hasText: "A reply to thread 1." })).toHaveCount(
      1,
    );
    await expect(card, "the list moved thread 50 off page 1").toHaveCount(0);
    // The reply's answer arrives: the thread shows again, with her reply.
    reply.release();
    await expect(
      panel.getByTestId("comment-body").filter({ hasText: "Alice's reply to thread 50." }),
      "the reply's answer was taken in",
    ).toHaveCount(1);
  } finally {
    reply.release();
  }

  // Refresh lists the same pages again: page 1 does not hold thread 50.
  const listPath = `/api/items/${pub.item.id}/comments`;
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === listPath, { timeout: 10_000 });
  await page.getByTestId("comments-refresh").click();
  await listed;
  await expect(card, "the Refresh's list was taken in").toHaveCount(0);
  await expect(
    panel.locator(`[data-testid="thread-kept"][data-thread-id="${fiftieth.id}"]`),
    "no placeholder 'a thread you started here' for a thread Alice did not start",
  ).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Load more threads" })).toBeVisible();
});

test("31. a commenter lowered to viewer while their reply's answer is on its way gets no Delete on that reply when the answer arrives", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Lowered while replying", html: V1 });
  // A thread of fifty comments fills the first page: a reply after them is not on it.
  const long = await agentStartThread(request, token, pub.item.id, { body: "comment 1" });
  for (let i = 2; i <= 50; i++) await agentReply(request, token, pub.item.id, long.id, `comment ${i}`);
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "commenter" }]);

  await installClock(bob.page);
  const panel = await openComments(bob.page, pub.item.id);
  const card = panel.locator(`[data-thread-id="${long.id}"]`);
  await expect(card.getByTestId("comment")).toHaveCount(50);
  const late = panel.getByTestId("comment-body").filter({ hasText: "Bob's reply, answered late." });

  const reply = await holdWriteAnswer(bob.page, `/api/items/${pub.item.id}/comments/${long.id}/replies`);
  try {
    // Bob replies (comment 51); the hub commits it with his commenter rank, the answer is held.
    await card.getByLabel("Reply").fill("Bob's reply, answered late.");
    await card.getByRole("button", { name: "Reply", exact: true }).click();
    expect(await within(reply.answered, 10_000), "the hub committed the reply").toBe(true);
    // Alice lowers Bob to viewer; his next poll sees the role change and lists.
    await shareWith(page, pub.item.id, [{ email: bob.email, role: "viewer" }]);
    await nextPoll(bob.page, pub.item.id);
    await expect(panel.getByTestId("comments-read-only"), "the list says viewer").toBeVisible();
    await expect(late, "the first page does not hold the reply").toHaveCount(0);
    // The answer, built while Bob was a commenter, arrives and brings the reply onto the screen.
    reply.release();
    await expect(late, "the reply's answer was taken in").toHaveCount(1);
  } finally {
    reply.release();
  }
  await expect(
    card
      .locator('[data-testid="comment"][data-number="51"]')
      .getByRole("button", { name: /^Delete comment/ }),
    "no Delete on Bob's reply under a tab that says viewer",
  ).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^Delete comment/ })).toHaveCount(0);
  await expect(panel.getByTestId("comments-read-only")).toBeVisible();
});

test("32. a write's answer that arrives after the list was refused changes nothing: the refusal stays on screen and the reply is not shown", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Answer after refusal", html: V1 });
  const first = await agentStartThread(request, token, pub.item.id, { body: "A point to discuss." });
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "commenter" }]);

  await installClock(bob.page);
  const panel = await openComments(bob.page, pub.item.id);
  const card = panel.locator(`[data-thread-id="${first.id}"]`);
  await expect(card.getByTestId("comment")).toHaveCount(1);
  const late = panel
    .getByTestId("comment-body")
    .filter({ hasText: "Bob's reply, answered after his access went." });

  const reply = await holdWriteAnswer(bob.page, `/api/items/${pub.item.id}/comments/${first.id}/replies`);
  try {
    // Bob replies; the hub commits it while he has access, and the answer is held.
    await card.getByLabel("Reply").fill("Bob's reply, answered after his access went.");
    await card.getByRole("button", { name: "Reply", exact: true }).click();
    expect(await within(reply.answered, 10_000), "the hub committed the reply").toBe(true);
    // Alice removes his access; his probe and the list it leads to are both refused.
    const removed = await page.request.delete(`/api/items/${pub.item.id}/grants`, {
      headers: SESSION_WRITE,
      data: { principal: { type: "user", email: bob.email } },
    });
    expect(removed.status(), "access removed").toBe(200);
    const listPath = `/api/items/${pub.item.id}/comments`;
    const refusedList = bob.page.waitForResponse(
      (r) => new URL(r.url()).pathname === listPath && r.status() === 404,
      { timeout: 10_000 },
    );
    await nextPoll(bob.page, pub.item.id);
    await refusedList;
    await expect(bob.page.getByTestId("comments-list-error"), "the refusal is shown").toBeVisible();
    // The reply's answer arrives; the reply box is cleared with it.
    reply.release();
    await expect(card.getByLabel("Reply"), "the reply's answer was taken in").toHaveValue("");
  } finally {
    reply.release();
  }
  await expect(bob.page.getByTestId("comments-list-error"), "the refusal stays on screen").toBeVisible();
  await expect(late, "the reply from before the refusal is not shown").toHaveCount(0);
});

test("33. the drawer composer uses one quoting button that adapts to host selection and clears cleanly", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, { title: "Quoting flow", html: V1 });
  await agentStartThread(request, token, pub.item.id, { body: "Check Q3 revenue margin numbers." });

  const panel = await openComments(page, pub.item.id);
  const composer = panel.getByTestId("new-thread");
  const toggle = composer.getByTestId("new-thread-quote-toggle");

  // With no selection: a single "Quote passage" control opens the quote box and toggles to "Remove quote".
  await expect(toggle).toHaveText("Quote passage");
  await expect(composer.getByRole("button", { name: /^Quote / })).toHaveCount(1);
  await toggle.click();
  await expect(composer.getByTestId("new-thread-quote-box")).toBeVisible();
  await expect(toggle).toHaveText("Remove quote");
  await composer.getByLabel("Quoted passage (optional)").fill("Manual quote");
  await toggle.click();
  await expect(composer.getByTestId("new-thread-quote-box")).toHaveCount(0);
  await expect(toggle).toHaveText("Quote passage");

  // Selecting text outside the composer switches the same single button to "Quote selection" (never two buttons).
  const selectMargin = () =>
    page.evaluate(() => {
      const body = document.querySelector('[data-testid="comment-body"]');
      const text = body?.firstChild as Text | null;
      if (!text) throw new Error("missing comment body text");
      const start = text.data.indexOf("Q3 revenue margin");
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + "Q3 revenue margin".length);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });

  await selectMargin();
  await expect(toggle).toHaveText("Quote selection");
  await expect(composer.getByRole("button", { name: /^Quote / })).toHaveCount(1);

  // Clicking into the comment box clears the selection, so stale text is not quoted.
  await composer.getByLabel("New comment on version 1").click();
  await expect(toggle).toHaveText("Quote passage");
  await toggle.click();
  await expect(composer.getByLabel("Quoted passage (optional)")).toHaveValue("");
  await toggle.click();
  await expect(composer.getByTestId("new-thread-quote-box")).toHaveCount(0);

  // Re-selecting text and pressing "Quote selection" captures the live selection cleanly.
  await selectMargin();
  await expect(toggle).toHaveText("Quote selection");
  await toggle.click();
  await expect(composer.getByLabel("Quoted passage (optional)")).toHaveValue("Q3 revenue margin");
  await composer.getByLabel("New comment on version 1").fill("Let us verify this figure.");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();

  const created = panel.getByTestId("thread").filter({ hasText: "Let us verify this figure." });
  await expect(created.getByTestId("thread-quote")).toHaveText("Q3 revenue margin");
  await expect(composer.getByTestId("new-thread-quote-box")).toHaveCount(0);

  // Activating Edit focuses the textarea automatically; Escape cancels edit, restores focus to
  // the Edit button, and keeps the drawer open, while an IME-composing Escape leaves the editor open.
  const editButton = created.getByRole("button", { name: "Edit comment 2" });
  await editButton.click();
  const editBox = created.getByRole("textbox", { name: "Edit comment 2" });
  await expect(editBox).toBeFocused();
  await editBox.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }),
    );
  });
  await expect(editBox).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editBox).toHaveCount(0);
  await expect(editButton).toBeFocused();
  await expect(page.getByTestId("chrome-drawer")).toBeVisible();
  await expect(panel).toBeVisible();
});
