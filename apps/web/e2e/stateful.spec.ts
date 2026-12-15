// Stateful HTML, end to end (Milestone 6, step 6; docs/ARCHITECTURE.md "The first exit check as a test"
// and "The second exit check as a test: the proof ", the page's half), against the real hub,
// which serves `state` since this step. Gates and polls only: every press of the poll's buttons
// is numbered and its answer awaited with toHaveText; the two votes cast at the same moment are
// held with page.route on the bridge's request in each context until both have arrived; renders
// and mounts are awaited by what the page shows.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Page, Route } from "@playwright/test";
import { APP_ORIGIN, STATEFUL_EMAIL_DOMAINS } from "./env";
import {
  type AgentHeaders,
  artifactFrame,
  closePageAccessPanel,
  devSignIn,
  expect,
  innerLocator,
  openPageAccessPanel,
  type Published,
  sessionToken,
  shareWith,
  test,
  waitForArtifact,
} from "./fixtures";

const here = dirname(fileURLToPath(import.meta.url));
const POLL = readFileSync(join(here, "pages", "poll.html"), "utf8");
const PROBE = readFileSync(join(here, "pages", "probe.html"), "utf8");

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

/** An agent publishes an html page on a working item, declaring `capabilities`. */
async function agentPublish(request: APIRequestContext, headers: AgentHeaders, title: string, html: string) {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items`, {
    headers,
    data: { kind: "html", title, html, data_class: "working", capabilities: ["state"] },
  });
  expect(res.status(), "agent publish").toBe(201);
  return (await res.json()) as Published;
}

/** An agent adds a version; `capabilities` left out inherits the current version's set. */
async function agentUpdate(
  request: APIRequestContext,
  headers: AgentHeaders,
  itemId: string,
  html: string,
  capabilities?: string[],
): Promise<string> {
  const res = await request.post(`${APP_ORIGIN}/api/cli/items/${itemId}/versions`, {
    headers,
    data: { kind: "html", html, message: "update", ...(capabilities ? { capabilities } : {}) },
  });
  expect(res.status(), "agent update").toBe(201);
  return ((await res.json()) as { version: { id: string } }).version.id;
}

const poll = (page: Page) => innerLocator(page);

/** Opens the item (or one version of it) and waits for the poll to have read its count. */
async function openPoll(page: Page, itemId: string, versionId?: string) {
  await page.goto(`/i/${itemId}${versionId ? `?v=${versionId}` : ""}`);
  await waitForArtifact(page);
  await expect(poll(page).locator("#count")).not.toHaveText("pending");
}

/**
 * Presses one of the poll's buttons and returns what that press answered ("ok 2", "count 2",
 * "error not_approved"): the page numbers each press, so the answer to this one is awaited.
 */
async function press(page: Page, button: "vote" | "check"): Promise<string> {
  const inner = poll(page);
  const n = Number(await inner.locator("body").getAttribute("data-n")) + 1;
  await inner.locator(`#${button}`).click();
  const last = inner.locator("#last");
  await expect(last).toHaveText(new RegExp(`^${n}: (ok|count|error) `));
  return ((await last.textContent()) ?? "").replace(`${n}: `, "");
}

async function openPageAccess(page: Page) {
  return openPageAccessPanel(page);
}

async function itemCapabilities(page: Page, itemId: string): Promise<Json> {
  const res = await page.request.get(`/api/items/${itemId}`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as Json).item.capabilities;
}

test("S1. a published poll keeps two votes cast at the same moment across two viewers, a new version, a revocation and a second approval", async ({
  page,
  request,
  person,
}) => {
  const owner = `pollowner.${randomBytes(3).toString("hex")}@nutrient.io`;
  await devSignIn(page, owner);
  const token = await sessionToken(page);
  const pub = await agentPublish(request, token, "Lunch poll", POLL);
  const itemId = pub.item.id;

  // The owner opens it: the page may use nothing yet, and a vote is not_approved.
  await openPoll(page, itemId);
  await expect(poll(page).locator("#caps")).toHaveText("[]");
  await expect(poll(page).locator("#count")).toHaveText("error not_approved");
  expect(await press(page, "vote")).toBe("error not_approved");

  // The owner approves in the Page access tab; the page is mounted again and may use state.
  const panel = await openPageAccess(page);
  await expect(panel.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await panel.getByRole("button", { name: "Approve state" }).click();
  await page.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  await expect(panel.getByTestId("page-access-state")).toHaveText("Approved");
  await closePageAccessPanel(page);
  await expect(poll(page).locator("#caps")).toHaveText('["state"]');
  await expect(poll(page).locator("#count")).toHaveText("0");

  // Shared with a viewer, who opens it.
  const viewer = await person("pollviewer");
  await shareWith(page, itemId, [{ email: viewer.email, role: "viewer" }]);
  await openPoll(viewer.page, itemId);
  await expect(poll(viewer.page).locator("#caps")).toHaveText('["state"]');

  // The two vote at the same moment: each context's request to the bridge is held at the
  // network until both have arrived, then both go together.
  let arrived = 0;
  let letGo!: () => void;
  const together = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const hold = async (route: Route) => {
    const call = JSON.parse(route.request().postData() ?? "{}") as { method?: string };
    if (call.method === "state.incr") {
      arrived++;
      if (arrived === 2) letGo();
      await together;
    }
    await route.continue();
  };
  await page.route("**/bridge", hold);
  await viewer.page.route("**/bridge", hold);
  const votes = await Promise.all([press(page, "vote"), press(viewer.page, "vote")]);
  expect(arrived).toBe(2);
  expect(votes.sort()).toEqual(["ok 1", "ok 2"]);
  await page.unroute("**/bridge", hold);
  await viewer.page.unroute("**/bridge", hold);

  // After a reload each page shows two votes.
  for (const p of [page, viewer.page]) {
    await p.reload();
    await waitForArtifact(p);
    await expect(poll(p).locator("#count")).toHaveText("2");
  }

  // The agent publishes a new version without naming capabilities: a new page of the item shows
  // two votes, and get reports state effective for the new version.
  const v2 = await agentUpdate(request, token, itemId, POLL.replace("Lunch at noon?", "Lunch at one?"));
  await openPoll(page, itemId);
  await expect(poll(page).locator("h1")).toHaveText("Lunch at one?");
  await expect(poll(page).locator("#count")).toHaveText("2");
  expect(await itemCapabilities(page, itemId)).toMatchObject({
    version_id: v2,
    declared: ["state"],
    status: { state: "effective" },
  });

  // The owner revokes: the next call of both open pages is not_approved. The owner's page is
  // mounted again (its list is now empty); the viewer's, still on version 1, is not reloaded.
  const panel2 = await openPageAccess(page);
  await panel2.getByRole("button", { name: "Revoke state" }).click();
  await expect(panel2.getByTestId("page-access-state")).toHaveText("Waiting for the owner's approval");
  await closePageAccessPanel(page);
  await expect(poll(page).locator("#caps")).toHaveText("[]");
  expect(await press(page, "check")).toBe("error not_approved");
  expect(await press(viewer.page, "check")).toBe("error not_approved");

  // The owner approves again: the next call of the viewer's page, not reloaded, is served.
  const panel2Again = await openPageAccess(page);
  await panel2Again.getByRole("button", { name: "Approve state" }).click();
  await page.getByTestId("confirm-dialog").getByTestId("confirm-dialog-confirm").click();
  await expect(panel2Again.getByTestId("page-access-state")).toHaveText("Approved");
  await closePageAccessPanel(page);
  expect(await press(viewer.page, "check")).toBe("count 2");
  expect(await press(viewer.page, "vote")).toBe("ok 3");

  // Last: a version that declares nothing. The owner opens the version before it by its address,
  // whose page may use state; revokes in the Page access tab, which describes the current
  // version and shows the grant as approved earlier; and the displayed page is mounted again
  // with an empty list (control: the effective list in the viewer's renderKey).
  await agentUpdate(request, token, itemId, POLL.replace("Lunch at noon?", "Lunch is decided"), []);
  await openPoll(page, itemId, v2);
  await expect(page.getByTestId("version-banner")).toContainText("You are viewing version 2 of 3.");
  await expect(poll(page).locator("#caps")).toHaveText('["state"]');
  await expect(poll(page).locator("#count")).toHaveText("3");
  const panel3 = await openPageAccess(page);
  await expect(panel3.getByTestId("page-access-state")).toHaveText(
    "Approved earlier. This version does not ask for it.",
  );
  await panel3.getByRole("button", { name: "Revoke state" }).click();
  await expect(panel3.getByTestId("page-access-line")).toHaveCount(0);
  await expect(poll(page).locator("#caps")).toHaveText("[]");
  await expect(poll(page).locator("#count")).toHaveText("error not_approved");
});

// ---- The proof's page half --------------------------------------------------------------------

/** A person of the proof: a local part of two words of their own, and an email domain of their own. */
function proofPerson(first: string, second: string, domain: string) {
  const local = `${first}.${second}${randomBytes(2).toString("hex")}`;
  return { local, email: `${local}@${domain}`, domain, words: local.split(".") };
}

test("S2. the proof's page half: an owner, an editor and a viewer get the same page, the same values and the same answers and errors, none holding who they are", async ({
  page,
  request,
  person,
}) => {
  const [dOwner, dEditor, dViewer] = STATEFUL_EMAIL_DOMAINS;
  const ownerP = proofPerson("isolde", "varnhagen", dOwner);
  const editorP = proofPerson("okonkwo", "lindqvist", dEditor);
  const viewerP = proofPerson("fenwick", "abernathy", dViewer);

  await devSignIn(page, ownerP.email);
  const token = await sessionToken(page);
  const pub = await agentPublish(request, token, "Probe", PROBE);
  const itemId = pub.item.id;
  const approve = await page.request.put(`/api/items/${itemId}/capabilities`, {
    headers: { Origin: APP_ORIGIN, "X-Hub-Request": "1" },
    data: { approve: ["state"] },
  });
  expect(approve.status()).toBe(200);
  const editor = await person("editor", editorP.email);
  const viewer = await person("viewer", viewerP.email);
  await shareWith(page, itemId, [
    { email: editorP.email, role: "editor" },
    { email: viewerP.email, role: "viewer" },
  ]);

  // The one set-up write, through the owner's own render, so that the probe's versions are stale.
  const r = await page.request.get(`/api/items/${itemId}/versions/current/render`);
  expect(r.status()).toBe(200);
  const setup = await page.request.post(`/api/items/${itemId}/versions/${pub.version.id}/bridge`, {
    headers: {
      Origin: APP_ORIGIN,
      "X-Hub-Request": "1",
      "X-Hub-Render": ((await r.json()) as Json).render_id,
      "Content-Type": "application/json",
    },
    data: JSON.stringify({
      hub: "call",
      v: 2,
      id: "00000000000000aa",
      method: "state.set",
      params: { key: "word", value: "abc" },
    }),
  });
  expect(setup.status(), await setup.text()).toBe(200);

  // What each person's identity is, as the hub knows it.
  const strings: string[][] = [];
  for (const [p, who] of [
    [page, ownerP],
    [editor.page, editorP],
    [viewer.page, viewerP],
  ] as const) {
    const me = (await (await p.request.get("/api/me")).json()) as Json;
    const user = me.user ?? me;
    expect(user.email).toBe(who.email);
    strings.push([user.id, user.name, who.email, who.local, who.domain, ...who.words]);
  }
  for (const [i, mine] of strings.entries()) {
    for (const s of mine) {
      expect(s.length).toBeGreaterThan(2);
      for (const [j, theirs] of strings.entries())
        if (j !== i) for (const t of theirs) expect(t).not.toContain(s);
      expect(PROBE).not.toContain(s);
    }
  }

  // The three open the probe in turn.
  const records: string[] = [];
  for (const p of [page, editor.page, viewer.page]) {
    await p.goto(`/i/${itemId}`);
    await waitForArtifact(p);
    await expect(innerLocator(p).locator("#done")).toHaveText("done");
    const raw = (await (artifactFrame(p) as NonNullable<ReturnType<typeof artifactFrame>>).evaluate(
      () => (window as unknown as { __probe: unknown }).__probe,
    )) as Json;
    // Each call's random id replaced by its place in the list.
    const ids: string[] = [];
    const text = JSON.stringify(raw).replace(/\\"id\\":\\"([0-9a-f]{16})\\"/g, (_m, id: string) => {
      if (!ids.includes(id)) ids.push(id);
      return `\\"id\\":\\"#${ids.indexOf(id)}\\"`;
    });
    expect(ids).toHaveLength(6);
    records.push(text);
  }
  // Before anything is compared or searched: every message a page received was a string, as the
  // wire's are (review rounds 1 and 2). An object, a Map or anything else fails here.
  for (const [i, r] of records.entries()) {
    const types = ((JSON.parse(r) as Json).messages as Json[]).map((m) => m.type);
    expect(types.length, `person ${i}: messages recorded`).toBeGreaterThan(0);
    expect(types, `person ${i}: the type of every message event's data`).toEqual(types.map(() => "string"));
  }
  // And none carried a port: a transferred MessagePort is a channel the data does not show (the
  // review of #87, F2).
  for (const [i, r] of records.entries()) {
    const ports = ((JSON.parse(r) as Json).messages as Json[]).map((m) => m.ports);
    expect(ports, `person ${i}: the ports of every message event`).toEqual(ports.map(() => 0));
  }
  const first = JSON.parse(records[0] ?? "{}") as Json;
  expect(first.capabilities).toEqual(["state"]);
  expect(first.settled.map((s: Json) => (s.ok ? "ok" : s.error.code))).toEqual([
    "ok",
    "ok",
    "conflict",
    "conflict",
    "not_an_integer",
    "unknown_method",
  ]);
  expect(first.messages.length).toBeGreaterThanOrEqual(7);
  expect(records[1]).toBe(records[0]);
  expect(records[2]).toBe(records[0]);
  const all = records.join("\n");
  for (const s of strings.flat())
    expect(all, "a person's string in what the page could read").not.toContain(s);
});
