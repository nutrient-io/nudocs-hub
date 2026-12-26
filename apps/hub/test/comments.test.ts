// Comment threads over HTTP: routes, JSON shapes, the access rule as people and tokens see it,
// and `GET /api/items/:id/comments/wait` (with a short poll interval or an injected clock, the
// concurrency bound, the shutdown drain and client disconnects).
import type { WaitClock } from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import {
  MAX_CONCURRENT_WAITS,
  MAX_CONCURRENT_WAITS_PER_CALLER,
  WaitService,
  waitCallerKey,
} from "../src/waits.js";
import {
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  publishHtml,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();
const NOT_FOUND = { error: { code: "not_found", message: "not found" } };

// biome-ignore lint/suspicious/noExplicitAny: JSON read back from the wire
type Json = any;

async function call(hub: Hub, path: string, init: RequestInit = {}) {
  const res = await hub.app.request(path, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as Json };
}

/** An item owned by `owner`, shared by email with a commenter and a viewer. */
async function sharedItem(hub: Hub) {
  const owner = email("owner");
  const commenter = email("commenter");
  const viewer = email("viewer");
  const { item, version } = await publishHtml(hub, session(owner), "Reviewed page", "<h1>v1</h1>");
  const shared = await call(
    hub,
    `/api/items/${item.id}/share`,
    json(
      "POST",
      {
        people: [
          { email: commenter, role: "commenter" },
          { email: viewer, role: "viewer" },
        ],
      },
      session(owner),
    ),
  );
  expect(shared.status).toBe(200);
  // Sign the two in once, so their user rows are real sign-ins (not required by the rule).
  for (const who of [commenter, viewer]) await call(hub, "/api/me", { headers: session(who) });
  return { owner, commenter, viewer, itemId: item.id, versionId: version.id };
}

const comments = (id: string) => `/api/items/${id}/comments`;
const cliComments = (id: string) => `/api/cli/items/${id}/comments`;

/** A clock for WaitService whose sleeps advance virtual time and count polls. */
function countingClock(onSleep?: (n: number) => void | Promise<void>) {
  const state = { now: 0, sleeps: 0 };
  const clock: WaitClock = {
    now: () => state.now,
    async sleep(ms, signal) {
      state.sleeps++;
      await onSleep?.(state.sleeps);
      if (signal?.aborted) return;
      state.now += ms;
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
  };
  return { clock, state };
}

async function waitAuditCount(itemId: string): Promise<number> {
  const [row] = await t.handle.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.wait'`;
  return row?.n ?? -1;
}

describe("comment routes", () => {
  it("offers only earlier, still open passages as candidates without moving threads or approvals", async () => {
    const hub = makeHub(t.db);
    const { itemId, owner, commenter, viewer, versionId } = await sharedItem(hub);
    const post = (url: string, body: object, who = owner) => call(hub, url, json("POST", body, session(who)));
    const get = (url: string, who = viewer) => call(hub, url, { headers: session(who) });
    const base = `/api/items/${itemId}`;
    const pins = (id: string) => `${base}/versions/${id}/comment-anchors`;
    const approvals = `${base}/approvals`;
    const decision = await post(approvals, { email: commenter, version_id: versionId });
    expect(
      (await post(`${approvals}/${decision.body.approval.id}/decide`, { decision: "approved" }, commenter))
        .status,
    ).toBe(200);
    const point = { kind: "html", path: [0], tag: "h1", x: 0, y: 0 };
    const anchor = { ...point, text: { exact: "v1" } };
    const add = (fields: object) =>
      post(comments(itemId), { body: "Review note", version_id: versionId, ...fields }, commenter);
    const first = (await add({ anchor })).body.thread;
    expect((await add({ anchor: point })).status).toBe(201);
    expect((await add({})).status).toBe(201);
    const resolved = (await add({ quote: "v1" })).body;
    expect(
      (
        await call(
          hub,
          `${comments(itemId)}/${resolved.thread.id}/resolved`,
          json("PUT", { resolved: true, last_seen_comment: resolved.comment.number }, session(commenter)),
        )
      ).status,
    ).toBe(200);
    const publish = async (html: string) =>
      (await post(`${base}/versions`, { kind: "html", html })).body.version.id;
    const v2 = await publish("<p>v1</p><p>v2</p>");
    const second = (await post(comments(itemId), { body: "Another note", quote: "v2" })).body.thread;
    const v3 = await publish("<p>v3</p>");
    expect((await post(comments(itemId), { body: "Later", quote: "v3" })).status).toBe(201);
    expect((await get(pins(v2), email("outsider"))).status).toBe(404);
    const response = (await get(pins(v2))).body;
    expect(response.can_comment).toBe(false);
    expect(response.anchors.map((a: { thread_id: string }) => a.thread_id)).toEqual([second.id]);
    expect(response.earlier).toEqual([
      {
        thread_id: first.id,
        anchor,
        version_number: 1,
        agent: null,
        author: { email: commenter, name: commenter.split("@")[0] },
      },
    ]);
    expect((await get(pins(v3))).body.earlier.map((a: { thread_id: string }) => a.thread_id)).toEqual([
      first.id,
      second.id,
    ]);
    expect((await get(pins(versionId))).body.earlier).toBeUndefined();
    expect((await get(`${comments(itemId)}?thread_id=${first.id}`)).body.threads).toMatchObject([
      { id: first.id, version_id: versionId, anchor },
    ]);
    expect((await get(`${approvals}?version_id=${v2}`, owner)).body).toMatchObject({
      approvals: [],
      summary: { approved: 0, prior_approved: 1 },
    });
  });

  it("persists HTML anchors for the explicit version and keeps the pin index readable by viewers", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, viewer, itemId, versionId } = await sharedItem(hub);
    // The element point a web app from before `anchor` sends; it is stored as an html anchor.
    const legacy = { id: "content", tag: "h1", path: [], x: 0.25, y: 0.65 };
    const anchor = { kind: "html", ...legacy };
    const path = `/api/items/${itemId}/versions/${versionId}/comment-anchors`;
    const payload = { body: "Make the title clearer", version_id: versionId.toLowerCase(), anchor: legacy };
    const start = (value: object, who = commenter) =>
      call(hub, comments(itemId), json("POST", value, session(who)));
    const pins = (who: string) => call(hub, path, { headers: session(who) });

    expect(await pins(viewer)).toMatchObject({ status: 200, body: { can_comment: false, anchors: [] } });
    expect((await pins(email("outsider"))).status).toBe(404);
    expect((await start(payload, viewer)).status).toBe(403);
    expect((await start({ body: payload.body, anchor })).status).toBe(400);
    expect((await start({ ...payload, anchor: { ...anchor, x: 2 } })).status).toBe(400);
    expect((await start({ ...payload, anchor: { ...legacy, x: 2 } })).status).toBe(400);
    const other = await publishHtml(hub, session(owner), "Other item", "<h1>Other</h1>");
    expect((await start({ ...payload, version_id: other.version.id })).status).toBe(404);

    const started = await start(payload);
    expect(started).toMatchObject({ status: 201, body: { thread: { anchor, version_id: versionId } } });
    const threadId = started.body.thread.id;
    expect(threadId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    // Each anchor carries who started its thread, for the marker beside it on the page.
    const starter = { email: commenter, name: commenter.split("@")[0] };
    expect((await pins(viewer)).body).toEqual({
      can_comment: false,
      anchors: [{ thread_id: threadId, anchor, author: starter, agent: null }],
    });
    expect((await call(hub, path.toLowerCase(), { headers: session(viewer) })).body).toEqual(
      (await pins(viewer)).body,
    );
    expect((await pins(commenter)).body.can_comment).toBe(true);
    const resolved = await call(
      hub,
      `${comments(itemId)}/${threadId}/resolved`,
      json("PUT", { resolved: true, last_seen_comment: started.body.comment.number }, session(commenter)),
    );
    expect(resolved).toMatchObject({ status: 200, body: { thread: { anchor } } });
    expect((await pins(viewer)).body.anchors).toEqual([]);
    const listed = await call(hub, `${comments(itemId)}?thread_id=${threadId}`, { headers: session(viewer) });
    expect(listed.body.threads).toMatchObject([{ id: threadId, anchor }]);
  });

  it("anchors a thread to a passage; a quote must agree with it; a quote alone is shown on the page", async () => {
    const hub = makeHub(t.db);
    const { commenter, viewer, itemId, versionId } = await sharedItem(hub);
    const path = `/api/items/${itemId}/versions/${versionId}/comment-anchors`;
    const start = (value: object) => call(hub, comments(itemId), json("POST", value, session(commenter)));
    const text = { exact: "three blockers", prefix: "pointed at ", suffix: ": unclear" };
    const anchor = { kind: "html", path: [1], tag: "p", x: 0.4, y: 0.5, text };

    const passage = await start({ body: "Name them", version_id: versionId, anchor });
    expect(passage).toMatchObject({ status: 201, body: { thread: { anchor, quote: "three blockers" } } });
    expect((await start({ body: "x", version_id: versionId, anchor, quote: "something else" })).status).toBe(
      400,
    );
    expect(
      (await start({ body: "x", version_id: versionId, anchor, quote: " three blockers " })).status,
    ).toBe(201);
    const bad = (t: object) => start({ body: "x", version_id: versionId, anchor: { ...anchor, text: t } });
    expect((await bad({ exact: "" })).status).toBe(400);
    expect((await bad({ exact: "a", prefix: "p".repeat(65) })).status).toBe(400);
    expect((await bad({ exact: "a", extra: 1 })).status).toBe(400);
    expect((await bad({ exact: "a\u0000b" })).status).toBe(400);
    // An html anchor needs the HTML version named; a text anchor does not.
    expect((await start({ body: "x", anchor })).status).toBe(400);
    const quoted = await start({
      body: "Agent note",
      anchor: { kind: "text", text: { exact: "the content" } },
    });
    expect(quoted).toMatchObject({
      status: 201,
      body: { thread: { quote: "the content", anchor: { kind: "text", text: { exact: "the content" } } } },
    });

    const listed = (await call(hub, path, { headers: session(viewer) })).body.anchors;
    expect(listed.map((a: { thread_id: string }) => a.thread_id)).toContain(passage.body.thread.id);
    expect(listed).toContainEqual({
      thread_id: quoted.body.thread.id,
      anchor: { kind: "text", text: { exact: "the content" } },
      author: { email: commenter, name: commenter.split("@")[0] },
      agent: null,
    });
  });

  it("start, list, reply, resolve, reopen, delete: each write returns the whole thread, in the documented shape", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, itemId } = await sharedItem(hub);

    const started = await call(
      hub,
      comments(itemId),
      json("POST", { body: "  The title is wrong  ", quote: "Reviewed page" }, session(commenter)),
    );
    expect(started.status).toBe(201);
    const thread = started.body.thread;
    expect(Object.keys(started.body).sort()).toEqual(["comment", "thread"]);
    expect(Object.keys(thread).sort()).toEqual(
      [
        "anchor",
        "can_delete",
        "comments",
        "created_at",
        "id",
        "item_id",
        "more_comments",
        "omitted_comments",
        "outdated",
        "quote",
        "reopened",
        "resolved",
        "revision",
        "version_id",
        "version_number",
      ].sort(),
    );
    expect(thread).toMatchObject({
      item_id: itemId,
      version_number: 1,
      outdated: false,
      quote: "Reviewed page",
      // A quote alone is a text anchor: the page can look for the passage and highlight it.
      anchor: { kind: "text", text: { exact: "Reviewed page" } },
      resolved: null,
      reopened: null,
      omitted_comments: 0,
    });
    expect(thread.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(Object.keys(started.body.comment).sort()).toEqual(
      [
        "agent",
        "author",
        "body",
        "can_delete",
        "can_edit",
        "created_at",
        "deleted",
        "deleted_at",
        "edited_at",
        "id",
        "mine",
        "number",
        "starts_thread",
        "thread_id",
      ].sort(),
    );
    expect(started.body.comment).toMatchObject({
      number: 1,
      thread_id: thread.id,
      body: "The title is wrong",
      deleted: false,
      deleted_at: null,
      author: { email: commenter },
      agent: null,
      mine: true,
      can_delete: true,
    });
    expect(thread.comments).toEqual([started.body.comment]);

    const reply = await call(
      hub,
      `${comments(itemId)}/${thread.id}/replies`,
      json("POST", { body: "Fixed in v2" }, session(owner)),
    );
    expect(reply.status).toBe(201);
    expect(reply.body.comment).toMatchObject({ number: 2, author: { email: owner }, mine: true });
    expect(reply.body.thread.comments.map((c: Json) => c.number)).toEqual([1, 2]);

    const resolved = await call(
      hub,
      `${comments(itemId)}/${thread.id}/resolved`,
      json("PUT", { resolved: true }, session(owner)),
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body.thread.resolved).toMatchObject({ by: { email: owner }, agent: null });
    expect(resolved.body.thread.resolved.at).toEqual(expect.any(String));

    // As the owner sees the list: the commenter's comment is not theirs but they may delete it.
    const list = await call(hub, comments(itemId), { headers: session(owner) });
    expect(list.status).toBe(200);
    expect(Object.keys(list.body).sort()).toEqual([
      "activity",
      "can_comment",
      "next_cursor",
      "role",
      "threads",
      "wait_cursor",
    ]);
    expect(list.body).toMatchObject({ role: "owner", can_comment: true, next_cursor: null });
    expect(list.body.threads[0].comments.map((c: Json) => [c.number, c.mine, c.can_delete])).toEqual([
      [1, false, true],
      [2, true, true],
    ]);
    expect(
      (await call(hub, `${comments(itemId)}?status=open`, { headers: session(owner) })).body.threads,
    ).toEqual([]);
    expect(
      (await call(hub, `${comments(itemId)}?status=resolved`, { headers: session(owner) })).body.threads,
    ).toHaveLength(1);

    const reopened = await call(
      hub,
      `${comments(itemId)}/${thread.id}/resolved`,
      json("PUT", { resolved: false }, session(commenter)),
    );
    expect(reopened.body.thread.resolved).toBeNull();
    expect(reopened.body.thread.reopened).toEqual({
      number: expect.any(Number),
      at: expect.any(String),
      by: { email: commenter, name: expect.any(String) },
      agent: null,
    });

    const deleted = await call(hub, `${comments(itemId)}/${thread.id}/comments/${started.body.comment.id}`, {
      method: "DELETE",
      headers: session(commenter),
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.thread.comments[0]).toMatchObject({
      number: 1,
      body: null,
      deleted: true,
      can_delete: false,
    });
    expect(deleted.body.thread.comments[0].deleted_at).toEqual(expect.any(String));
  });

  it("deleting a thread's first comment removes the thread's quote; deleting a reply leaves it", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, itemId } = await sharedItem(hub);
    const started = await call(
      hub,
      comments(itemId),
      json("POST", { body: "Wrong total", quote: "EMEA total: 12" }, session(commenter)),
    );
    const tid = started.body.thread.id;
    expect(started.body.comment.starts_thread).toBe(true);
    const reply = await call(
      hub,
      `${comments(itemId)}/${tid}/replies`,
      json("POST", { body: "Agreed" }, session(owner)),
    );
    expect(reply.body.comment.starts_thread).toBe(false);
    const del = (cid: string, who: string) =>
      call(hub, `${comments(itemId)}/${tid}/comments/${cid}`, { method: "DELETE", headers: session(who) });

    expect((await del(reply.body.comment.id, owner)).body.thread.quote).toBe("EMEA total: 12");
    await call(
      hub,
      `${comments(itemId)}/${tid}/replies`,
      json("POST", { body: "Follow-up" }, session(owner)),
    );
    const gone = await del(started.body.comment.id, commenter);
    expect(gone.status).toBe(200);
    expect(gone.body.thread.quote, "the delete response has no quote").toBeNull();
    const listed = await call(hub, comments(itemId), { headers: session(owner) });
    expect(listed.body.threads[0].quote, "nor does the list").toBeNull();
    const rows = await t.handle.sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.delete' ORDER BY at, id`;
    expect(rows.map((r) => r.detail.quoteRemoved)).toEqual([false, true]);
  });

  it("edits only the author's comments and removes a thread without recycling feedback numbers", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, viewer, itemId } = await sharedItem(hub);
    const base = comments(itemId);
    const added = await call(
      hub,
      base,
      json("POST", { body: "Original", quote: "Anchor" }, session(commenter)),
    );
    const thread = `${base}/${added.body.thread.id}`;
    const comment = `${thread}/comments/${added.body.comment.id}`;
    const edit = (who: string, body: string) => call(hub, comment, json("PUT", { body }, session(who)));
    const list = (who: string) => call(hub, base, { headers: session(who) });
    const del = (path: string, who: string) => call(hub, path, { method: "DELETE", headers: session(who) });

    expect((await list(owner)).body.threads[0]).toMatchObject({
      can_delete: true,
      comments: [{ can_edit: false, can_delete: true }],
    });
    expect((await edit(owner, "Other person's text")).status).toBe(403);
    expect((await edit(commenter, " ")).status).toBe(400);
    const before = (await list(viewer)).body;
    const edited = await edit(commenter, "  Corrected text  ");
    expect(edited.body.thread).toMatchObject({
      can_delete: true,
      quote: "Anchor",
      comments: [
        {
          id: added.body.comment.id,
          number: 1,
          body: "Corrected text",
          can_edit: true,
          created_at: added.body.comment.created_at,
          edited_at: expect.any(String),
        },
      ],
    });
    const after = (await list(viewer)).body;
    expect(after.activity.revision).toBe(before.activity.revision + 1);
    expect(after.wait_cursor).toBe(before.wait_cursor);
    expect(after.threads[0].comments[0].body).toBe("Corrected text");
    const noOp = await edit(commenter, "Corrected text");
    expect(noOp.body.thread).toEqual(edited.body.thread);

    const otherReply = await call(
      hub,
      `${thread}/replies`,
      json("POST", { body: "Owner reply" }, session(owner)),
    );
    expect(otherReply.status).toBe(201);
    expect((await del(thread, viewer)).status).toBe(403);
    const tombstone = await del(comment, commenter);
    expect(tombstone.body.thread).toMatchObject({
      quote: null,
      can_delete: true,
      comments: [{ deleted: true, can_edit: false }, { body: "Owner reply" }],
    });
    expect((await edit(commenter, "Cannot restore")).status).toBe(404);
    const high = (await list(viewer)).body.wait_cursor;
    expect((await del(thread, commenter)).body.thread).toBeNull();
    const removed = (await list(viewer)).body;
    expect(removed.threads).toEqual([]);
    expect(removed.wait_cursor).toBe(high);
    expect(
      (await call(hub, `${thread}/replies`, json("POST", { body: "Late reply" }, session(owner)))).status,
    ).toBe(404);
    const next = await call(hub, base, json("POST", { body: "New thread" }, session(owner)));
    expect(next.body.comment.number).toBe(3);
  });

  it("validation: strict bodies, status, limits, timeouts; browser writes need the same-site headers", async () => {
    const hub = makeHub(t.db);
    const { owner, itemId } = await sharedItem(hub);
    const bad = async (path: string, init: RequestInit) => {
      const r = await call(hub, path, init);
      expect(r.status, `${init.method ?? "GET"} ${path}`).toBe(400);
      expect(r.body.error.code).toBe("invalid");
      return r.body.error.message as string;
    };
    await bad(comments(itemId), json("POST", { body: "x", extra: 1 }, session(owner)));
    await bad(comments(itemId), json("POST", {}, session(owner)));
    expect(await bad(comments(itemId), json("POST", { body: "   " }, session(owner)))).toBe(
      "body must not be empty",
    );
    expect(await bad(comments(itemId), json("POST", { body: "x".repeat(10_001) }, session(owner)))).toBe(
      "body must be at most 10000 characters",
    );
    expect(
      await bad(comments(itemId), json("POST", { body: "x", quote: "q".repeat(1001) }, session(owner))),
    ).toBe("quote must be at most 1000 characters");
    const { body } = await call(hub, comments(itemId), json("POST", { body: "ok" }, session(owner)));
    await bad(
      `${comments(itemId)}/${body.thread.id}/resolved`,
      json("PUT", { resolved: "yes" }, session(owner)),
    );
    await bad(
      `${comments(itemId)}/${body.thread.id}/replies`,
      json("POST", { body: "x", quote: "q" }, session(owner)),
    );
    await bad(`${comments(itemId)}?status=closed`, { headers: session(owner) });
    await bad(`${comments(itemId)}?limit=0`, { headers: session(owner) });
    await bad(`${comments(itemId)}?cursor=nope`, { headers: session(owner) });
    await bad(`${comments(itemId)}/wait?timeout_seconds=51`, { headers: session(owner) });
    await bad(`${comments(itemId)}/wait?timeout_seconds=abc`, { headers: session(owner) });
    await bad(`${comments(itemId)}/wait?since=nope`, { headers: session(owner) });
    // A browser session without the same-site headers cannot write.
    const crossSite = await call(hub, comments(itemId), {
      method: "POST",
      headers: { "X-Dev-User": owner, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "from another site" }),
    });
    expect(crossSite.status).toBe(403);
    // Unknown threads and comments are the standard 404.
    const ghost = "thr_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(
      await call(hub, `${comments(itemId)}/${ghost}/replies`, json("POST", { body: "x" }, session(owner))),
    ).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(
      await call(hub, `${comments(itemId)}/${body.thread.id}/comments/cmt_nope`, {
        method: "DELETE",
        headers: session(owner),
      }),
    ).toMatchObject({ status: 404, body: NOT_FOUND });
  });

  it("the access rule over HTTP: a stranger gets the standard 404 everywhere, a viewer reads but cannot write, a delete by another person is 403", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, viewer, itemId } = await sharedItem(hub);
    const stranger = email("stranger");
    const { body } = await call(
      hub,
      comments(itemId),
      json("POST", { body: "by the commenter" }, session(commenter)),
    );
    const tid = body.thread.id;
    const cid = body.comment.id;
    const routes: [string, string, unknown][] = [
      ["GET", comments(itemId), undefined],
      ["GET", `${comments(itemId)}/wait?timeout_seconds=1`, undefined],
      ["POST", comments(itemId), { body: "x" }],
      ["POST", `${comments(itemId)}/${tid}/replies`, { body: "x" }],
      ["PUT", `${comments(itemId)}/${tid}/resolved`, { resolved: true }],
      ["DELETE", `${comments(itemId)}/${tid}/comments/${cid}`, undefined],
    ];
    for (const [method, path, payload] of routes) {
      const r = await call(
        hub,
        path,
        payload === undefined
          ? { method, headers: session(stranger) }
          : json(method, payload, session(stranger)),
      );
      expect([method, path, r.status, r.body]).toEqual([method, path, 404, NOT_FOUND]);
    }
    // The viewer: list ok with can_comment false; every write 403.
    const seen = await call(hub, comments(itemId), { headers: session(viewer) });
    expect(seen.body).toMatchObject({ role: "viewer", can_comment: false });
    expect(seen.body.threads[0].comments[0]).toMatchObject({ mine: false, can_delete: false });
    for (const [method, path, payload] of routes.slice(2)) {
      const r = await call(
        hub,
        path,
        payload === undefined ? { method, headers: session(viewer) } : json(method, payload, session(viewer)),
      );
      expect([method, path, r.status, r.body.error.code]).toEqual([method, path, 403, "forbidden"]);
    }
    // The owner can delete the commenter's comment.
    expect(
      (
        await call(hub, `${comments(itemId)}/${tid}/comments/${cid}`, {
          method: "DELETE",
          headers: session(owner),
        })
      ).status,
    ).toBe(200);
  });

  it("delegated agents by scope: read reads, comment and publish write, and a write response matches a later read", async () => {
    const hub = makeHub(t.db);
    const { commenter, itemId } = await sharedItem(hub);
    const agents: Record<string, Record<string, string>> = {};
    for (const scopes of [["read"], ["comment"], ["read", "publish"], ["share"]]) {
      agents[scopes.join("+")] = devAgent(commenter, scopes);
    }
    const post = (headers: Record<string, string>) =>
      call(hub, cliComments(itemId), json("POST", { body: "from an agent" }, headers));
    expect((await post(agents.read as Record<string, string>)).status).toBe(403);
    expect((await post(agents.share as Record<string, string>)).body).toEqual(NOT_FOUND);
    expect((await call(hub, cliComments(itemId), { headers: agents.share })).status).toBe(404);
    const readList = await call(hub, cliComments(itemId), { headers: agents.read });
    expect(readList.body).toMatchObject({ role: "viewer", can_comment: false });

    for (const name of ["comment", "read+publish"]) {
      const headers = agents[name] as Record<string, string>;
      const written = await post(headers);
      expect(written.status, name).toBe(201);
      const me = (await call(hub, "/api/cli/me", { headers })).body;
      expect(written.body.comment).toMatchObject({
        author: { email: commenter },
        agent: { id: me.agent.id, name: me.agent.name },
        mine: true,
        can_delete: true,
      });
      const later = await call(hub, cliComments(itemId), { headers });
      expect(later.body).toMatchObject({ role: "commenter", can_comment: true });
      const again = later.body.threads.find((x: Json) => x.id === written.body.thread.id);
      expect(again).toEqual(written.body.thread);
    }
  });
});

describe("PUT …/resolved with last_seen_comment", () => {
  it("a comment the resolver has not seen: 409 thread_changed, the thread stays open; with the newer number it resolves", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, itemId } = await sharedItem(hub);
    const agentHeaders = devAgent(owner, ["read", "publish"]);
    const started = await call(
      hub,
      comments(itemId),
      json("POST", { body: "Wrong total" }, session(commenter)),
    );
    const tid = started.body.thread.id;
    const resolved = `${comments(itemId)}/${tid}/resolved`;
    // The person has #1 on screen; the agent adds #2.
    const added = await call(
      hub,
      `${cliComments(itemId)}/${tid}/replies`,
      json("POST", { body: "Fixed" }, agentHeaders),
    );
    expect(added.body.comment.number).toBe(2);

    const refused = await call(
      hub,
      resolved,
      json("PUT", { resolved: true, last_seen_comment: 1 }, session(commenter)),
    );
    expect(refused).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "thread_changed",
          message: "comment #2 was added after the one you saw; read the thread, then resolve again",
        },
      },
    });
    expect(Object.keys(refused.body), "the standard error body, nothing else").toEqual(["error"]);
    const listed = await call(hub, comments(itemId), { headers: session(commenter) });
    expect(listed.body.threads[0]).toMatchObject({ id: tid, resolved: null });
    const [audit] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.resolve'`;
    expect(audit?.n, "the refusal writes no audit row").toBe(0);

    const ok = await call(
      hub,
      resolved,
      json("PUT", { resolved: true, last_seen_comment: 2 }, session(commenter)),
    );
    expect(ok.status).toBe(200);
    expect(ok.body.thread.resolved).toMatchObject({ by: { email: commenter } });
    // A delegated agent gets the same answer, and the argument works the same way.
    await call(hub, resolved, json("PUT", { resolved: false }, session(commenter)));
    await call(
      hub,
      `${comments(itemId)}/${tid}/replies`,
      json("POST", { body: "Not quite" }, session(commenter)),
    );
    const agentRefused = await call(
      hub,
      `${cliComments(itemId)}/${tid}/resolved`,
      json("PUT", { resolved: true, last_seen_comment: 2 }, agentHeaders),
    );
    expect(agentRefused.status).toBe(409);
    expect(agentRefused.body.error.message).toMatch(/^comment #4 was added after the one you saw/);
  });

  it("validation: a positive integer, only with resolved: true", async () => {
    const hub = makeHub(t.db);
    const { owner, itemId } = await sharedItem(hub);
    const { body } = await call(hub, comments(itemId), json("POST", { body: "ok" }, session(owner)));
    const resolved = `${comments(itemId)}/${body.thread.id}/resolved`;
    for (const value of [0, -1, 1.5, "1", null, true]) {
      const r = await call(
        hub,
        resolved,
        json("PUT", { resolved: true, last_seen_comment: value }, session(owner)),
      );
      expect(r.status, JSON.stringify(value)).toBe(400);
      expect(r.body.error.code).toBe("invalid");
    }
    const reopen = await call(
      hub,
      resolved,
      json("PUT", { resolved: false, last_seen_comment: 1 }, session(owner)),
    );
    expect(reopen).toMatchObject({
      status: 400,
      body: {
        error: { code: "invalid", message: "last_seen_comment applies only to a resolve (resolved: true)" },
      },
    });
    const misspelt = await call(hub, resolved, json("PUT", { resolved: true, last_seen: 1 }, session(owner)));
    expect(misspelt.status, "the body stays strict").toBe(400);
    // Nothing was resolved by the refused calls; a valid one resolves.
    const ok = await call(
      hub,
      resolved,
      json("PUT", { resolved: true, last_seen_comment: 1 }, session(owner)),
    );
    expect(ok.status).toBe(200);
    expect(ok.body.thread.resolved).not.toBeNull();
  });
});

describe("thread counts on GET /api/items/:id", () => {
  it("get carries comments: {threads, open_threads} for anyone who can open the item, in its one audited read; lists do not", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, viewer, itemId } = await sharedItem(hub);
    const get = (headers: Record<string, string>) =>
      call(hub, "X-Dev-Agent" in headers ? `/api/cli/items/${itemId}` : `/api/items/${itemId}`, { headers });
    expect((await get(session(owner))).body.item.comments).toEqual({ threads: 0, open_threads: 0 });
    const a = await call(hub, comments(itemId), json("POST", { body: "one" }, session(commenter)));
    await call(hub, comments(itemId), json("POST", { body: "two" }, session(owner)));
    await call(
      hub,
      `${comments(itemId)}/${a.body.thread.id}/resolved`,
      json("PUT", { resolved: true }, session(owner)),
    );
    const viewerAgent = devAgent(viewer, ["read"]);
    for (const headers of [session(owner), session(viewer), viewerAgent]) {
      expect((await get(headers)).body.item.comments).toEqual({ threads: 2, open_threads: 1 });
    }
    // A reply reopens the resolved thread.
    await call(
      hub,
      `${comments(itemId)}/${a.body.thread.id}/replies`,
      json("POST", { body: "again" }, session(owner)),
    );
    expect((await get(session(owner))).body.item.comments).toEqual({ threads: 2, open_threads: 2 });
    // No access: the standard 404, no counts.
    expect(await get(session(email("stranger")))).toMatchObject({ status: 404, body: NOT_FOUND });
    // Lists never carry them.
    const listed = await call(hub, "/api/items", { headers: session(owner) });
    expect(listed.body.items.map((i: Json) => "comments" in i)).toEqual([false]);
    // The counts are part of the one item.get row, not a read of their own.
    const [row] = await t.handle.sql<{ gets: number; lists: number }[]>`
      SELECT count(*) FILTER (WHERE action = 'item.get' AND outcome = 'allowed')::int AS gets,
             count(*) FILTER (WHERE action = 'comment.list')::int AS lists
      FROM audit_events WHERE item_id = ${itemId}`;
    expect(row).toEqual({ gets: 5, lists: 0 });
  });
});

describe("GET /api/items/:id/comments: the size bound", () => {
  it("a page is cut by size, more_comments and next_cursor go on inside a thread too large for it, thread_id reads one thread, wait_cursor is held below what was left out", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, itemId } = await sharedItem(hub);
    const body = (i: number) => `c${i} `.padEnd(1000, "x");
    const started = await call(hub, comments(itemId), json("POST", { body: body(0) }, session(commenter)));
    const big = started.body.thread.id as string;
    for (let i = 1; i < 60; i++) {
      await call(
        hub,
        `${comments(itemId)}/${big}/replies`,
        json("POST", { body: body(i) }, session(commenter)),
      );
    }
    const small = await call(hub, comments(itemId), json("POST", { body: "small" }, session(owner)));
    const list = (q: string) => call(hub, `${comments(itemId)}${q}`, { headers: session(owner) });
    const first = await list("");
    expect(first.status).toBe(200);
    const cut = first.body.threads[0];
    expect([
      first.body.threads.length,
      cut.id,
      cut.comments.length,
      cut.omitted_comments,
      cut.more_comments,
    ]).toEqual([1, big, 40, 0, 20]);
    expect(first.body.next_cursor).toEqual(expect.any(String));
    const second = await list(`?cursor=${encodeURIComponent(first.body.next_cursor)}`);
    expect(
      second.body.threads.map((x: Json) => [
        x.id,
        x.comments[0].number,
        x.comments.length,
        x.omitted_comments,
        x.more_comments,
      ]),
    ).toEqual([
      [big, 41, 20, 40, 0],
      [small.body.thread.id, 61, 1, 0, 0],
    ]);
    expect(second.body.next_cursor).toBeNull();
    // The wait cursor: below the cut's rest on the first page, the highest number on the last.
    const since = (page: Json) =>
      (JSON.parse(Buffer.from(page.body.wait_cursor, "base64url").toString("utf8")) as [string, number])[1];
    expect(since(first)).toBe(40);
    expect(since(second)).toBe(61);
    const alone = await list(`?thread_id=${small.body.thread.id}`);
    expect(alone.body.threads.map((x: Json) => x.id)).toEqual([small.body.thread.id]);
    expect((await list("?thread_id=")).status).toBe(200);
  });
});

describe("GET /api/items/:id/comments/activity", () => {
  it("numbers only, no-store, for people and agents at viewer; the list carries the same marker; allowed probes are not audited, a stranger's is the standard 404", async () => {
    const hub = makeHub(t.db);
    const { owner, commenter, viewer, itemId } = await sharedItem(hub);
    const activity = `${comments(itemId)}/activity`;
    const cliActivity = `${cliComments(itemId)}/activity`;
    const probe = (headers: Record<string, string>) =>
      call(hub, "X-Dev-Agent" in headers ? cliActivity : activity, { headers });
    const empty = await probe(session(viewer));
    expect(empty.status).toBe(200);
    expect(empty.headers.get("cache-control")).toBe("no-store");
    expect(empty.body).toEqual({
      threads: 0,
      open_threads: 0,
      latest_number: 0,
      deleted_comments: 0,
      revision: 0,
      role: "viewer",
    });

    const a = await call(hub, comments(itemId), json("POST", { body: "probe me" }, session(commenter)));
    await call(
      hub,
      `${comments(itemId)}/${a.body.thread.id}/resolved`,
      json("PUT", { resolved: true }, session(owner)),
    );
    const viewerAgent = devAgent(viewer, ["read"]);
    const expected = {
      threads: 1,
      open_threads: 0,
      latest_number: 1,
      deleted_comments: 0,
      revision: 0,
      role: "viewer",
    };
    // Each caller's own role, and the same numbers for everyone.
    for (const [headers, role] of [
      [session(owner), "owner"],
      [session(viewer), "viewer"],
      [viewerAgent, "viewer"],
    ] as const) {
      expect((await probe(headers)).body).toEqual({ ...expected, role });
    }
    const listed = await call(hub, comments(itemId), { headers: session(viewer) });
    expect(listed.body.activity).toEqual(expected);
    // No text, quote or id anywhere in the answer.
    expect(JSON.stringify((await probe(session(viewer))).body)).not.toMatch(/probe me|thr_|cmt_/);

    const rows = async () =>
      t.handle.sql<{ action: string; outcome: string }[]>`
        SELECT action, outcome FROM audit_events WHERE item_id = ${itemId} AND action LIKE 'comment.%'
        ORDER BY at, id`;
    const before = (await rows()).length;
    await probe(session(viewer));
    await probe(viewerAgent);
    expect((await rows()).length, "allowed probes write nothing").toBe(before);

    const stranger = await probe(session(email("stranger")));
    expect(stranger).toMatchObject({ status: 404, body: NOT_FOUND });
    const missing = await call(hub, `${comments("itm_00000000-0000-0000-0000-000000000000")}/activity`, {
      headers: session(owner),
    });
    expect(missing).toMatchObject({ status: 404, body: NOT_FOUND });
    const shareOnly = devAgent(viewer, ["share"]);
    expect(await probe(shareOnly)).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await rows()).slice(before)).toEqual([
      { action: "comment.activity", outcome: "denied" },
      { action: "comment.activity", outcome: "denied" },
    ]);
  });
});

describe("GET /api/items/:id/audit?views=hide", () => {
  it("leaves out allowed item.get and comment.list rows, keeps their denials and everything else, and pages over what is left; the rows stay in the log", async () => {
    const hub = makeHub(t.db);
    const { owner, viewer, itemId } = await sharedItem(hub);
    const audit = (query: string) =>
      call(hub, `/api/items/${itemId}/audit${query}`, { headers: session(owner) });
    await call(hub, comments(itemId), json("POST", { body: "seen" }, session(owner)));
    for (let i = 0; i < 4; i++) {
      await call(hub, `/api/items/${itemId}`, { headers: session(viewer) });
      await call(hub, comments(itemId), { headers: session(viewer) });
    }
    // Denied views stay: an agent that cannot see the item tries both.
    const shareOnly = devAgent(viewer, ["share"]);
    expect((await call(hub, `/api/cli/items/${itemId}`, { headers: shareOnly })).status).toBe(404);
    expect((await call(hub, cliComments(itemId), { headers: shareOnly })).status).toBe(404);

    const key = (e: Json) => `${e.action}:${e.outcome}`;
    const all = (await audit("?limit=100")).body.events.map(key);
    expect(all.filter((k: string) => k === "item.get:allowed").length).toBe(4);
    expect(all.filter((k: string) => k === "comment.list:allowed").length).toBe(4);
    const hidden = (await audit("?limit=100&views=hide")).body.events.map(key);
    expect(hidden).toEqual(
      all.filter((k: string) => k !== "item.get:allowed" && k !== "comment.list:allowed"),
    );
    expect(hidden).toContain("item.get:denied");
    expect(hidden).toContain("comment.list:denied");
    expect(hidden).toContain("comment.create:allowed");
    expect((await audit("?limit=100&views=show")).body.events.map(key)).toEqual(all);

    // Paging is over the rows that are left, so no page is emptied by hidden ones.
    const seen: string[] = [];
    let cursor: string | null = "";
    let pages = 0;
    while (cursor !== null) {
      const page: Json = await audit(
        `?limit=2&views=hide${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(page.body.events.length).toBeGreaterThan(0);
      seen.push(...page.body.events.map(key));
      cursor = page.body.next_cursor;
      pages++;
    }
    expect(seen).toEqual(hidden);
    expect(pages).toBe(Math.ceil(hidden.length / 2));
    expect((await audit("?views=all")).body).toMatchObject({ error: { code: "invalid" } });
  });
});

describe("GET /api/items/:id/comments/wait", () => {
  it("returns at once on pending feedback; blocks until a comment arrives; ignores the caller's own; audits only a delivery", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 20 }) });
    const { owner, commenter, itemId } = await sharedItem(hub);
    const agentHeaders = devAgent(owner, ["read", "publish"]);

    // Nothing yet: a 1 s wait times out, with a cursor, and writes no audit row.
    const empty = await call(hub, `${cliComments(itemId)}/wait?timeout_seconds=1`, { headers: agentHeaders });
    expect(empty.body).toEqual({
      feedback: [],
      omitted_threads: 0,
      timed_out: true,
      wait_cursor: expect.any(String),
    });
    expect(await waitAuditCount(itemId)).toBe(0);

    // Blocks, and returns when the commenter writes.
    const pending = call(hub, `${cliComments(itemId)}/wait?timeout_seconds=20`, { headers: agentHeaders });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = await call(
      hub,
      comments(itemId),
      json("POST", { body: "Please add a chart" }, session(commenter)),
    );
    const woke = await pending;
    expect(woke.status).toBe(200);
    expect(woke.body.timed_out).toBe(false);
    expect(woke.body.feedback.map((x: Json) => x.id)).toEqual([started.body.thread.id]);
    expect(woke.body.feedback[0].comments[0]).toMatchObject({ body: "Please add a chart", mine: false });
    expect(await waitAuditCount(itemId)).toBe(1);

    // Level-triggered: still pending until the agent answers.
    const again = await call(hub, `${cliComments(itemId)}/wait`, { headers: agentHeaders });
    expect(again.body.feedback).toHaveLength(1);
    await call(
      hub,
      `${cliComments(itemId)}/${started.body.thread.id}/replies`,
      json("POST", { body: "Added in v2" }, agentHeaders),
    );
    const quiet = await call(hub, `${cliComments(itemId)}/wait?timeout_seconds=1`, { headers: agentHeaders });
    expect(quiet.body).toMatchObject({ feedback: [], timed_out: true });

    // A person waiting over HTTP: the agent's reply is feedback for them (not written in person).
    const asOwner = await call(hub, `${comments(itemId)}/wait?timeout_seconds=1`, {
      headers: session(owner),
    });
    expect(asOwner.body.feedback).toHaveLength(1);
    // ...and their own comment in person is not.
    const own = await call(hub, comments(itemId), json("POST", { body: "note to self" }, session(commenter)));
    const commenterWait = await call(
      hub,
      `${comments(itemId)}/wait?timeout_seconds=1&since=${again.body.wait_cursor}`,
      {
        headers: session(commenter),
      },
    );
    // since = cursor 1: comments 2 (the agent's reply) and 3 (their own); only 2 counts.
    expect(commenterWait.body.feedback.map((x: Json) => x.id)).toEqual([started.body.thread.id]);
    expect(own.status).toBe(201);
  });

  it(`at most ${MAX_CONCURRENT_WAITS} waits per process by default; beyond the bound 503 too_many_waits with Retry-After; drain answers in-flight waits as timeouts`, async () => {
    expect(MAX_CONCURRENT_WAITS).toBe(200);
    const waits = new WaitService({ maxConcurrent: 2, pollIntervalMs: 20 });
    const hub = makeHub(t.db, {}, { waits });
    const { owner, itemId } = await sharedItem(hub);
    const path = `${comments(itemId)}/wait?timeout_seconds=30`;
    const first = call(hub, path, { headers: session(owner) });
    const second = call(hub, path, { headers: session(owner) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(waits.active).toBe(2);
    // Raced against 2 s, so a wait that was not refused fails this assertion, not the test timeout.
    const third = await Promise.race([
      call(hub, path, { headers: session(owner) }),
      new Promise<{ status: string; headers: Headers; body: Json }>((resolve) =>
        setTimeout(
          () => resolve({ status: "still waiting after 2 s", headers: new Headers(), body: null }),
          2000,
        ),
      ),
    ]);
    expect(third.status, "the wait beyond the bound is refused at once").toBe(503);
    expect(third.body.error.code).toBe("too_many_waits");
    expect(third.headers.get("retry-after")).toBe("5");

    const drainedAt = Date.now();
    waits.drain();
    const [a, b] = await Promise.all([first, second]);
    expect(Date.now() - drainedAt).toBeLessThan(2000);
    for (const r of [a, b])
      expect(r.body).toEqual({
        feedback: [],
        omitted_threads: 0,
        timed_out: true,
        wait_cursor: expect.any(String),
      });
    expect(waits.active).toBe(0);
    // After the drain a wait answers at once.
    const late = Date.now();
    expect((await call(hub, path, { headers: session(owner) })).body.timed_out).toBe(true);
    expect(Date.now() - late).toBeLessThan(1000);
  });

  it(`at most ${MAX_CONCURRENT_WAITS_PER_CALLER} waits per caller by default; beyond it 429 too_many_waits_for_caller with Retry-After; a caller at its bound does not block another`, async () => {
    expect(MAX_CONCURRENT_WAITS_PER_CALLER).toBe(10);
    expect(new WaitService().maxPerCaller).toBe(10);
    const waits = new WaitService({ maxPerCaller: 2, pollIntervalMs: 20 });
    const hub = makeHub(t.db, {}, { waits });
    const { owner, commenter, itemId } = await sharedItem(hub);
    const agentHeaders = devAgent(owner, ["read"]);
    const path = (s: number) => `${comments(itemId)}/wait?timeout_seconds=${s}`;
    const held = new AbortController();
    const first = call(hub, path(30), { headers: session(owner), signal: held.signal });
    const second = call(hub, path(30), { headers: session(owner), signal: held.signal });
    while (waits.active < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(waits.callers).toBe(1);
    // Raced against 2 s, so a wait that was not refused fails this assertion, not the test timeout.
    const third = await Promise.race([
      call(hub, path(30), { headers: session(owner) }),
      new Promise<{ status: string; headers: Headers; body: Json }>((resolve) =>
        setTimeout(
          () => resolve({ status: "still waiting after 2 s", headers: new Headers(), body: null }),
          2000,
        ),
      ),
    ]);
    expect(third.status, "the caller's third wait is refused at once").toBe(429);
    expect(third.body.error.code).toBe("too_many_waits_for_caller");
    expect(third.body.error.message).toMatch(/already has 2 waits in progress.*let one finish/);
    expect(third.headers.get("retry-after")).toBe("5");
    expect(waits.active, "the refusal took no slot").toBe(2);

    // Another person, and the same person's delegated agent (a caller of its own), still get waits.
    const other = await call(hub, path(1), { headers: session(commenter) });
    expect(other.status).toBe(200);
    expect(other.body.timed_out).toBe(true);
    const viaAgent = await call(hub, `${cliComments(itemId)}/wait?timeout_seconds=1`, {
      headers: agentHeaders,
    });
    expect(viaAgent.status).toBe(200);
    expect(viaAgent.body.timed_out).toBe(true);

    held.abort();
    await Promise.all([first, second]);
    expect(waits.active).toBe(0);
    expect(waits.callers, "no key is left at zero").toBe(0);
  });

  it("the per-caller bound is checked before the process bound: the caller that fills the process hears 429, others 503", async () => {
    const waits = new WaitService({ maxConcurrent: 2, maxPerCaller: 2, pollIntervalMs: 20 });
    const hub = makeHub(t.db, {}, { waits });
    const { owner, commenter, itemId } = await sharedItem(hub);
    const path = `${comments(itemId)}/wait?timeout_seconds=30`;
    const held = new AbortController();
    const pending = [1, 2].map(() => call(hub, path, { headers: session(owner), signal: held.signal }));
    while (waits.active < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    const same = await call(hub, path, { headers: session(owner) });
    expect(same.status).toBe(429);
    expect(same.body.error.code).toBe("too_many_waits_for_caller");
    const other = await call(hub, path, { headers: session(commenter) });
    expect(other.status).toBe(503);
    expect(other.body.error.code).toBe("too_many_waits");
    held.abort();
    await Promise.all(pending);
    expect(waits.callers).toBe(0);
  });

  it("a caller's slot is released on every exit: an answer, an error, the client's abort, the drain", async () => {
    // One slot per caller: if any exit leaked it, the caller's next wait would be refused with 429.
    const waits = new WaitService({ maxPerCaller: 1, pollIntervalMs: 20 });
    const hub = makeHub(t.db, {}, { waits });
    const { owner, commenter, itemId } = await sharedItem(hub);
    const me = await call(hub, "/api/me", { headers: session(owner) });
    const key = waitCallerKey({ kind: "user", userId: me.body.user.id });
    const path = (s: number) => `${comments(itemId)}/wait?timeout_seconds=${s}`;
    const released = async (how: string) => {
      expect(waits.activeFor(key), `released after ${how}`).toBe(0);
      expect(waits.callers, `no key left after ${how}`).toBe(0);
      const next = await call(hub, path(1), { headers: session(owner) });
      expect(next.status, `the next wait after ${how} is accepted`).toBe(200);
    };

    // An answer: pending feedback returns at once.
    await call(hub, comments(itemId), json("POST", { body: "Fix the title" }, session(commenter)));
    const answered = await call(hub, path(30), { headers: session(owner) });
    expect(answered.body.timed_out).toBe(false);
    await released("an answer");

    // An error inside the wait: an item this caller cannot see (the standard 404).
    const { item: hidden } = await publishHtml(hub, session(email("stranger")), "Not shared");
    const refused = await call(hub, `${comments(hidden.id)}/wait?timeout_seconds=30`, {
      headers: session(owner),
    });
    expect(refused).toMatchObject({ status: 404, body: NOT_FOUND });
    await released("an error");
    // ...and an error that is not an HttpError, thrown by the wait itself.
    await expect(
      waits.run(key, undefined, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await released("a thrown error");

    // The client's abort, mid-wait. (The pending feedback is answered first, so the wait blocks.)
    const tid = answered.body.feedback[0].id;
    await call(hub, `${comments(itemId)}/${tid}/replies`, json("POST", { body: "Done" }, session(owner)));
    const controller = new AbortController();
    const aborted = call(hub, path(30), { headers: session(owner), signal: controller.signal });
    while (waits.activeFor(key) < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await aborted;
    await released("the client's abort");

    // The drain.
    const drained = call(hub, path(30), { headers: session(owner) });
    while (waits.activeFor(key) < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    waits.drain();
    expect((await drained).body.timed_out).toBe(true);
    await released("the drain");
  });

  it("the caller key is the token for an agent (the agent without a token id), the user for a person", () => {
    expect(waitCallerKey({ kind: "user", userId: "usr_1" })).toBe("user:usr_1");
    expect(waitCallerKey({ kind: "agent", agentId: "agt_1", tokenScopes: ["read"], tokenId: "tok_1" })).toBe(
      "token:tok_1",
    );
    expect(waitCallerKey({ kind: "agent", agentId: "agt_1", tokenScopes: ["read"] })).toBe("agent:agt_1");
  });

  it("a client that goes away ends its wait: polling stops and the slot is freed", async () => {
    const { clock, state } = countingClock();
    const waits = new WaitService({ clock });
    const hub = makeHub(t.db, {}, { waits });
    const { owner, itemId } = await sharedItem(hub);
    const controller = new AbortController();
    const pending = Promise.resolve(
      hub.app.request(`${comments(itemId)}/wait?timeout_seconds=50`, {
        headers: session(owner),
        signal: controller.signal,
      }),
    ).catch((err: unknown) => err);
    while (state.sleeps < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const atAbort = state.sleeps;
    // Each fake sleep takes about 5 ms of real time, so a wait still polling would add ~20 here.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      state.sleeps - atAbort,
      "at most the poll in flight after the client went away",
    ).toBeLessThanOrEqual(1);
    await pending;
    expect(waits.active).toBe(0);
  });

  it("a reply to a resolved thread reopens it: the reply response shows it open, the agent's wait returns it, the audit row says so", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 20 }) });
    const { owner, commenter, itemId } = await sharedItem(hub);
    const agentHeaders = devAgent(owner, ["read", "publish"]);
    const started = await call(
      hub,
      comments(itemId),
      json("POST", { body: "Wrong total" }, session(commenter)),
    );
    const tid = started.body.thread.id;
    await call(hub, `${cliComments(itemId)}/${tid}/replies`, json("POST", { body: "Fixed" }, agentHeaders));
    const resolved = await call(
      hub,
      `${cliComments(itemId)}/${tid}/resolved`,
      json("PUT", { resolved: true }, agentHeaders),
    );
    expect(resolved.body.thread.resolved).not.toBeNull();
    const quiet = await call(hub, `${cliComments(itemId)}/wait?timeout_seconds=1`, { headers: agentHeaders });
    expect(quiet.body.timed_out).toBe(true);

    // The agent waits; the person replies "still wrong" on the resolved thread.
    const pending = call(hub, `${cliComments(itemId)}/wait?timeout_seconds=20`, { headers: agentHeaders });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const still = await call(
      hub,
      `${comments(itemId)}/${tid}/replies`,
      json("POST", { body: "Still wrong" }, session(commenter)),
    );
    expect(still.status).toBe(201);
    const woke = await pending;
    expect(woke.body.timed_out, "the agent's wait returns the reply on the resolved thread").toBe(false);
    expect(woke.body.feedback.map((x: Json) => x.id)).toEqual([tid]);
    expect(still.body.thread.resolved).toBeNull();
    expect(woke.body.feedback[0].resolved).toBeNull();

    const rows = await t.handle.sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.create' ORDER BY at, id`;
    expect(rows.map((r) => r.detail.reopened)).toEqual([false, false, true]);
    const [reopenRows] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.reopen'`;
    expect(reopenRows?.n).toBe(0);
  });

  it("a person reopening a resolved thread without a reply wakes the agent's wait, with `reopened` on the thread", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 20 }) });
    const { owner, commenter, itemId } = await sharedItem(hub);
    const agentHeaders = devAgent(owner, ["read", "publish"]);
    const started = await call(
      hub,
      comments(itemId),
      json("POST", { body: "Wrong total" }, session(commenter)),
    );
    const tid = started.body.thread.id;
    await call(hub, `${cliComments(itemId)}/${tid}/replies`, json("POST", { body: "Fixed" }, agentHeaders));
    await call(hub, `${cliComments(itemId)}/${tid}/resolved`, json("PUT", { resolved: true }, agentHeaders));
    const quiet = await call(hub, `${cliComments(itemId)}/wait?timeout_seconds=1`, { headers: agentHeaders });
    expect(quiet.body.timed_out).toBe(true);

    // The agent waits from its cursor; the person reopens the thread and writes nothing.
    const pending = call(
      hub,
      `${cliComments(itemId)}/wait?timeout_seconds=20&since=${quiet.body.wait_cursor}`,
      {
        headers: agentHeaders,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const reopen = await call(
      hub,
      `${comments(itemId)}/${tid}/resolved`,
      json("PUT", { resolved: false }, session(commenter)),
    );
    expect(reopen.status).toBe(200);
    const woke = await pending;
    expect(woke.body.timed_out, "the agent's wait returns the thread the person reopened").toBe(false);
    expect(woke.body.feedback.map((x: Json) => x.id)).toEqual([tid]);
    expect(woke.body.feedback[0].reopened).toEqual({
      number: expect.any(Number),
      at: expect.any(String),
      by: { email: commenter, name: expect.any(String) },
      agent: null,
    });
    expect(woke.body.feedback[0].comments.map((c: Json) => c.number)).toEqual([1, 2]);
    expect(woke.body.wait_cursor).not.toBe(quiet.body.wait_cursor);
    // From the new cursor it is not delivered again; a reply clears `reopened`.
    const again = await call(
      hub,
      `${cliComments(itemId)}/wait?timeout_seconds=1&since=${woke.body.wait_cursor}`,
      {
        headers: agentHeaders,
      },
    );
    expect(again.body).toMatchObject({ timed_out: true, feedback: [] });
    const reply = await call(
      hub,
      `${cliComments(itemId)}/${tid}/replies`,
      json("POST", { body: "Done" }, agentHeaders),
    );
    expect(reply.body.comment.number).toBe(4);
    expect(reply.body.thread.reopened).toBeNull();

    const [row] = await t.handle.sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.reopen'`;
    expect(row?.detail).toEqual({ threadId: tid, changed: true, number: 3 });
  });

  it("a grant removed mid-wait ends it with the standard 404", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 20 }) });
    const { owner, viewer, itemId } = await sharedItem(hub);
    const pending = call(hub, `${comments(itemId)}/wait?timeout_seconds=20`, { headers: session(viewer) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await call(hub, `/api/items/${itemId}/share`, json("POST", { remove_people: [viewer] }, session(owner)));
    await call(hub, comments(itemId), json("POST", { body: "after the removal" }, session(owner)));
    expect(await pending).toMatchObject({ status: 404, body: NOT_FOUND });
  });
});
