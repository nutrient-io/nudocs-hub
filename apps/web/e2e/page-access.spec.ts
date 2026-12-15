// The item page's "Page access" tab (Milestone 6a, step 3; docs/ARCHITECTURE.md, Milestone 6,
// "Screens"). The first cases publish confidential items, on which no capability is ever
// effective (CAPABILITY_RULES), so a declared `state` is `not_effective` and nothing can be
// approved: they run against the hub as it is, which serves `state` since the state step. The
// Approve and Revoke flows are shown with the hub's answers for this item stubbed at the network
// (the last case); the full flow against the real hub is stateful.spec.ts's.

import type { APIRequestContext, Page, Route } from "@playwright/test";
import { APP_ORIGIN } from "./env";
import {
  type AgentHeaders,
  agentPublishFile,
  closePageAccessPanel,
  devSignIn,
  expect,
  openCommentsPanel,
  openItemChrome,
  openPageAccessPanel,
  PDF_BYTES,
  type Published,
  receiptShot,
  sessionToken,
  shareWith,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

const STATE_SENTENCE =
  "Save shared data. Everyone who can open this item can read and change it through the page.";
const REVOKE_NOTE =
  "Revoking stops the page getting new data. It does not remove what the page already stored.";
const PAGE = "<!doctype html><html><head><title>t</title></head><body><h1>Poll</h1></body></html>";

/** Publishes an html page as an agent, declaring `capabilities` (JSON form of the route). */
async function publishDeclaring(
  request: APIRequestContext,
  headers: AgentHeaders,
  title: string,
  capabilities: string[],
  dataClass: "working" | "confidential" = "working",
): Promise<Published> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers,
    data: { kind: "html", title, html: PAGE, data_class: dataClass, capabilities },
  });
  expect(res.status(), "agent publish").toBe(201);
  return (await res.json()) as Published;
}

async function addVersionDeclaring(
  request: APIRequestContext,
  headers: AgentHeaders,
  itemId: string,
  capabilities: string[],
): Promise<{ version: { id: string; number: number } }> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items/${itemId}/versions`, {
    headers,
    data: { kind: "html", html: PAGE, message: "v2", capabilities },
  });
  expect(res.status(), "agent update").toBe(201);
  return (await res.json()) as { version: { id: string; number: number } };
}

/** Opens the item (or one of its versions) and its Page access panel; returns the panel. */
async function openPageAccess(page: Page, itemId: string, versionId?: string) {
  await page.goto(`/i/${itemId}${versionId ? `?v=${versionId}` : ""}`);
  await waitForArtifact(page);
  return openPageAccessPanel(page);
}

async function showComments(page: Page) {
  await closePageAccessPanel(page);
  return openCommentsPanel(page);
}

async function showVersions(page: Page) {
  await closePageAccessPanel(page);
  await openItemChrome(page);
  await page.getByRole("tab", { name: /^Versions/ }).click();
  await expect(page.getByTestId("versions-table")).toBeVisible();
}

test.describe.configure({ mode: "parallel" });

test("P1. a page that declares state: the owner sees its sentence and 'Not available for this item', and no button", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Lunch poll", ["state"], "confidential");

  // What get reports for a confidential item, which the tab shows and does not work out for itself.
  const got = await page.request.get(`/api/items/${pub.item.id}`);
  expect(got.status()).toBe(200);
  expect(((await got.json()) as { item: { capabilities: unknown } }).item.capabilities).toEqual({
    version_id: pub.version.id,
    declared: ["state"],
    approved: [],
    effective: [],
    status: { state: "not_effective" },
    can_approve: true,
  });

  const panel = await openPageAccess(page, pub.item.id);
  const lines = panel.getByTestId("page-access-line");
  await expect(lines).toHaveCount(1);
  const line = lines.first();
  await expect(line).toHaveAttribute("data-name", "state");
  await expect(line.getByTestId("page-access-label")).toHaveText("Shared data");
  await expect(line.getByTestId("page-access-name")).toHaveText("state");
  await expect(line.getByTestId("page-access-sentence")).toHaveText(STATE_SENTENCE);
  await expect(line.getByTestId("page-access-state")).toHaveText("Not available for this item");
  await expect(panel.getByTestId("page-access-version")).toHaveText("For the current version (version 1).");
  // Nothing can be approved, and nothing is granted: no Approve, no Revoke, no note.
  await expect(panel.getByRole("button")).toHaveCount(0);
  await expect(panel.getByTestId("page-access-revoke-note")).toHaveCount(0);
  await expect(panel.getByTestId("page-access-empty")).toHaveCount(0);
  await receiptShot(page, "page-access-not-available");
});

test("P2. a page that declares nothing reads 'This page asks for nothing.'; the tab describes the current version while an earlier one is shown", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const plain = await publishDeclaring(request, token, "Plain page", [], "confidential");
  let panel = await openPageAccess(page, plain.item.id);
  await expect(panel.getByTestId("page-access-empty")).toHaveText("This page asks for nothing.");
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  await expect(panel.getByRole("button")).toHaveCount(0);

  // Version 1 declares nothing, version 2 declares state: version 1's page shows version 2's lines.
  const v2 = await addVersionDeclaring(request, token, plain.item.id, ["state"]);
  expect(v2.version.number).toBe(2);
  panel = await openPageAccess(page, plain.item.id, plain.version.id);
  await expect(page.getByTestId("version-banner")).toContainText("You are viewing version 1 of 2.");
  await expect(panel.getByTestId("page-access-version")).toHaveText("For the current version (version 2).");
  await expect(panel.getByTestId("page-access-line")).toHaveCount(1);
  await expect(panel.getByTestId("page-access-state")).toHaveText("Not available for this item");
  await expect(panel.getByTestId("page-access-empty")).toHaveCount(0);
});

test("P3. a viewer sees the same lines as the owner, and no buttons", async ({ page, request, person }) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Shared poll", ["files", "state"], "confidential");
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "viewer" }]);

  const read = async (p: Page) => {
    const panel = await openPageAccess(p, pub.item.id);
    await expect(panel.getByTestId("page-access-line")).toHaveCount(2);
    return {
      lines: await panel.getByTestId("page-access-line").evaluateAll((els) =>
        els.map((el) => ({
          name: el.getAttribute("data-name"),
          sentence: el.querySelector("[data-testid=page-access-sentence]")?.textContent,
          state: el.querySelector("[data-testid=page-access-state]")?.textContent,
        })),
      ),
      buttons: await panel.getByRole("button").count(),
    };
  };
  const owner = await read(page);
  const viewer = await read(bob.page);
  expect(owner.lines).toEqual([
    {
      name: "files",
      sentence: "Store files. Everyone who can open this item can add and read them through the page.",
      state: "Not available for this item",
    },
    { name: "state", sentence: STATE_SENTENCE, state: "Not available for this item" },
  ]);
  expect(viewer.lines).toEqual(owner.lines);
  expect(viewer.buttons).toBe(0);
  await expect(bob.page.getByTestId("page-access-owner-only")).toHaveText(
    "Only the owner can approve or revoke what this page may use.",
  );
});

test("P4. the tab is not there on an item that is not html", async ({ page, request }) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pdf = await agentPublishFile(request, token, "pdf", "A document", PDF_BYTES);
  const got = await page.request.get(`/api/items/${pdf.item.id}`);
  expect(((await got.json()) as { item: Record<string, unknown> }).item).not.toHaveProperty("capabilities");
  await page.goto(`/i/${pdf.item.id}`);
  await openItemChrome(page);
  await expect(page.getByTestId("item-title")).toHaveText("A document");
  await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Page access" })).toHaveCount(0);
  await page.getByTestId("pill-share").click();
  const shareDialog = page.getByTestId("share-dialog");
  await expect(shareDialog).toBeVisible();
  await expect(shareDialog.getByRole("tab", { name: "Page access" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByTestId("title-menu-trigger").click();
  await expect(page.getByTestId("title-menu-page-access")).toHaveCount(0);
});

test("P5. with the hub's answers stubbed: Approve asks first and sends once, Revoke does not ask, and the tab shows what get then reports", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Stubbed poll", ["state"]);
  const itemPath = `/api/items/${pub.item.id}`;

  // What get reports for this item's capabilities. Each GET answers what `capsNow` held when
  // the GET began, labelled; the rest of the item's answer is the real hub's. Each successful PUT
  // moves `capsNow` on to something its own answer cannot supply (a grant that is not effective;
  // no grant and waiting), so only a GET that began after the PUT can make the tab show it
  // (review round 1). The order is recorded in the page itself (ORDER_LOG): when each PUT's
  // fetch resolved there and when each read began. The revocation's answer is
  // held until the test lets it go, so a read started beside it would begin before it resolved.
  const caps = (approved: string[], status: string) => ({
    version_id: pub.version.id,
    declared: ["state"],
    approved,
    effective: status === "effective" ? ["state"] : [],
    status: { state: status },
    can_approve: true,
  });
  let capsNow = { label: "start", value: caps([], "not_approved") };
  let gets = 0;
  const puts: unknown[] = [];
  let failNextPut = false;
  let releaseRevocation: () => void = () => {};
  const revocationHeld = new Promise<void>((r) => {
    releaseRevocation = r;
  });
  await page.route(
    (url) => url.pathname === itemPath,
    async (route: Route) => {
      const req = route.request();
      if (req.method() === "GET") {
        gets++;
        const answer = capsNow;
        const real = await route.fetch();
        const body = (await real.json()) as { item: Record<string, unknown> };
        body.item.capabilities = answer.value;
        body.item.__label = answer.label;
        await route.fulfill({ response: real, json: body });
        return;
      }
      await route.fallback();
    },
  );
  await page.route(
    (url) => url.pathname === `${itemPath}/capabilities`,
    async (route: Route) => {
      const change = route.request().postDataJSON() as { approve: string[]; revoke: string[] };
      puts.push(change);
      if (failNextPut) {
        failNextPut = false;
        await route.fulfill({
          status: 400,
          json: { error: { code: "invalid", message: "cannot approve state" } },
        });
        return;
      }
      const approved = change.approve.length > 0 ? ["state"] : [];
      capsNow =
        change.approve.length > 0
          ? { label: "after-approval", value: caps(["state"], "not_effective") }
          : { label: "after-revocation", value: caps([], "not_approved") };
      if (change.revoke.length > 0) await revocationHeld;
      await route.fulfill({
        json: {
          item_id: pub.item.id,
          changes: { approved: change.approve, revoked: change.revoke },
          approved,
        },
      });
    },
  );

  await page.addInitScript(ORDER_LOG);
  const panel = await openPageAccess(page, pub.item.id);
  const state = panel.getByTestId("page-access-state");
  await expect(state).toHaveText("Waiting for the owner's approval");
  await expect(panel.getByRole("button", { name: "Revoke state" })).toHaveCount(0);

  // Approve opens the confirmation with the risk in words; Cancel sends nothing.
  await panel.getByRole("button", { name: "Approve state" }).click();
  const confirm = page.getByTestId("confirm-dialog");
  await expect(confirm).toContainText("can send out anything it is given, and the hub cannot stop that");
  await expect(confirm).toContainText(STATE_SENTENCE);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  expect(puts).toEqual([]);

  // A refusal is shown in the dialog and not sent again by the app.
  failNextPut = true;
  await panel.getByRole("button", { name: "Approve state" }).click();
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toContainText("cannot approve state");
  expect(puts).toEqual([{ approve: ["state"], revoke: [] }]);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  expect(puts).toHaveLength(1);

  // Approve, confirmed: one PUT, then the item is read again and the tab shows what that read
  // reported (a grant that is not effective), which the PUT's answer could not have told it.
  await panel.getByRole("button", { name: "Approve state" }).click();
  await confirm.getByTestId("confirm-dialog-confirm").click();
  await expect.poll(() => puts.length, { message: "the approval was sent" }).toBe(2);
  await expect(confirm).toHaveCount(0);
  await expect(state).toHaveText("Not available for this item. Approved earlier.");
  expect(puts).toEqual([
    { approve: ["state"], revoke: [] },
    { approve: ["state"], revoke: [] },
  ]);
  // The read whose answer is shown began, in the page, after the approval's fetch resolved there.
  await expectReadAfterPut(page, "after-approval", 2);
  await expect(panel.getByRole("button", { name: "Approve state" })).toHaveCount(0);
  await expect(panel.getByTestId("page-access-revoke-note")).toHaveText(REVOKE_NOTE);
  await receiptShot(page, "page-access-approved-stubbed");

  // Revoke does not ask: one PUT, and the tab shows what the next read reported: waiting, with
  // Approve, which the PUT's answer (no grant) could not tell from "not available" (round 2).
  await panel.getByRole("button", { name: "Revoke state" }).click();
  await expect.poll(() => puts.length, { message: "the revocation was sent" }).toBe(3);
  releaseRevocation();
  await expect(state).toHaveText("Waiting for the owner's approval");
  await expect(panel.getByRole("button", { name: "Approve state" })).toBeVisible();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  expect(puts).toHaveLength(3);
  expect(puts[2]).toEqual({ approve: [], revoke: ["state"] });
  await expectReadAfterPut(page, "after-revocation", 3);
  await expect(panel.getByRole("button", { name: "Revoke state" })).toHaveCount(0);
  await expect(panel.getByTestId("page-access-revoke-note")).toHaveCount(0);
  expect(gets).toBeGreaterThanOrEqual(3);
});

/**
 * Stubs `GET /api/items/:id` for one page: `capabilities` is replaced by what `answer(n)` gives for
 * the n-th GET (from 1), after an optional gate; the rest is the real hub's answer.
 */
async function stubItemGets(
  page: Page,
  itemId: string,
  answer: (n: number) => {
    capabilities: (real: Record<string, unknown>) => unknown;
    /** A `current_version_id` in place of the hub's. */
    current?: string;
    /** Refuse the read (429: the suite fails any 5xx, and a 4xx is a failed read all the same). */
    fail?: boolean;
    /** Answer the hub's standard 404 (access removed, item deleted). */
    notFound?: boolean;
    /** Ask the real hub before waiting on `gate`, so the answer is as old as the request. */
    fetchFirst?: boolean;
    /** A mark put on the item (`__label`), which ORDER_LOG reads in the page. */
    label?: string;
    gate?: Promise<void>;
  },
) {
  const counter = { gets: 0, fetched: 0 };
  await page.route(
    (url) => url.pathname === `/api/items/${itemId}`,
    async (route: Route) => {
      if (route.request().method() !== "GET") return route.fallback();
      counter.gets++;
      const n = counter.gets;
      const a = answer(n);
      const early = a.fetchFirst ? await route.fetch() : null;
      if (early) counter.fetched++;
      if (a.gate) await a.gate;
      if (a.fail) {
        await route.fulfill({ status: 429, json: { error: { code: "rate_limited", message: "try later" } } });
        return;
      }
      if (a.notFound) {
        await route.fulfill({ status: 404, json: { error: { code: "not_found", message: "not found" } } });
        return;
      }
      const real = early ?? (await route.fetch());
      const body = (await real.json()) as { item: Record<string, unknown> };
      body.item.capabilities = a.capabilities(body.item);
      if (a.current) body.item.current_version_id = a.current;
      if (a.label) body.item.__label = a.label;
      await route.fulfill({ response: real, json: body });
    },
  );
  return counter;
}

/**
 * Holds `GET /api/items/:id/versions` per `gate(n)` (the n-th, from 1), then lets the hub answer,
 * or answers `refuse(n)` (404, the hub's standard answer; 429) in its place.
 */
async function stubVersionGets(
  page: Page,
  itemId: string,
  gate: (n: number) => Promise<void> | undefined,
  refuse: (n: number) => 404 | 429 | undefined = () => undefined,
) {
  const counter = { gets: 0 };
  await page.route(
    (url) => url.pathname === `/api/items/${itemId}/versions`,
    async (route: Route) => {
      if (route.request().method() !== "GET") return route.fallback();
      counter.gets++;
      const n = counter.gets;
      const g = gate(n);
      if (g) await g;
      const status = refuse(n);
      if (status === 404) {
        await route.fulfill({ status, json: { error: { code: "not_found", message: "not found" } } });
        return;
      }
      if (status === 429) {
        await route.fulfill({ status, json: { error: { code: "rate_limited", message: "try later" } } });
        return;
      }
      await route.fallback();
    },
  );
  return counter;
}

/** A gate the test opens. */
function gate() {
  let open: () => void = () => {};
  const held = new Promise<void>((r) => {
    open = r;
  });
  return { held, open };
}

/**
 * Records in the page, in order, when each fetch of an item (`get`) or of its versions list
 * (`versions`) began and resolved, and when each PUT of its capabilities resolved (final review,
 * F5). A `-resolved` entry is written when the fetch resolves there, before the app's code that
 * awaits it runs; its `label` (the item's `__label`) is filled in once the body is read. A
 * `-consumed` entry is written when the app has read the body, before its own code after that read
 * runs (round 2 of this review): whatever the app does with an answer comes after it.
 */
const ORDER_LOG = `
  if (location.origin === ${JSON.stringify(APP_ORIGIN)}) {
    window.__order = [];
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const method = ((init && init.method) || (typeof input === "string" ? "GET" : input.method) || "GET").toUpperCase();
      const parts = url.pathname.split("/");
      const isItemPath = parts[1] === "api" && parts[2] === "items";
      const isRead = method === "GET" && isItemPath && parts.length === 4;
      const isList = method === "GET" && isItemPath && parts.length === 5 && parts[4] === "versions";
      const isPut = method === "PUT" && isItemPath && parts.length === 5 && parts[4] === "capabilities";
      if (!isRead && !isList && !isPut) return original(input, init);
      const kind = isRead ? "get" : isList ? "versions" : "put";
      const start = window.__order.push({ k: kind + "-start" }) - 1;
      const p = original(input, init);
      p.then((res) => {
        if (isPut) {
          window.__order.push({ k: "put-resolved", start });
          return;
        }
        const entry = { k: kind + "-resolved", start, label: null };
        window.__order.push(entry);
        const labelOf = (b) => (b && b.item && b.item.__label) || null;
        res.clone().json().then((b) => { entry.label = labelOf(b); }, () => {});
        const json = res.json.bind(res);
        res.json = () => json().then((b) => {
          window.__order.push({ k: kind + "-consumed", start, label: labelOf(b) });
          return b;
        });
      }, () => {});
      return p;
    };
  }
`;
interface OrderEntry {
  k: string;
  start?: number;
  label?: string | null;
}
const orderLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __order: OrderEntry[] }).__order);

/** The read whose answer carried `label` began in the page after its `nth` PUT resolved there. */
async function expectReadAfterPut(page: Page, label: string, nth: number) {
  await expect
    .poll(async () => (await orderLog(page)).some((e) => e.k === "get-resolved" && e.label === label), {
      message: `the read labelled ${label} resolved in the page`,
    })
    .toBe(true);
  const log = await orderLog(page);
  const putAt =
    log.flatMap((e, i) => (e.k === "put-resolved" ? [i] : []))[nth - 1] ?? Number.POSITIVE_INFINITY;
  const read = log.find((e) => e.k === "get-resolved" && e.label === label);
  expect(
    read?.start ?? -1,
    `the read shown (${label}) began after PUT ${nth} resolved in the page`,
  ).toBeGreaterThan(putAt);
}

/** How many answers of `kind` ("get", "versions") the app has read so far, with `label` if given. */
async function consumedCount(page: Page, kind: string, label?: string) {
  return (await orderLog(page)).filter(
    (e) => e.k === `${kind}-consumed` && (label === undefined || e.label === label),
  ).length;
}

/**
 * Opens the Activity tab, which the case has not opened before, and waits until it lists the
 * item's activity: its own query's answer, put on the page by the query cache's notification, a
 * zero timeout. The tab's memory puts its flags on the page in such a timeout too, committed
 * there (`flushSync`), and every one of them started for an answer the app had already read when
 * this is called runs first, since timeouts of the same delay run in the order they were started.
 * So after this the tab's flags that follow from those answers are on the page (round 2 of this
 * review, F7; the next round, F13). For what the query cache holds, use renderFromCache.
 */
async function settleThroughActivity(page: Page) {
  await closePageAccessPanel(page);
  await openItemChrome(page);
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(
    page.getByTestId("activity-list"),
    "the activity, listed after the answers read",
  ).toBeVisible();
}

/**
 * Renders the item page again from what the query cache holds now (the next round of this review,
 * F13): the address gets a query parameter the app does not read, and the app's router, told as
 * by the browser's back and forward, renders the page at once, in this task. A query's data is in
 * its observer's result as soon as it is written, so the page shows what the cache held when this
 * ran: anything the app did with an answer it had read before (its code after a read runs before
 * the next task) is on the page after this, without waiting for a notification.
 */
let cacheRenders = 0;
async function renderFromCache(page: Page) {
  cacheRenders++;
  await page.evaluate((n) => {
    const url = new URL(location.href);
    url.searchParams.set("rendered", String(n));
    history.replaceState(history.state, "", url);
    dispatchEvent(new PopStateEvent("popstate"));
  }, cacheRenders);
}

/** Every fetch of `kind` that began in the page has had its body read by the app. */
async function allConsumed(page: Page, kind: string) {
  const log = await orderLog(page);
  return (
    log.filter((e) => e.k === `${kind}-start`).length === log.filter((e) => e.k === `${kind}-consumed`).length
  );
}

/**
 * Records, from the first paint, the names of the lines that were ever in the page, and whether
 * the page ever said "This item has no versions." (round 2).
 */
const WATCH_LINES = `
  window.__sawLine = [];
  window.__sawNoVersions = false;
  window.__screens = [];
  new MutationObserver(() => {
    for (const el of document.querySelectorAll('[data-testid="page-access-line"]')) {
      const n = el.getAttribute("data-name");
      if (!window.__sawLine.includes(n)) window.__sawLine.push(n);
    }
    if (document.body && document.body.textContent.includes("This item has no versions.")) window.__sawNoVersions = true;
    // What the page shows together: the Versions tab's title and the Page access tab's state.
    const tab = [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent || "").find((t) => t.startsWith("Versions ("));
    const version = document.querySelector('[data-testid="page-access-version"]');
    const panel = version ? version.textContent : document.querySelector('[data-testid="page-access-checking"]') ? "checking" : "";
    const screen = (tab || "") + " | " + panel;
    if (window.__screens[window.__screens.length - 1] !== screen) window.__screens.push(screen);
  }).observe(document, { childList: true, subtree: true, characterData: true });
`;
const screens = (page: Page) => page.evaluate(() => (window as unknown as { __screens: string[] }).__screens);
const sawNoVersions = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sawNoVersions: boolean }).__sawNoVersions);
const sawLines = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sawLine: string[] }).__sawLine);

/** Version 1 declares state; version 2, current, declares nothing (both real). */
async function twoVersions(page: Page, request: APIRequestContext, title: string) {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, title, ["state"]);
  const v2 = await addVersionDeclaring(request, token, pub.item.id, []);
  /** An answer `get` can give when version 2 was published between its two reads. */
  const mixed = () => ({
    version_id: pub.version.id,
    declared: ["state"],
    approved: [],
    effective: [],
    status: { state: "not_effective" },
    can_approve: true,
  });
  return { pub, v2, mixed, token };
}

test("P6. one answer whose capabilities describe version 1 while version 2 is current: no line is shown as current, the item is read once more, and when version 3 was published meanwhile the page and the tab move to version 3 together with its versions (review round 1, F1; round 2, F5; final review, F4)", async ({
  page,
  request,
}) => {
  const { pub, v2, mixed, token } = await twoVersions(page, request, "Mixed answer");
  const renders: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/render")) renders.push(new URL(r.url()).pathname);
  });
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed() }
      : n === 2
        ? { capabilities: (real) => real.capabilities, gate: held, label: "panel" }
        : { capabilities: (real) => real.capabilities },
  );
  // The page's own list (1) passes; the panel's (2) is held until the test lets it go.
  const versionsHeld = gate();
  const versionGets = await stubVersionGets(page, pub.item.id, (n) =>
    n === 2 ? versionsHeld.held : undefined,
  );
  await page.addInitScript(ORDER_LOG);
  await page.addInitScript(WATCH_LINES);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await openItemChrome(page);
  const panel = await openPageAccessPanel(page);
  // While the second read is held, the panel says it is checking and shows no line.
  await expect(panel.getByTestId("page-access-checking")).toHaveText(
    "Checking what the current version asks for…",
  );
  await expect.poll(() => counter.gets, { message: "the item was asked for once more" }).toBe(2);
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  await expect(panel.getByTestId("page-access-version")).toHaveCount(0);
  // Version 3 is published for real after the page's versions list was read (it holds 1 and 2),
  // and before the held read answers: that answer agrees, and names version 3.
  expect(v2.version.number).toBe(2);
  await expect(page.locator('[role="tab"]', { hasText: "Versions (2)" })).toBeVisible();
  const v3 = await addVersionDeclaring(request, token, pub.item.id, []);
  expect(v3.version.number).toBe(3);
  release();
  // The panel's list is asked for after the item's answer, and while it is held the page still
  // shows the old pair: two versions, the old viewer, the tab checking.
  await expect.poll(() => versionGets.gets, { message: "the panel asked for the versions" }).toBe(2);
  // In the page: the panel's fetch of the list began after the fetch of its item had resolved
  // there. Both must be in the log (round 2 of this review, F6: a missing entry is not "before").
  await expect
    .poll(
      async () => {
        const log = await orderLog(page);
        return {
          item: log.some((e) => e.k === "get-resolved" && e.label === "panel"),
          lists: log.filter((e) => e.k === "versions-start").length,
        };
      },
      { message: "the panel's item read resolved in the page, and its list read began" },
    )
    .toEqual({ item: true, lists: 2 });
  const log = await orderLog(page);
  const itemResolvedAt = log.findIndex((e) => e.k === "get-resolved" && e.label === "panel");
  const listStartedAt = log.flatMap((e, i) => (e.k === "versions-start" ? [i] : []))[1] ?? -1;
  expect(itemResolvedAt, "the panel's item read resolved in the page").toBeGreaterThanOrEqual(0);
  expect(listStartedAt, "the panel's list read began after its item read resolved").toBeGreaterThan(
    itemResolvedAt,
  );
  await expect(page.locator('[role="tab"]', { hasText: "Versions (2)" })).toBeVisible();
  await expect(panel.getByTestId("page-access-checking")).toBeVisible();
  expect(renders).not.toContain(`/api/items/${pub.item.id}/versions/${v3.version.id}/render`);
  versionsHeld.open();
  await expect(panel.getByTestId("page-access-version")).toHaveText("For the current version (version 3).");
  await expect(panel.getByTestId("page-access-empty")).toHaveText("This page asks for nothing.");
  // The unpinned page shows version 3: its render was asked for, and it rendered.
  await expect
    .poll(() => renders.includes(`/api/items/${pub.item.id}/versions/${v3.version.id}/render`), {
      message: "version 3 was rendered",
    })
    .toBe(true);
  await waitForArtifact(page);
  await expect(page.locator('[role="tab"]', { hasText: "Versions (3)" })).toBeVisible();
  expect(await sawNoVersions(page), "the page never said it had no versions").toBe(false);
  // Never the new item with the old list, nor the new list with the old item.
  const seen = await screens(page);
  expect(
    seen.filter(
      (x) =>
        (x.startsWith("Versions (2)") && x.includes("For the current version")) ||
        (x.startsWith("Versions (3)") && x.endsWith("checking")),
    ),
    `what the page showed together: ${seen.join(" / ")}`,
  ).toEqual([]);
  expect(await sawLines(page), "a line of version 1's declaration was never in the page").toEqual([]);
  expect(counter.gets).toBe(2);
});

test("P7. when every answer describes another version, the tab says it could not read what the current version asks for, shows no line, and asks again only when told to (review round 1, F1)", async ({
  page,
  request,
}) => {
  const { pub, mixed } = await twoVersions(page, request, "Mixed answers");
  const counter = await stubItemGets(page, pub.item.id, () => ({ capabilities: () => mixed() }));
  await page.addInitScript(WATCH_LINES);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  const panel = await openPageAccessPanel(page);
  const stale = panel.getByTestId("page-access-stale");
  await expect(stale).toHaveText("Could not read what the current version asks for.");
  // The page's own read and one more, not a loop.
  expect(counter.gets).toBe(2);
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => counter.gets, { message: "Try again asks once" }).toBe(3);
  await expect(stale).toHaveText("Could not read what the current version asks for.");
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  expect(await sawLines(page), "no line was ever in the page").toEqual([]);
  expect(counter.gets).toBe(3);
});

test("P8. with the same lines a person can act on, the owner gets Approve and Revoke and a viewer gets neither: only can_approve differs (review round 1, F3)", async ({
  page,
  request,
  person,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Actionable poll", ["files", "state"]);
  const bob = await person("bob");
  await shareWith(page, pub.item.id, [{ email: bob.email, role: "viewer" }]);
  // A waiting line (state) and a granted line (files); can_approve is the hub's own for each.
  const actionable = (real: Record<string, unknown>) => ({
    version_id: pub.version.id,
    declared: ["files", "state"],
    approved: ["files"],
    effective: [],
    status: { files: "not_effective", state: "not_approved" },
    can_approve: (real.capabilities as { can_approve: boolean }).can_approve,
  });
  await stubItemGets(page, pub.item.id, () => ({ capabilities: actionable }));
  await stubItemGets(bob.page, pub.item.id, () => ({ capabilities: actionable }));

  const read = async (p: Page) => {
    const panel = await openPageAccess(p, pub.item.id);
    await expect(panel.getByTestId("page-access-line")).toHaveCount(2);
    return panel;
  };
  const owner = await read(page);
  await expect(owner.getByTestId("page-access-state")).toHaveText([
    "Not available for this item. Approved earlier.",
    "Waiting for the owner's approval",
  ]);
  await expect(owner.getByRole("button", { name: "Approve state" })).toBeVisible();
  await expect(owner.getByRole("button", { name: "Revoke files" })).toBeVisible();
  await expect(owner.getByRole("button")).toHaveCount(2);

  const viewer = await read(bob.page);
  await expect(viewer.getByTestId("page-access-state")).toHaveText([
    "Not available for this item. Approved earlier.",
    "Waiting for the owner's approval",
  ]);
  await expect(viewer.getByRole("button"), "the viewer has no button").toHaveCount(0);
  await expect(viewer.getByTestId("page-access-owner-only")).toHaveText(
    "Only the owner can approve or revoke what this page may use.",
  );
});

test("P9. a mismatch that changes (version 1 for 2, then version 2 for 3) is still one stale episode: one read by itself, then 'Could not read' (review round 2, F4)", async ({
  page,
  request,
}) => {
  const { pub, v2, mixed, token } = await twoVersions(page, request, "Changing mismatch");
  const v3 = await addVersionDeclaring(request, token, pub.item.id, []);
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  // First: capabilities of version 1 with version 2 current. Then: capabilities of version 2 with
  // version 3 (the hub's) current, the first of them held.
  const ofV2 = () => ({
    version_id: v2.version.id,
    declared: [],
    approved: [],
    effective: [],
    status: {},
    can_approve: true,
  });
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed(), current: v2.version.id }
      : n === 2
        ? { capabilities: () => ofV2(), gate: held }
        : { capabilities: () => ofV2() },
  );
  await page.addInitScript(WATCH_LINES);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  const panel = await openPageAccessPanel(page);
  await expect(panel.getByTestId("page-access-checking")).toBeVisible();
  await expect.poll(() => counter.gets, { message: "the one read by itself" }).toBe(2);
  release();
  const stale = panel.getByTestId("page-access-stale");
  await expect(stale).toHaveText("Could not read what the current version asks for.");
  expect(counter.gets, "no read by itself after the episode's first").toBe(2);
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  expect(v3.version.number).toBe(3);
  // Leave and come back: the episode is remembered, so no read by itself.
  await showVersions(page);
  await openPageAccessPanel(page);
  await expect(stale).toHaveText("Could not read what the current version asks for.");
  expect(counter.gets, "no read by itself after coming back to the tab").toBe(2);
  // Try again still asks, once.
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => counter.gets, { message: "Try again asks once" }).toBe(3);
  await expect(stale).toHaveText("Could not read what the current version asks for.");
  expect(await sawLines(page)).toEqual([]);
});

test("P10. a write that succeeded and a read after it that failed: no line and no button, a line that says the change was saved, and Read again brings the lines back (review round 2, F6)", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Read fails", ["state"]);
  const caps = (approved: string[], status: string) => ({
    version_id: pub.version.id,
    declared: ["state"],
    approved,
    effective: status === "effective" ? ["state"] : [],
    status: { state: status },
    can_approve: true,
  });
  let capsNow = caps(["state"], "not_effective");
  let failing = false;
  const counter = await stubItemGets(page, pub.item.id, () => ({
    capabilities: () => capsNow,
    fail: failing,
  }));
  const puts: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/api/items/${pub.item.id}/capabilities`,
    async (route: Route) => {
      const change = route.request().postDataJSON() as { approve: string[]; revoke: string[] };
      puts.push(change);
      await route.fulfill({
        json: {
          item_id: pub.item.id,
          changes: { approved: change.approve, revoked: change.revoke },
          approved: change.approve,
        },
      });
    },
  );
  const panel = await openPageAccess(page, pub.item.id);
  const actions = panel.getByRole("button", { name: /^(Approve|Revoke) / });
  const unread = panel.getByTestId("page-access-unread");
  const UNREAD =
    "Your change was saved, but this page could not read the item again, so it does not show what the page may use now.";
  await expect(panel.getByTestId("page-access-state")).toHaveText(
    "Not available for this item. Approved earlier.",
  );
  await expect(actions).toHaveCount(1);

  // Revoke: the write succeeds, every read after it fails.
  failing = true;
  const before = counter.gets;
  await panel.getByRole("button", { name: "Revoke state" }).click();
  await expect(unread).toHaveText(UNREAD);
  expect(puts).toEqual([{ approve: [], revoke: ["state"] }]);
  expect(counter.gets).toBeGreaterThan(before);
  await expect(actions, "no button describes the item before the write").toHaveCount(0);
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  // Leave and come back, still without a read that succeeded: the same.
  await showVersions(page);
  await openPageAccessPanel(page);
  await expect(unread).toHaveText(UNREAD);
  await expect(actions, "no button after coming back to the panel").toHaveCount(0);
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  // The hub recovers and the page itself reads the item and its versions again, from Comments
  // Refresh, after the write: that read brings the lines back as it reports them, with no
  // read of the panel's (round 2 of this review).
  failing = false;
  capsNow = caps([], "not_approved");
  await showComments(page);
  const refresh = page.getByTestId("comments-refresh");
  await expect(refresh).toBeEnabled();
  const beforeRefresh = counter.gets;
  await refresh.click();
  await expect.poll(() => counter.gets, { message: "the page read the item again" }).toBe(beforeRefresh + 1);
  await expect(refresh, "the page's refresh settled").toHaveText("Refresh");
  await expect(refresh).toBeEnabled();
  await openPageAccessPanel(page);
  await expect(unread, "the notice is gone after the page's own read").toHaveCount(0);
  await expect(panel.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await expect(actions).toHaveCount(1);
  await expect(panel.getByRole("button", { name: "Approve state" })).toBeVisible();
  expect(counter.gets, "no read of the panel's after the page's own").toBe(beforeRefresh + 1);

  // Approve: the same, and Read again brings the lines back.
  failing = true;
  await panel.getByRole("button", { name: "Approve state" }).click();
  await page.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  await expect(unread).toHaveText(UNREAD);
  expect(puts).toHaveLength(2);
  await expect(actions, "no button describes the item before the write").toHaveCount(0);
  await expect(panel.getByTestId("page-access-line")).toHaveCount(0);
  failing = false;
  capsNow = caps(["state"], "effective");
  await panel.getByRole("button", { name: "Read again" }).click();
  await expect(panel.getByTestId("page-access-state")).toHaveText("Approved");
  await expect(panel.getByRole("button", { name: "Revoke state" })).toBeVisible();
  await expect(unread).toHaveCount(0);
});

test("P11. a read of the panel answered 404 (access removed, item deleted) closes the item by itself, whatever the page's later reads answer (final review, F3; round 2, F3)", async ({
  page,
  request,
}) => {
  const { pub, mixed } = await twoVersions(page, request, "Gone meanwhile");
  // 1: the page's read (mixed). 2: the panel's, answered 404. Every later read is refused (429),
  // so only the panel's 404 can close the item.
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed() }
      : n === 2
        ? { capabilities: () => mixed(), notFound: true }
        : { capabilities: () => mixed(), fail: true },
  );
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await page.getByTestId("title-menu-trigger").click();
  await page.getByTestId("title-menu-page-access").click();
  await expect.poll(() => counter.gets, { message: "the panel read the item" }).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("not-found")).toContainText("This item isn’t available");
  await expect(page.locator("#shim-frame"), "the viewer is gone").toHaveCount(0);
  await expect(page.getByTestId("page-access")).toHaveCount(0);
});

test("P12. an older read of the item that answers after the panel's read does not take the page back a version (final review, F2)", async ({
  page,
  request,
}) => {
  const { pub, mixed, token } = await twoVersions(page, request, "Late answer");
  const renders: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/render")) renders.push(new URL(r.url()).pathname);
  });
  const old = gate();
  // 1: the page's first read (mixed). 2: the page's own refresh (Comments' Refresh), answered by
  // the hub at once (version 2, agreeing) and held. 3 on: the panel's read, the hub's answer.
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed(), label: "first" }
      : n === 2
        ? { capabilities: (real) => real.capabilities, fetchFirst: true, gate: old.held, label: "old" }
        : { capabilities: (real) => real.capabilities, label: "panel" },
  );
  await page.addInitScript(ORDER_LOG);
  await page.addInitScript(WATCH_LINES);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await showComments(page);
  await page.getByTestId("comments-refresh").click();
  await expect.poll(() => counter.fetched, { message: "the older read has its answer (version 2)" }).toBe(1);
  const v3 = await addVersionDeclaring(request, token, pub.item.id, []);
  await openItemChrome(page);
  await openPageAccessPanel(page);
  const version = page.getByTestId("page-access").getByTestId("page-access-version");
  await expect(version).toHaveText("For the current version (version 3).");
  const v3Render = `/api/items/${pub.item.id}/versions/${v3.version.id}/render`;
  await expect.poll(() => renders.includes(v3Render), { message: "version 3 was rendered" }).toBe(true);
  // The older answer arrives now; the app reads it, and the page rendered from the cache after
  // that (renderFromCache, not a count of frames: round 2 of this review) is still on
  // version 3.
  old.open();
  await expect
    .poll(() => consumedCount(page, "get", "old"), { message: "the app read the older answer" })
    .toBe(1);
  await renderFromCache(page);
  await expect(version).toHaveText("For the current version (version 3).");
  expect(renders.slice(renders.indexOf(v3Render) + 1), "no render after version 3's").toEqual([]);
  expect(leftVersion3(await screens(page)), "the page never left version 3").toEqual([]);
});

/**
 * What the page showed after it first showed version 3 that is not version 3: the Versions tab's
 * title other than "Versions (3)", or a Page access tab (when it was the selected one) on another
 * version or checking.
 */
function leftVersion3(seen: string[]) {
  return seen
    .slice(
      Math.max(
        0,
        seen.findIndex((x) => x.includes("(version 3)")),
      ),
    )
    .filter((x) => !x.startsWith("Versions (3) | ") || (!x.endsWith(" | ") && !x.includes("(version 3)")));
}

test("P13. a write whose read is under way is remembered while another tab is selected: coming back, the action cannot be pressed, and one PUT was sent (round 2 of this review, F2)", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Pending revoke", ["state"]);
  const caps = (approved: string[], status: string) => ({
    version_id: pub.version.id,
    declared: ["state"],
    approved,
    effective: [],
    status: { state: status },
    can_approve: true,
  });
  let capsNow = caps(["state"], "not_effective");
  // 1: the page's read. 2: the read after the write, held until the test lets it go.
  const readBack = gate();
  const counter = await stubItemGets(page, pub.item.id, (n) => ({
    capabilities: () => capsNow,
    ...(n === 2 ? { gate: readBack.held } : {}),
  }));
  const puts: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/api/items/${pub.item.id}/capabilities`,
    async (route: Route) => {
      const change = route.request().postDataJSON() as { approve: string[]; revoke: string[] };
      puts.push(change);
      capsNow = caps([], "not_approved");
      await route.fulfill({
        json: { item_id: pub.item.id, changes: { approved: [], revoked: change.revoke }, approved: [] },
      });
    },
  );
  const panel = await openPageAccess(page, pub.item.id);
  const revoke = panel.getByRole("button", { name: "Revoke state" });
  await expect(panel.getByTestId("page-access-state")).toHaveText(
    "Not available for this item. Approved earlier.",
  );
  await revoke.click();
  await expect.poll(() => puts.length, { message: "the revocation was sent" }).toBe(1);
  await expect.poll(() => counter.gets, { message: "the read after it has begun" }).toBe(2);
  // Leave and come back while that read is held: the panel is mounted again from the old item.
  await showVersions(page);
  await openPageAccessPanel(page);
  await expect(panel).toBeVisible();
  await expect(revoke, "the old action cannot be pressed while the write's read is under way").toBeDisabled();
  readBack.open();
  await expect(panel.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await expect(panel.getByRole("button", { name: "Approve state" })).toBeEnabled();
  await expect(revoke).toHaveCount(0);
  expect(puts, "one PUT").toEqual([{ approve: [], revoke: ["state"] }]);
});

/**
 * A panel read and a page refresh that began after it, for P14 and P15 (round 2 of this review,
 * F1): version 1 declares state, version 2 (current) declares nothing. The page's first read is
 * mixed, so the panel reads by itself; the hub answers that read at once (version 2) and it is
 * held. Version 3 is published, and the Comments tab's Refresh reads the item and its versions
 * (version 3), held per `holdRefresh`.
 */
async function panelReadThenRefresh(
  page: Page,
  request: APIRequestContext,
  title: string,
  holdRefresh: boolean,
) {
  const { pub, mixed, token } = await twoVersions(page, request, title);
  const panelHeld = gate();
  const refreshItem = gate();
  const refreshList = gate();
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed(), label: "first" }
      : n === 2
        ? {
            capabilities: (real) => real.capabilities,
            fetchFirst: true,
            gate: panelHeld.held,
            label: "panel",
          }
        : n === 3
          ? {
              capabilities: (real) => real.capabilities,
              label: "refresh",
              ...(holdRefresh ? { gate: refreshItem.held } : {}),
            }
          : { capabilities: (real) => real.capabilities, label: "later" },
  );
  // 1: the page's list; 2: the refresh's; 3: the panel's.
  const versionGets = await stubVersionGets(page, pub.item.id, (n) =>
    n === 2 && holdRefresh ? refreshList.held : undefined,
  );
  await page.addInitScript(ORDER_LOG);
  await page.addInitScript(WATCH_LINES);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await openItemChrome(page);
  const panel = await openPageAccessPanel(page);
  await expect(panel.getByTestId("page-access-checking")).toBeVisible();
  await expect
    .poll(() => counter.fetched, { message: "the panel's read has its answer (version 2)" })
    .toBe(1);
  const v3 = await addVersionDeclaring(request, token, pub.item.id, []);
  expect(v3.version.number).toBe(3);
  await showComments(page);
  const refresh = page.getByTestId("comments-refresh");
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => counter.gets, { message: "the refresh read the item" }).toBe(3);
  await expect.poll(() => versionGets.gets, { message: "the refresh read the versions" }).toBe(2);
  return {
    panel,
    panelHeld,
    refreshItem,
    refreshList,
    refresh,
    version: panel.getByTestId("page-access-version"),
  };
}

test("P14. a page refresh that began after the panel's read and settled first is not replaced by the panel's older answer (round 2 of this review, F1)", async ({
  page,
  request,
}) => {
  const { panelHeld, refresh, version } = await panelReadThenRefresh(page, request, "Refresh first", false);
  await expect(refresh, "the refresh settled").toHaveText("Refresh");
  await openItemChrome(page);
  await expect(page.getByRole("tab", { name: "Versions (3)" })).toBeVisible();
  await openPageAccessPanel(page);
  await expect(version).toHaveText("For the current version (version 3).");
  // The panel's answer (version 2) now: the app reads its item and then its list.
  panelHeld.open();
  await expect
    .poll(() => consumedCount(page, "versions"), { message: "the app read the panel's list" })
    .toBe(3);
  await renderFromCache(page);
  await expect(version, "after both settled, version 3 is current").toHaveText(
    "For the current version (version 3).",
  );
  await expect(page.locator('[role="tab"]', { hasText: "Versions (3)" })).toBeVisible();
  const seen = await screens(page);
  expect(leftVersion3(seen), "the page never left version 3").toEqual([]);
  expect(
    seen.filter((x) => x.includes("(version 2)")),
    "the panel's older answer (version 2) was never shown",
  ).toEqual([]);
});

test("P15. a page refresh that began after the panel's read and is still under way when the panel's answer comes is neither cancelled nor replaced (round 2 of this review, F1)", async ({
  page,
  request,
}) => {
  const { panel, panelHeld, refreshItem, refreshList, version } = await panelReadThenRefresh(
    page,
    request,
    "Refresh under way",
    true,
  );
  await openItemChrome(page);
  await openPageAccessPanel(page);
  await expect(panel.getByTestId("page-access-checking")).toBeVisible();
  // The panel's answer (version 2) while the refresh's two reads are held: the app reads its item
  // and then its list (the page's first list and this one; the refresh's is held).
  panelHeld.open();
  await expect
    .poll(() => consumedCount(page, "versions"), { message: "the app read the panel's list" })
    .toBe(2);
  // The panel has decided (its code after reading the list ran before this task): rendered from
  // the cache, the page still holds the first, mixed answer, before the refresh is let go.
  await renderFromCache(page);
  await expect(
    panel.getByTestId("page-access-checking"),
    "the cache still holds the page's first answer before the refresh is let go",
  ).toBeVisible();
  await expect(version, "the panel's version 2 is not in the cache").toHaveCount(0);
  refreshItem.open();
  refreshList.open();
  await expect
    .poll(() => consumedCount(page, "get", "refresh"), { message: "the app read the refresh's item" })
    .toBe(1);
  await expect(version, "after both settled, version 3 is current").toHaveText(
    "For the current version (version 3).",
  );
  await expect(page.locator('[role="tab"]', { hasText: "Versions (3)" })).toBeVisible();
  await renderFromCache(page);
  await expect(version).toHaveText("For the current version (version 3).");
  const seen = await screens(page);
  expect(leftVersion3(seen), "the page never left version 3").toEqual([]);
  expect(
    seen.filter((x) => x.includes("(version 2)")),
    "the panel's older answer (version 2) was never shown",
  ).toEqual([]);
});

const UNREAD_TEXT =
  "Your change was saved, but this page could not read the item again, so it does not show what the page may use now.";

test("P16. after a saved change, the page's own reads of the item and its versions clear the notice only when the two agree (the next round of this review, F12)", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await publishDeclaring(request, token, "Split refresh", ["state"]);
  let approvedNow = ["state"];
  // Capabilities that name the item's current version, with what the stubbed PUTs left approved.
  const caps = (real: Record<string, unknown>) => ({
    version_id: real.current_version_id,
    declared: ["state"],
    approved: approvedNow,
    effective: [],
    status: { state: approvedNow.length > 0 ? "not_effective" : "not_approved" },
    can_approve: true,
  });
  // 1: the page's read. 2: the read after the write, refused. 3: the refresh's item read, held
  // before it asks the hub, so it reads after version 2 is published. Then the hub's answers.
  const split = gate();
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 2
      ? { capabilities: caps, fail: true }
      : n === 3
        ? { capabilities: caps, gate: split.held, label: "split" }
        : { capabilities: caps },
  );
  const versionGets = await stubVersionGets(page, pub.item.id, () => undefined);
  await page.route(
    (url) => url.pathname === `/api/items/${pub.item.id}/capabilities`,
    async (route: Route) => {
      approvedNow = [];
      await route.fulfill({
        json: { item_id: pub.item.id, changes: { approved: [], revoked: ["state"] }, approved: [] },
      });
    },
  );
  await page.addInitScript(ORDER_LOG);
  const panel = await openPageAccess(page, pub.item.id);
  const unread = panel.getByTestId("page-access-unread");
  await panel.getByRole("button", { name: "Revoke state" }).click();
  await expect(unread).toHaveText(UNREAD_TEXT);

  // The refresh: its list is read now (version 1 only), its item after version 2 is published.
  await showComments(page);
  const refresh = page.getByTestId("comments-refresh");
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => counter.gets, { message: "the refresh asked for the item" }).toBe(3);
  await expect.poll(() => versionGets.gets, { message: "the refresh asked for the versions" }).toBe(2);
  await expect
    .poll(() => allConsumed(page, "versions"), { message: "the app read the refresh's list" })
    .toBe(true);
  const v2 = await addVersionDeclaring(request, token, pub.item.id, ["state"]);
  expect(v2.version.number).toBe(2);
  split.open();
  await expect
    .poll(() => consumedCount(page, "get", "split"), { message: "the app read the refresh's item" })
    .toBe(1);
  await expect(refresh, "the refresh settled").toHaveText("Refresh");
  await settleThroughActivity(page);
  await openPageAccessPanel(page);
  await expect(unread, "the notice stays: the page's list lacks the item's current version").toHaveText(
    UNREAD_TEXT,
  );

  // A refresh that reads an agreeing pair clears it.
  await showComments(page);
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => counter.gets, { message: "the second refresh asked for the item" }).toBe(4);
  await expect(refresh, "the second refresh settled").toHaveText("Refresh");
  await openPageAccessPanel(page);
  await expect(unread, "an agreeing pair clears the notice").toHaveCount(0);
  await expect(panel.getByTestId("page-access-version")).toHaveText("For the current version (version 2).");
  await expect(panel.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
});

/**
 * For P17 and P20: version 1 declares state, version 2 (current) declares nothing; the page's
 * first read is mixed, so the panel reads by itself, and the hub's answer to it (version 2) is
 * held. The Comments tab's Refresh then reads the item and its versions, refused with `status`.
 */
async function panelReadThenRefused(
  page: Page,
  request: APIRequestContext,
  title: string,
  status: 404 | 429,
) {
  const { pub, mixed } = await twoVersions(page, request, title);
  const panelHeld = gate();
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed(), label: "first" }
      : n === 2
        ? {
            capabilities: (real) => real.capabilities,
            fetchFirst: true,
            gate: panelHeld.held,
            label: "panel",
          }
        : { capabilities: () => mixed(), ...(status === 404 ? { notFound: true } : { fail: true }) },
  );
  // 1: the page's list; 2: the refresh's, refused; 3: the panel's, the hub's answer.
  const versionGets = await stubVersionGets(
    page,
    pub.item.id,
    () => undefined,
    (n) => (n === 2 ? status : undefined),
  );
  await page.addInitScript(ORDER_LOG);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await openPageAccessPanel(page);
  await expect(page.getByTestId("page-access").getByTestId("page-access-checking")).toBeVisible();
  await expect
    .poll(() => counter.fetched, { message: "the panel's read has its answer (version 2)" })
    .toBe(1);
  await showComments(page);
  await expect(page.getByTestId("comments-refresh")).toBeEnabled();
  await page.getByTestId("comments-refresh").click();
  await expect.poll(() => counter.gets, { message: "the refresh asked for the item" }).toBe(3);
  await expect.poll(() => versionGets.gets, { message: "the refresh asked for the versions" }).toBe(2);
  return { releasePanel: () => releasePanelOf(page, panelHeld) };
}

test("P17. the page's own refresh answered 404 closes the item, and the panel's older answer that comes after does not open it again (the next round of this review, F9)", async ({
  page,
  request,
}) => {
  const { releasePanel } = await panelReadThenRefused(page, request, "Gone, then late", 404);
  await expect(page.getByTestId("not-found")).toContainText("This item isn’t available");
  await releasePanel();
  await renderFromCache(page);
  await expect(page.getByTestId("not-found"), "the item stays closed").toContainText(
    "This item isn’t available",
  );
  await expect(page.locator("#shim-frame"), "the viewer is gone").toHaveCount(0);
  await expect(page.getByTestId("item-title")).toHaveCount(0);
});

test("P18. a page refresh that failed after the panel's read began makes the panel's answer the older one: it is dropped (the next round of this review, F9)", async ({
  page,
  request,
}) => {
  const { releasePanel } = await panelReadThenRefused(page, request, "Refused, then late", 429);
  await expect(page.getByTestId("page-refresh-error")).toBeVisible();
  const panel = await openPageAccessPanel(page);
  await expect(panel).toBeVisible();
  await releasePanel();
  await renderFromCache(page);
  await expect(
    page.getByTestId("page-refresh-error"),
    "the page's failed refresh still stands",
  ).toBeVisible();
  await expect(
    panel.getByTestId("page-access-version"),
    "the panel's version 2 is not in the cache",
  ).toHaveCount(0);
});

test("P19. a read of the panel's whose item page was left (A, the library, A again) changes nothing when its answer comes (the next round of this review, F9)", async ({
  page,
  request,
}) => {
  const { pub, mixed, token } = await twoVersions(page, request, "Left meanwhile");
  const panelHeld = gate();
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: () => mixed(), label: "first" }
      : n === 2
        ? {
            capabilities: (real) => real.capabilities,
            fetchFirst: true,
            gate: panelHeld.held,
            label: "panel",
          }
        : { capabilities: (real) => real.capabilities, label: "later" },
  );
  await page.addInitScript(ORDER_LOG);
  await page.addInitScript(WATCH_LINES);
  await page.goto(`/i/${pub.item.id}`);
  await waitForArtifact(page);
  await openPageAccessPanel(page);
  await expect(page.getByTestId("page-access").getByTestId("page-access-checking")).toBeVisible();
  await expect
    .poll(() => counter.fetched, { message: "the panel's read has its answer (version 2)" })
    .toBe(1);
  const v3 = await addVersionDeclaring(request, token, pub.item.id, []);
  expect(v3.version.number).toBe(3);
  // To the library and back: the item page is a new one.
  await closePageAccessPanel(page);
  await page.getByTestId("item-back-to-library").click();
  await expect(page.getByTestId("library-table")).toBeVisible();
  await expect(page.getByTestId("item-title")).toHaveCount(0);
  await page.goBack();
  await expect(page.getByTestId("item-title")).toHaveText("Left meanwhile");
  // The new page reads the item (version 3) through Comments Refresh.
  await showComments(page);
  const refresh = page.getByTestId("comments-refresh");
  await expect(refresh).toBeEnabled();
  const before = counter.gets;
  await refresh.click();
  await expect.poll(() => counter.gets, { message: "the new page read the item" }).toBeGreaterThan(before);
  await expect(refresh, "the refresh settled").toHaveText("Refresh");
  await openPageAccessPanel(page);
  const version = page.getByTestId("page-access").getByTestId("page-access-version");
  await expect(version).toHaveText("For the current version (version 3).");
  // The first page's read now gets its answer (version 2).
  await releasePanelOf(page, panelHeld);
  await renderFromCache(page);
  await expect(version, "the new page stays on version 3").toHaveText("For the current version (version 3).");
  expect(
    (await screens(page)).filter((x) => x.includes("(version 2)")),
    "the first page's read (version 2) was never shown",
  ).toEqual([]);
});

/** Lets a held panel answer go, and waits until the app has read it, item and list. */
async function releasePanelOf(page: Page, held: { open: () => void }) {
  held.open();
  await expect
    .poll(
      async () => (await consumedCount(page, "get", "panel")) === 1 && (await allConsumed(page, "versions")),
      { message: "the app read the panel's item and every list it asked for" },
    )
    .toBe(true);
}

test("P20. a read of the panel's begun before a write never replaces what the write's own read left: no read begins while the write is pending, and the saved-change notice stays (the next round of this review, F10)", async ({
  page,
  request,
}) => {
  const { pub, v2, mixed } = await twoVersions(page, request, "Revoke while reading");
  let approvedNow = ["state"];
  /** What the item's current version (2) asks for, with what the stubbed PUT left approved. */
  const granted = () => ({
    version_id: v2.version.id,
    declared: ["state"],
    approved: approvedNow,
    effective: [],
    status: { state: approvedNow.length > 0 ? "not_effective" : "not_approved" },
    can_approve: true,
  });
  // The PUT is held. Item reads: 1 the page's (granted); 2 the Comments refresh during the PUT
  // (mixed, so the tab is in a stale episode); later, a read begun while the PUT is held gets the
  // old grant (its list is held until the end), and one begun after it is refused.
  let putReleased = false;
  const put = gate();
  const oldList = gate();
  const oldGrant = {
    version_id: v2.version.id,
    declared: ["state"],
    approved: ["state"],
    effective: [],
    status: { state: "not_effective" },
    can_approve: true,
  };
  const counter = await stubItemGets(page, pub.item.id, (n) =>
    n === 1
      ? { capabilities: granted }
      : n === 2
        ? { capabilities: () => mixed() }
        : putReleased
          ? { capabilities: granted, fail: true }
          : { capabilities: () => oldGrant, label: "old" },
  );
  await stubVersionGets(page, pub.item.id, (n) => (n >= 3 && !putReleased ? oldList.held : undefined));
  const puts: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/api/items/${pub.item.id}/capabilities`,
    async (route: Route) => {
      puts.push(route.request().postDataJSON());
      approvedNow = [];
      await put.held;
      await route.fulfill({
        json: { item_id: pub.item.id, changes: { approved: [], revoked: ["state"] }, approved: [] },
      });
    },
  );
  await page.addInitScript(ORDER_LOG);
  const panel = await openPageAccess(page, pub.item.id);
  const revoke = panel.getByRole("button", { name: "Revoke state" });
  await expect(revoke).toBeEnabled();
  await revoke.click();
  await expect.poll(() => puts.length, { message: "the revocation was sent" }).toBe(1);
  // While the PUT is held: Comments Refresh reads a mixed answer, and Page access again.
  await showComments(page);
  const refresh = page.getByTestId("comments-refresh");
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => counter.gets, { message: "the refresh read the item" }).toBe(2);
  await expect(refresh, "the refresh settled").toHaveText("Refresh");
  await openPageAccessPanel(page);
  await expect(panel).toBeVisible();
  // Every read of the item the page has begun has reached the stub before the PUT is let go, so
  // the stub's answer to each depends on when it began, not on when it arrived.
  const startedDuringPut = (await orderLog(page)).filter((e) => e.k === "get-start").length;
  await expect
    .poll(() => counter.gets, { message: "every read begun has reached the stub" })
    .toBe(startedDuringPut);
  putReleased = true;
  put.open();
  await expect
    .poll(async () => (await orderLog(page)).some((e) => e.k === "put-resolved"), {
      message: "the PUT resolved",
    })
    .toBe(true);
  await expect
    .poll(() => counter.gets, { message: "the read after the write began" })
    .toBeGreaterThan(startedDuringPut);
  await expect.poll(() => allConsumed(page, "get"), { message: "the app read every item answer" }).toBe(true);
  // Now any read begun during the PUT gets its list, and ends.
  oldList.open();
  await expect.poll(() => allConsumed(page, "versions"), { message: "the app read every list" }).toBe(true);
  await settleThroughActivity(page);
  await openPageAccessPanel(page);
  await expect(panel.getByTestId("page-access-unread"), "the saved-change notice stays").toHaveText(
    UNREAD_TEXT,
  );
  await expect(revoke, "the old grant's Revoke is not offered").toHaveCount(0);
  expect(puts, "one PUT").toHaveLength(1);
  expect(startedDuringPut, "no read of the panel's began while the write was pending").toBe(2);
});
