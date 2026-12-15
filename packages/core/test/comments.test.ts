// Comment threads in core: the access table, numbers, limits, validation, anchors, deletion,
// audit, and `waitForFeedback` (with an injected clock, so no test sleeps for real seconds).
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newId } from "../src/ids.js";
import {
  type AgentPrincipal,
  addVersion,
  type CoreDeps,
  commentActivity,
  createAgentToken,
  decodeCommentCursor,
  deleteComment,
  deleteItem,
  encodeCommentCursor,
  ForbiddenError,
  getItem,
  InvalidError,
  LIST_MAX_COMMENTS,
  LIST_MAX_TEXT_CHARS,
  listItems,
  listItemsPage,
  listThreads,
  MAX_COMMENTS_PER_ITEM,
  MAX_COMMENTS_PER_THREAD,
  NotFoundError,
  type Principal,
  publishItem,
  removeGrant,
  replyToThread,
  resolveAgentToken,
  type Scope,
  setGrant,
  setThreadResolved,
  startThread,
  ThreadChangedError,
  type UserPrincipal,
  type WaitClock,
  waitForFeedback,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

async function agentFor(
  user: UserPrincipal,
  scopes: Scope[],
  kind: "delegated" | "service" = "delegated",
): Promise<AgentPrincipal> {
  const created = await createAgentToken(t.db, user, { name: `${kind}-${scopes.join("+")}`, scopes, kind });
  const principal = await resolveAgentToken(t.db, created.rawToken);
  if (!principal) throw new Error("token did not resolve");
  return principal;
}

/** An item owned by `owner`, with an editor, a commenter and a viewer granted by email-less user grants. */
async function world() {
  const w = await makeOrg(t.db, ["owner", "editor", "commenter", "viewer", "stranger"]);
  const deps = memoryDeps(t.db);
  const { item, version } = await publishItem(deps, w.owner, html(`item ${randomBytes(3).toString("hex")}`));
  for (const [who, role] of [
    ["editor", "editor"],
    ["commenter", "commenter"],
    ["viewer", "viewer"],
  ] as const) {
    await setGrant(deps, w.owner, item.id, { principalType: "user", principalId: w[who].userId, role });
  }
  return { w, deps, item, version };
}

async function auditRows(itemId: string, action?: string) {
  return t.handle.sql<
    { action: string; outcome: string; reason: string | null; detail: Record<string, unknown> }[]
  >`
    SELECT action, outcome, reason, detail FROM audit_events
    WHERE item_id = ${itemId} ${action ? t.handle.sql`AND action = ${action}` : t.handle.sql``}
    ORDER BY at, id`;
}

/** What each operation does for a principal: "ok", or the error class name. */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof NotFoundError) return "not_found";
    if (err instanceof ForbiddenError) return "forbidden";
    if (err instanceof InvalidError) return `invalid: ${err.message}`;
    // Anything else (a database constraint, a bug) is a value too, so an assertion names it.
    return `other: ${(err as Error)?.name}: ${(err as Error)?.message}`;
  }
}

/** A clock whose sleep advances virtual time at once; `onSleep` runs before each sleep returns. */
function fakeClock(onSleep?: (n: number) => void | Promise<void>) {
  const state = { now: 0, sleeps: 0 };
  const clock: WaitClock = {
    now: () => state.now,
    async sleep(ms, signal) {
      state.sleeps++;
      await onSleep?.(state.sleeps);
      if (signal?.aborted) return;
      state.now += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return { clock, state };
}

/** Runs every comment operation as `p` against a thread and a comment by the owner. */
async function tryAll(
  deps: CoreDeps,
  p: Principal,
  itemId: string,
  ownerThreadId: string,
  ownerCommentId: string,
) {
  const { clock } = fakeClock();
  return {
    list: await outcome(listThreads(deps, p, itemId)),
    wait: await outcome(waitForFeedback(deps, p, itemId, { timeoutSeconds: 1, clock })),
    add: await outcome(startThread(deps, p, itemId, { body: "a new thread" })),
    reply: await outcome(replyToThread(deps, p, itemId, ownerThreadId, { body: "a reply" })),
    resolve: await outcome(setThreadResolved(deps, p, itemId, ownerThreadId, true)),
    reopen: await outcome(setThreadResolved(deps, p, itemId, ownerThreadId, false)),
    deleteOthers: await outcome(deleteComment(deps, p, itemId, ownerThreadId, ownerCommentId)),
  };
}

const READ_ONLY = {
  list: "ok",
  wait: "ok",
  add: "forbidden",
  reply: "forbidden",
  resolve: "forbidden",
  reopen: "forbidden",
};
const WRITER = { list: "ok", wait: "ok", add: "ok", reply: "ok", resolve: "ok", reopen: "ok" };
const NONE = {
  list: "not_found",
  wait: "not_found",
  add: "not_found",
  reply: "not_found",
  resolve: "not_found",
  reopen: "not_found",
  deleteOthers: "not_found",
};

describe("comments: the access table", () => {
  it("people at each rank: viewer reads, commenter and up write, only the owner deletes others' comments", async () => {
    const { w, deps, item } = await world();
    const results: Record<string, unknown> = {};
    for (const who of ["owner", "editor", "commenter", "viewer", "stranger"] as const) {
      // A fresh owner comment each time, so the owner's own delete of it is a real delete.
      const { thread, comment } = await startThread(deps, w.owner, item.id, { body: `owner's ${who}` });
      results[who] = await tryAll(deps, w[who], item.id, thread.id, comment.id);
    }
    expect(results).toEqual({
      owner: { ...WRITER, deleteOthers: "ok" },
      editor: { ...WRITER, deleteOthers: "forbidden" },
      commenter: { ...WRITER, deleteOthers: "forbidden" },
      viewer: { ...READ_ONLY, deleteOthers: "forbidden" },
      stranger: NONE,
    });
    // Each refusal was audited under its action with the rule's reason.
    const denied = (await auditRows(item.id)).filter((r) => r.outcome === "denied");
    const reasons = new Set(denied.map((r) => `${r.action}:${r.reason}`));
    for (const expected of [
      "comment.create:insufficient_role",
      "comment.resolve:insufficient_role",
      "comment.reopen:insufficient_role",
      "comment.delete:not_author",
      "comment.list:no_access",
      "comment.wait:no_access",
      "comment.create:no_access",
      "comment.delete:no_access",
    ]) {
      expect(reasons, expected).toContain(expected);
    }
  });

  it("agent tokens of the owner, by scope: read is a viewer, comment and publish write, no scope sees nothing; no agent deletes others' comments", async () => {
    const { w, deps, item } = await world();
    const results: Record<string, unknown> = {};
    const scopeSets: Record<string, Scope[]> = {
      read: ["read"],
      comment: ["comment"],
      publish: ["publish"],
      none: ["share"],
    };
    for (const [name, scopes] of Object.entries(scopeSets)) {
      const agent = await agentFor(w.owner, scopes);
      // A comment by another person (the commenter), so "deleteOthers" is not the owner's own.
      const { thread, comment } = await startThread(deps, w.commenter, item.id, { body: `for ${name}` });
      results[name] = await tryAll(deps, agent, item.id, thread.id, comment.id);
    }
    expect(results).toEqual({
      read: { ...READ_ONLY, deleteOthers: "forbidden" },
      comment: { ...WRITER, deleteOthers: "forbidden" },
      publish: { ...WRITER, deleteOthers: "forbidden" },
      none: NONE,
    });
    const reasons = new Set(
      (await auditRows(item.id)).filter((r) => r.outcome === "denied").map((r) => `${r.action}:${r.reason}`),
    );
    expect(reasons).toContain("comment.create:token_scope");
    expect(reasons).toContain("comment.resolve:token_scope");
    expect(reasons).toContain("comment.delete:not_author");
  });

  it("deleting: the author (in person or through their delegated agent at commenter rank), the owner; not a read token, not another person's agent", async () => {
    const { w, deps, item } = await world();
    const mine = async (body: string) => startThread(deps, w.commenter, item.id, { body });

    // The commenter's own comment, deleted in person.
    const a = await mine("delete me in person");
    expect(await outcome(deleteComment(deps, w.commenter, item.id, a.thread.id, a.comment.id))).toBe("ok");

    // Through one of the commenter's agents with the comment scope.
    const commenterAgent = await agentFor(w.commenter, ["comment"]);
    const b = await mine("delete me through my agent");
    expect(await outcome(deleteComment(deps, commenterAgent, item.id, b.thread.id, b.comment.id))).toBe("ok");

    // A read-only agent of the same person is below commenter: refused.
    const reader = await agentFor(w.commenter, ["read"]);
    const c = await mine("not through a read token");
    expect(await outcome(deleteComment(deps, reader, item.id, c.thread.id, c.comment.id))).toBe("forbidden");

    // An agent of another person (the editor), even with publish: refused.
    const editorAgent = await agentFor(w.editor, ["publish"]);
    expect(await outcome(deleteComment(deps, editorAgent, item.id, c.thread.id, c.comment.id))).toBe(
      "forbidden",
    );
    // The owner's agent is not the owner: refused.
    const ownerAgent = await agentFor(w.owner, ["publish", "share"]);
    expect(await outcome(deleteComment(deps, ownerAgent, item.id, c.thread.id, c.comment.id))).toBe(
      "forbidden",
    );
    // Another commenter-ranked person: refused.
    expect(await outcome(deleteComment(deps, w.editor, item.id, c.thread.id, c.comment.id))).toBe(
      "forbidden",
    );
    // The owner in person: allowed.
    expect(await outcome(deleteComment(deps, w.owner, item.id, c.thread.id, c.comment.id))).toBe("ok");

    // A person demoted to viewer can no longer delete their own comment.
    const d = await mine("written as commenter");
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.commenter.userId,
      role: "viewer",
    });
    expect(await outcome(deleteComment(deps, w.commenter, item.id, d.thread.id, d.comment.id))).toBe(
      "forbidden",
    );

    const rows = await auditRows(item.id, "comment.delete");
    expect(rows.map((r) => [r.outcome, r.reason, r.detail.as ?? null])).toEqual([
      ["allowed", null, "author"],
      ["allowed", null, "author"],
      ["denied", "token_scope", null],
      ["denied", "not_author", null],
      ["denied", "not_author", null],
      ["denied", "not_author", null],
      ["allowed", null, "owner"],
      ["denied", "insufficient_role", null],
    ]);
  });

  it("a service agent comments only with its own grant, and deletes only its own comments", async () => {
    const { w, deps, item } = await world();
    const nuri = await agentFor(w.owner, ["read", "comment"], "service");
    expect(await outcome(startThread(deps, nuri, item.id, { body: "before the grant" }))).toBe("not_found");
    await setGrant(deps, w.owner, item.id, {
      principalType: "agent",
      principalId: nuri.agentId,
      role: "commenter",
    });
    const own = await startThread(deps, nuri, item.id, { body: "from Nuri" });
    expect(own.comment).toMatchObject({
      author: null,
      agent: { id: nuri.agentId },
      mine: true,
      canDelete: true,
    });
    const other = await startThread(deps, w.commenter, item.id, { body: "from a person" });
    expect(await outcome(deleteComment(deps, nuri, item.id, other.thread.id, other.comment.id))).toBe(
      "forbidden",
    );
    const again = await replyToThread(deps, nuri, item.id, own.thread.id, { body: "again" });
    expect(await outcome(deleteComment(deps, nuri, item.id, own.thread.id, own.comment.id))).toBe("ok");
    // The owner may delete a service agent's comment too.
    expect(await outcome(deleteComment(deps, w.owner, item.id, own.thread.id, again.comment.id))).toBe("ok");
  });

  it("an agent principal sees the same author, agent, mine and canDelete on the write response and on a later read; can_comment follows the rank", async () => {
    const { w, deps, item } = await world();
    const agent = await agentFor(w.commenter, ["comment"]);
    const written = await startThread(deps, agent, item.id, {
      body: "agent wrote this",
      quote: "the passage",
    });
    expect(written.comment).toMatchObject({
      number: 1,
      author: { email: "commenter@example.test", name: "commenter" },
      agent: { id: agent.agentId },
      mine: true,
      canDelete: true,
      deleted: false,
    });
    const page = await listThreads(deps, agent, item.id);
    expect(page.entries).toEqual([written.thread]);
    expect(page).toMatchObject({ role: "commenter", canComment: true });

    // The same person in person may delete it (the delete rule), but did not write it: their
    // agent did, so it is not "mine" to them; a read-only token of theirs may not delete it.
    const asPerson = (await listThreads(deps, w.commenter, item.id)).entries[0]?.comments[0];
    expect(asPerson).toMatchObject({ mine: false, canDelete: true });
    const reader = await agentFor(w.commenter, ["read"]);
    const readPage = await listThreads(deps, reader, item.id);
    expect(readPage).toMatchObject({ role: "viewer", canComment: false });
    expect(readPage.entries[0]?.comments[0]).toMatchObject({ mine: false, canDelete: false });
    // The owner may delete it, and it is not theirs.
    expect((await listThreads(deps, w.owner, item.id)).entries[0]?.comments[0]).toMatchObject({
      mine: false,
      canDelete: true,
    });
    expect(await listThreads(deps, w.viewer, item.id)).toMatchObject({ role: "viewer", canComment: false });
  });

  it("mine means written by this caller: a person's own comment read through their agent token is not the token's, and can_delete keeps the delete rule", async () => {
    const { w, deps, item } = await world();
    const agent = await agentFor(w.commenter, ["comment"]);
    const otherAgent = await agentFor(w.commenter, ["comment"]);
    const inPerson = await startThread(deps, w.commenter, item.id, { body: "written in person" });
    await replyToThread(deps, agent, item.id, inPerson.thread.id, { body: "written by the agent" });
    const marks = async (who: Parameters<typeof listThreads>[1]) =>
      (await listThreads(deps, who, item.id)).entries[0]?.comments.map((c) => [c.body, c.mine, c.canDelete]);
    expect(await marks(agent), "through the agent").toEqual([
      ["written in person", false, true],
      ["written by the agent", true, true],
    ]);
    expect(await marks(w.commenter), "the person in person").toEqual([
      ["written in person", true, true],
      ["written by the agent", false, true],
    ]);
    expect(await marks(otherAgent), "another agent of the same person").toEqual([
      ["written in person", false, true],
      ["written by the agent", false, true],
    ]);
    expect(await marks(w.owner), "the owner").toEqual([
      ["written in person", false, true],
      ["written by the agent", false, true],
    ]);
  });
});

describe("comments: numbers, limits, validation, anchors", () => {
  it("numbers are per item from 1, shared by threads and replies, and the cursor round-trips", async () => {
    const { w, deps, item } = await world();
    const a = await startThread(deps, w.owner, item.id, { body: "one" });
    const b = await startThread(deps, w.commenter, item.id, { body: "two" });
    const r = await replyToThread(deps, w.owner, item.id, a.thread.id, { body: "three" });
    expect([a.comment.number, b.comment.number, r.comment.number]).toEqual([1, 2, 3]);
    expect(r.thread.comments.map((c) => c.number)).toEqual([1, 3]);
    // Numbers on another item start again at 1.
    const other = await publishItem(deps, w.owner, html("other"));
    expect((await startThread(deps, w.owner, other.item.id, { body: "x" })).comment.number).toBe(1);
    const page = await listThreads(deps, w.owner, item.id);
    expect(decodeCommentCursor(item.id, page.waitCursor)).toBe(3);
    // A cursor is bound to its item.
    expect(() => decodeCommentCursor(other.item.id, page.waitCursor)).toThrow(InvalidError);
    expect(() => decodeCommentCursor(item.id, "3")).toThrow(InvalidError);
  });

  it("a thread holds at most 200 comments and an item at most 2000 (deleted ones count)", async () => {
    expect([MAX_COMMENTS_PER_THREAD, MAX_COMMENTS_PER_ITEM]).toEqual([200, 2000]);
    const { w, deps, item } = await world();
    const { thread } = await startThread(deps, w.owner, item.id, { body: "first" });
    // 198 more, written directly (numbers 2..199): 199 in the thread.
    await t.handle.sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body)
      SELECT gen_random_uuid(), ${w.orgId}::uuid, ${thread.id}::uuid, ${item.id}::uuid, n, ${w.owner.userId}::uuid, 'filler'
      FROM generate_series(2, 199) AS n`;
    const last = await replyToThread(deps, w.owner, item.id, thread.id, { body: "the 200th" });
    expect(last.comment.number).toBe(200);
    // A tombstone before the newest reply still holds its slot.
    const [prior] = await t.handle.sql<
      { id: string }[]
    >`SELECT id FROM comments WHERE thread_id = ${thread.id} AND number = 199`;
    await deleteComment(deps, w.owner, item.id, thread.id, prior?.id ?? "");
    await expect(replyToThread(deps, w.owner, item.id, thread.id, { body: "201st" })).rejects.toThrow(
      "a thread holds at most 200 comments",
    );
    // Other threads still take comments until the item holds 2000.
    const second = await startThread(deps, w.owner, item.id, { body: "201 on the item" });
    expect(second.comment.number).toBe(201);
    await t.handle.sql`INSERT INTO comment_threads (id, org_id, item_id, version_id)
      SELECT md5(${item.id}::text || n::text)::uuid, ${w.orgId}::uuid, ${item.id}::uuid, ${item.currentVersionId}::uuid
      FROM generate_series(202, 1999) AS n`;
    await t.handle.sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body)
      SELECT gen_random_uuid(), ${w.orgId}::uuid, md5(${item.id}::text || n::text)::uuid, ${item.id}::uuid, n, ${w.owner.userId}::uuid, 'filler'
      FROM generate_series(202, 1999) AS n`;
    const full = await replyToThread(deps, w.owner, item.id, second.thread.id, { body: "the 2000th" });
    expect(full.comment.number).toBe(2000);
    await expect(startThread(deps, w.owner, item.id, { body: "one too many" })).rejects.toThrow(
      "an item holds at most 2000 comments",
    );
    await expect(
      replyToThread(deps, w.owner, item.id, second.thread.id, { body: "nor here" }),
    ).rejects.toThrow("an item holds at most 2000 comments");
    // Cleans up its 2000 rows with the item, so later general reads in this file stay small.
    await deleteItem(deps, w.owner, item.id);
  });

  it("body and quote are trimmed and length-checked in characters, not UTF-16 units", async () => {
    const { w, deps, item } = await world();
    const add = (body: unknown, quote?: unknown) =>
      outcome(startThread(deps, w.owner, item.id, { body: body as string, quote: quote as string }));
    expect(await add("")).toBe("invalid: body must not be empty");
    expect(await add(" \n\t ")).toBe("invalid: body must not be empty");
    expect(await add(42)).toBe("invalid: body must be a string");
    expect(await add("x".repeat(10_001))).toBe("invalid: body must be at most 10000 characters");
    expect(await add("a\u0000b")).toBe("invalid: body must not contain NUL characters");
    expect(await add("ok", "")).toBe("invalid: quote must not be empty");
    expect(await add("ok", "q".repeat(1001))).toBe("invalid: quote must be at most 1000 characters");
    // 10000 astral characters are 20000 UTF-16 units: allowed, and the database agrees.
    const emoji = "\u{1F600}".repeat(10_000);
    const big = await startThread(deps, w.owner, item.id, {
      body: `  ${emoji}  `,
      quote: ` ${"\u{1F600}".repeat(1000)} `,
    });
    expect(big.comment.body).toBe(emoji);
    expect(big.thread.quote).toBe("\u{1F600}".repeat(1000));
    const [row] = await t.handle.sql<
      { n: number }[]
    >`SELECT char_length(body)::int AS n FROM comments WHERE id = ${big.comment.id}`;
    expect(row?.n).toBe(10_000);
    // Without a quote it is null.
    expect((await startThread(deps, w.owner, item.id, { body: "no quote" })).thread.quote).toBeNull();
  });

  it("a thread is anchored to the current version by default; a thread on an older version is outdated; another item's version is not found", async () => {
    const { w, deps, item, version: v1 } = await world();
    const onV1 = await startThread(deps, w.owner, item.id, { body: "on v1" });
    expect(onV1.thread).toMatchObject({ versionId: v1.id, versionNumber: 1, outdated: false });
    const v2 = await addVersion(deps, w.owner, item.id, {
      bytes: bytes("<p>v2</p>"),
      mediaType: "text/html",
    });
    const onV2 = await startThread(deps, w.owner, item.id, { body: "on v2" });
    const explicit = await startThread(deps, w.owner, item.id, { body: "about v1", versionId: v1.id });
    const page = await listThreads(deps, w.owner, item.id);
    expect(page.entries.map((x) => [x.id, x.versionNumber, x.outdated])).toEqual([
      [onV1.thread.id, 1, true],
      [onV2.thread.id, 2, false],
      [explicit.thread.id, 1, true],
    ]);
    expect(onV2.thread.versionId).toBe(v2.id);

    const other = await publishItem(deps, w.owner, html("elsewhere"));
    const before = (await auditRows(item.id, "comment.create")).length;
    await expect(
      startThread(deps, w.owner, item.id, { body: "wrong anchor", versionId: other.version.id }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      startThread(deps, w.owner, item.id, { body: "no anchor", versionId: "ver_nope" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Neither left an audit row (allowed or denied): the request was not answerable.
    expect((await auditRows(item.id, "comment.create")).length).toBe(before);
    // A thread id from another item is not found either.
    const foreign = await startThread(deps, w.owner, other.item.id, { body: "theirs" });
    // Resolving or deleting through the wrong item is refused (no foreign key backs these)...
    expect(await outcome(setThreadResolved(deps, w.owner, item.id, foreign.thread.id, true))).toBe(
      "not_found",
    );
    expect(await outcome(deleteComment(deps, w.owner, item.id, foreign.thread.id, foreign.comment.id))).toBe(
      "not_found",
    );
    expect((await listThreads(deps, w.owner, other.item.id)).entries[0]).toMatchObject({
      resolved: null,
      comments: [{ deleted: false }],
    });
    // ...and so is a reply (a foreign key would also refuse it, as a database error).
    await expect(
      replyToThread(deps, w.owner, item.id, foreign.thread.id, { body: "x" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("status filters and pages by thread, oldest first", async () => {
    const { w, deps, item } = await world();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push((await startThread(deps, w.owner, item.id, { body: `t${i}` })).thread.id);
    await setThreadResolved(deps, w.owner, item.id, ids[1] as string, true);
    await setThreadResolved(deps, w.owner, item.id, ids[3] as string, true);
    const open = await listThreads(deps, w.owner, item.id, { status: "open" });
    expect(open.entries.map((x) => x.id)).toEqual([ids[0], ids[2], ids[4]]);
    const resolved = await listThreads(deps, w.owner, item.id, { status: "resolved" });
    expect(resolved.entries.map((x) => x.id)).toEqual([ids[1], ids[3]]);
    expect(resolved.entries[0]?.resolved).toMatchObject({ by: { email: "owner@example.test" }, agent: null });
    const p1 = await listThreads(deps, w.owner, item.id, { limit: 2 });
    const p2 = await listThreads(deps, w.owner, item.id, { limit: 2, cursor: p1.nextCursor as string });
    const p3 = await listThreads(deps, w.owner, item.id, { limit: 2, cursor: p2.nextCursor as string });
    expect([...p1.entries, ...p2.entries, ...p3.entries].map((x) => x.id)).toEqual(ids);
    expect(p3.nextCursor).toBeNull();
    await expect(listThreads(deps, w.owner, item.id, { status: "closed" as never })).rejects.toBeInstanceOf(
      InvalidError,
    );
  });
});

describe("comments: thread counts on getItem", () => {
  it("counts follow start, resolve, a reopening reply and a comment deletion; a viewer sees what the owner sees; no access is not found", async () => {
    const { w, deps, item } = await world();
    const counts = async (p: Principal = w.owner) =>
      (await getItem(deps, p, item.id, { commentCounts: true })).commentCounts;
    expect(await counts()).toEqual({ threads: 0, openThreads: 0 });
    // Only when asked: internal lookups and lists do not carry them.
    expect((await getItem(deps, w.owner, item.id)).commentCounts).toBeUndefined();

    const a = await startThread(deps, w.owner, item.id, { body: "a" });
    const b = await startThread(deps, w.commenter, item.id, { body: "b" });
    expect(await counts()).toEqual({ threads: 2, openThreads: 2 });
    await setThreadResolved(deps, w.owner, item.id, a.thread.id, true);
    expect(await counts()).toEqual({ threads: 2, openThreads: 1 });
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "reopens a" });
    expect(await counts()).toEqual({ threads: 2, openThreads: 2 });
    await setThreadResolved(deps, w.owner, item.id, b.thread.id, true);
    // Deleting a resolved thread's only comment removes the thread.
    await deleteComment(deps, w.commenter, item.id, b.thread.id, b.comment.id);
    expect(await counts()).toEqual({ threads: 1, openThreads: 1 });

    const reader = await agentFor(w.viewer, ["read"]);
    for (const p of [w.viewer, w.commenter, reader])
      expect(await counts(p)).toEqual({ threads: 1, openThreads: 1 });
    await expect(counts(w.stranger)).rejects.toBeInstanceOf(NotFoundError);
    expect((await listItems(deps, w.owner)).every((i) => i.commentCounts === undefined)).toBe(true);
    // Another item's threads are not counted.
    const other = await publishItem(deps, w.owner, html("no threads"));
    expect((await getItem(deps, w.owner, other.item.id, { commentCounts: true })).commentCounts).toEqual({
      threads: 0,
      openThreads: 0,
    });
  });
});

describe("comments list: the size bound", () => {
  /** A thread of `n` comments of `size` characters each, by `p`. */
  async function longThread(deps: CoreDeps, p: Principal, itemId: string, n: number, size: number) {
    const body = (i: number) => `c${i} `.padEnd(size, "x");
    const first = await startThread(deps, p, itemId, { body: body(0) });
    for (let i = 1; i < n; i++) await replyToThread(deps, p, itemId, first.thread.id, { body: body(i) });
    return first.thread.id;
  }
  type Page = Awaited<ReturnType<typeof listThreads>>;
  const size = (page: Page) => ({
    comments: page.entries.reduce((n, t) => n + t.comments.length, 0),
    chars: page.entries.reduce(
      (n, t) => n + (t.quote?.length ?? 0) + t.comments.reduce((m, c) => m + (c.body?.length ?? 0), 0),
      0,
    ),
  });
  /** Follows nextCursor from the first page to the end, the documented loop. */
  async function walk(
    deps: CoreDeps,
    p: Principal,
    itemId: string,
    opts: Parameters<typeof listThreads>[3] = {},
  ) {
    const pages: Page[] = [];
    let cursor: string | undefined;
    do {
      const page = await listThreads(deps, p, itemId, { ...opts, ...(cursor ? { cursor } : {}) });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && pages.length < 50);
    return pages;
  }
  const numbers = (pages: Page[]) =>
    pages.flatMap((p) => p.entries.flatMap((t) => t.comments.map((c) => c.number)));

  it(`a page holds at most ${LIST_MAX_COMMENTS} comments and ${LIST_MAX_TEXT_CHARS} characters and ends at a thread boundary; the cursor walk reads every comment once`, async () => {
    const { w, deps, item } = await world();
    for (let i = 0; i < 6; i++) await longThread(deps, w.commenter, item.id, 12, 1000);
    const pages = await walk(deps, w.viewer, item.id);
    // 12 000 characters a thread: three fit in 40 000, a fourth does not.
    expect(pages.map((p) => p.entries.length)).toEqual([3, 3]);
    for (const page of pages) {
      expect(size(page).comments).toBeLessThanOrEqual(LIST_MAX_COMMENTS);
      expect(size(page).chars).toBeLessThanOrEqual(LIST_MAX_TEXT_CHARS);
      for (const t of page.entries)
        expect([t.omittedComments, t.moreComments, t.comments.length]).toEqual([0, 0, 12]);
    }
    expect(numbers(pages)).toEqual(Array.from({ length: 72 }, (_, i) => i + 1));
    expect(pages[1]?.nextCursor).toBeNull();
    // The thread limit still applies, and small threads are not affected by the budget.
    const two = await listThreads(deps, w.viewer, item.id, { limit: 2 });
    expect(two.entries.length).toBe(2);
    expect(two.nextCursor).not.toBeNull();
  });

  it("a thread too large for a page is cut to its oldest comments and the cursor goes on inside it; the thread filter reads it alone", async () => {
    const { w, deps, item } = await world();
    const big = await longThread(deps, w.commenter, item.id, 120, 1000);
    const small = await startThread(deps, w.owner, item.id, { body: "after the big one" });
    const pages = await walk(deps, w.viewer, item.id);
    const shape = pages.map((p) =>
      p.entries.map((t) => [
        t.id === big ? "big" : "small",
        t.comments[0]?.number,
        t.comments.length,
        t.omittedComments,
        t.moreComments,
      ]),
    );
    expect(shape).toEqual([
      [["big", 1, 40, 0, 80]],
      [["big", 41, 40, 40, 40]],
      // The rest of the big thread fills the page to the character; the small thread is next.
      [["big", 81, 40, 80, 0]],
      [["small", 121, 1, 0, 0]],
    ]);
    for (const page of pages) expect(size(page).chars).toBeLessThanOrEqual(LIST_MAX_TEXT_CHARS);
    expect(numbers(pages)).toEqual(Array.from({ length: 121 }, (_, i) => i + 1));
    // The quote stays with the thread on every page; startsThread only on the first comment.
    expect(
      pages.flatMap((p) =>
        p.entries.flatMap((t) => t.comments.filter((c) => c.startsThread).map((c) => c.number)),
      ),
    ).toEqual([1, 121]);

    const alone = await walk(deps, w.viewer, item.id, { threadId: big });
    expect(alone.map((p) => p.entries.map((t) => t.id))).toEqual([[big], [big], [big]]);
    expect(numbers(alone)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    expect(
      (await listThreads(deps, w.viewer, item.id, { threadId: small.thread.id })).entries.map((t) => t.id),
    ).toEqual([small.thread.id]);
    // With a status filter the cut and the cursor work the same way.
    expect(numbers(await walk(deps, w.viewer, item.id, { status: "open" }))).toHaveLength(121);
  });

  it("a wait that follows a cut list delivers what the list left out; after the last page it delivers nothing again", async () => {
    const { w, deps, item } = await world();
    for (let i = 0; i < 6; i++) await longThread(deps, w.commenter, item.id, 12, 1000);
    const agent = await agentFor(w.owner, ["read", "publish"]);
    const first = await listThreads(deps, agent, item.id);
    expect(first.entries.length).toBe(3);
    // Held one below the lowest number the page left out (37), not the item's highest (72).
    expect(decodeCommentCursor(item.id, first.waitCursor)).toBe(36);
    const { clock } = fakeClock();
    const waited = await waitForFeedback(deps, agent, item.id, {
      since: first.waitCursor,
      timeoutSeconds: 1,
      clock,
    });
    expect(waited.timedOut).toBe(false);
    const listed = new Set(first.entries.map((t) => t.id));
    const rest = waited.feedback.filter((t) => !listed.has(t.id));
    expect(rest.flatMap((t) => t.comments.map((c) => c.number))).toEqual(
      Array.from({ length: 36 }, (_, i) => i + 37),
    );

    // The last page of the walk leaves nothing out: its cursor is the item's highest number.
    const second = await listThreads(deps, agent, item.id, { cursor: first.nextCursor ?? "" });
    expect(second.nextCursor).toBeNull();
    expect(decodeCommentCursor(item.id, second.waitCursor)).toBe(72);
    const quiet = await waitForFeedback(deps, agent, item.id, {
      since: second.waitCursor,
      timeoutSeconds: 1,
      clock,
    });
    expect(quiet.timedOut).toBe(true);
  });

  it("a page that cut a thread holds the wait cursor below the cut's rest; a wait that cuts says so, and the thread filter reads what it left out", async () => {
    const { w, deps, item } = await world();
    const big = await longThread(deps, w.commenter, item.id, 120, 1000);
    const agent = await agentFor(w.owner, ["read", "publish"]);
    const first = await listThreads(deps, agent, item.id);
    expect(first.entries[0]?.moreComments).toBe(80);
    expect(decodeCommentCursor(item.id, first.waitCursor)).toBe(40);
    const { clock } = fakeClock();
    const waited = await waitForFeedback(deps, agent, item.id, {
      since: first.waitCursor,
      timeoutSeconds: 1,
      clock,
    });
    // The wait's own budget keeps the newest 40 (81..120) and says the 80 older ones are left out.
    const t = waited.feedback[0];
    expect([t?.id, t?.comments[0]?.number, t?.omittedComments, t?.moreComments]).toEqual([big, 81, 80, 0]);
    // The thread filter, from the start, reads those (41..80) as well: nothing is unreachable.
    const seen = new Set(
      [...first.entries, ...waited.feedback].flatMap((x) => x.comments.map((c) => c.number)),
    );
    for (const page of await walk(deps, agent, item.id, { threadId: big })) {
      for (const x of page.entries) for (const c of x.comments) seen.add(c.number);
    }
    expect(seen.size).toBe(120);
  });

  it("a walk finishes the thread it began: resolved between two pages of an open walk, reopened between two pages of a resolved walk", async () => {
    const { w, deps, item } = await world();
    // A: five comments of 10000 characters, so a page holds four; B after it, small.
    const a = await longThread(deps, w.commenter, item.id, 5, 10_000);
    const b = await startThread(deps, w.commenter, item.id, { body: "the next thread" });
    const agent = await agentFor(w.owner, ["read", "publish"]);
    // Open walk; A is resolved (and B too) before page two.
    const first = await listThreads(deps, agent, item.id, { status: "open" });
    expect(first.entries.map((t) => [t.id, t.comments.length, t.moreComments])).toEqual([[a, 4, 1]]);
    await setThreadResolved(deps, w.owner, item.id, a, true);
    await setThreadResolved(deps, w.owner, item.id, b.thread.id, true);
    const second = await listThreads(deps, agent, item.id, {
      status: "open",
      cursor: first.nextCursor ?? "",
    });
    expect(
      second.entries.map((t) => [t.id, t.comments.map((c) => c.number), t.omittedComments, t.moreComments]),
      "the rest of A, though A is resolved now; B is not (the filter applies after A)",
    ).toEqual([[a, [5], 4, 0]]);
    expect(second.nextCursor).toBeNull();

    // Resolved walk; A is reopened before page two.
    const r1 = await listThreads(deps, agent, item.id, { status: "resolved" });
    expect(r1.entries.map((t) => [t.id, t.comments.length])).toEqual([[a, 4]]);
    await setThreadResolved(deps, w.commenter, item.id, a, false);
    const r2 = await listThreads(deps, agent, item.id, { status: "resolved", cursor: r1.nextCursor ?? "" });
    expect(r2.entries.map((t) => [t.id, t.comments.map((c) => c.number)])).toEqual([
      [a, [5]],
      [b.thread.id, [6]],
    ]);
  });

  it("the last page's wait cursor never passes a comment an earlier page said was still to come", async () => {
    const { w, deps, item } = await world();
    const a = await longThread(deps, w.commenter, item.id, 5, 10_000);
    const agent = await agentFor(w.owner, ["read", "publish"]);
    const first = await listThreads(deps, agent, item.id, { status: "open" });
    expect(first.entries[0]?.moreComments).toBe(1);
    await setThreadResolved(deps, w.owner, item.id, a, true);
    const last = await listThreads(deps, agent, item.id, { status: "open", cursor: first.nextCursor ?? "" });
    const delivered = new Set(
      [...first.entries, ...last.entries].flatMap((t) => t.comments.map((c) => c.number)),
    );
    const cursor = decodeCommentCursor(item.id, last.waitCursor);
    // Every comment at or below the cursor was delivered by the walk.
    for (let n = 1; n <= cursor; n++)
      expect(delivered.has(n), `comment ${n} at or below the cursor`).toBe(true);
  });

  it("the comment cap alone: 51 short comments in one thread are read 50 then 1", async () => {
    const { w, deps, item } = await world();
    const id = await longThread(deps, w.commenter, item.id, 51, 10);
    const pages = await walk(deps, w.viewer, item.id);
    expect(
      pages.map((p) =>
        p.entries.map((t) => [t.id === id, t.comments.length, t.omittedComments, t.moreComments]),
      ),
    ).toEqual([[[true, 50, 0, 1]], [[true, 1, 50, 0]]]);
    expect(numbers(pages)).toEqual(Array.from({ length: 51 }, (_, i) => i + 1));
  });

  it("a reply written between pages to a thread an earlier page carried whole is delivered by a wait from the walk's last cursor", async () => {
    const { w, deps, item } = await world();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await longThread(deps, w.commenter, item.id, 12, 1000));
    const agent = await agentFor(w.owner, ["read", "publish"]);
    const first = await listThreads(deps, agent, item.id);
    // Thread 1 was on page 1, whole; a reply to it lands before page 2 is read.
    await replyToThread(deps, w.commenter, item.id, ids[0] as string, { body: "between the pages" });
    const second = await listThreads(deps, agent, item.id, { cursor: first.nextCursor ?? "" });
    expect(second.nextCursor).toBeNull();
    expect(second.entries.flatMap((t) => t.comments.map((c) => c.body))).not.toContain("between the pages");
    // The walk began at 72; the reply is 73. The last page's cursor is the walk's mark, not 73.
    expect(decodeCommentCursor(item.id, second.waitCursor)).toBe(72);
    const { clock } = fakeClock();
    const waited = await waitForFeedback(deps, agent, item.id, {
      since: second.waitCursor,
      timeoutSeconds: 1,
      clock,
    });
    expect(waited.feedback.flatMap((t) => t.comments.map((c) => c.body))).toContain("between the pages");
  });

  it("wait cuts a thread and leaves another out; reading the cut one with thread_id does not lose the other", async () => {
    const { w, deps, item } = await world();
    // A: five comments of 10000 characters (numbers 1..5); B: one comment (6).
    const a = await longThread(deps, w.commenter, item.id, 5, 10_000);
    const b = await startThread(deps, w.commenter, item.id, { body: "the other point" });
    const agent = await agentFor(w.owner, ["read", "publish"]);
    const { clock } = fakeClock();
    const waited = await waitForFeedback(deps, agent, item.id, { timeoutSeconds: 1, clock });
    expect([waited.feedback.map((t) => t.id), waited.omittedThreads]).toEqual([[a], 1]);
    // The agent reads A in full with the thread filter...
    const pages = await walk(deps, agent, item.id, { threadId: a });
    expect(numbers(pages)).toEqual([1, 2, 3, 4, 5]);
    // ...and the last page's wait cursor is held below B, so a wait from it still brings B.
    const last = pages[pages.length - 1] as Page;
    expect(decodeCommentCursor(item.id, last.waitCursor)).toBe(5);
    const next = await waitForFeedback(deps, agent, item.id, {
      since: last.waitCursor,
      timeoutSeconds: 1,
      clock,
    });
    expect(next.feedback.map((t) => t.id)).toContain(b.thread.id);
  });

  it("cursors: a position inside a row is refused where it is not meant to be, and must be a positive integer", async () => {
    const { w, deps, item } = await world();
    for (let i = 0; i < 3; i++) await startThread(deps, w.owner, item.id, { body: `t${i}` });
    const one = await listThreads(deps, w.owner, item.id, { limit: 1 });
    const next = await listThreads(deps, w.owner, item.id, { limit: 1, cursor: one.nextCursor ?? "" });
    expect(next.entries.map((t) => t.comments[0]?.body)).toEqual(["t1"]);
    const [ts, id] = JSON.parse(Buffer.from(one.nextCursor ?? "", "base64url").toString("utf8")) as [
      string,
      string,
    ];
    const within = (n: unknown, mark: unknown = 99) =>
      Buffer.from(JSON.stringify([ts, id, n, mark]), "utf8").toString("base64url");
    const threePart = Buffer.from(JSON.stringify([ts, id, 1]), "utf8").toString("base64url");
    // A list cursor from the release before the bound (two parts, no walk mark) is refused, so the
    // caller starts the walk again: without the mark its last wait cursor could pass a reply
    // written meanwhile. The same two parts still page other lists.
    const twoPart = Buffer.from(JSON.stringify([ts, id]), "utf8").toString("base64url");
    await expect(listThreads(deps, w.owner, item.id, { cursor: twoPart })).rejects.toThrow("invalid cursor");
    expect((await listItemsPage(deps, w.owner, { cursor: twoPart })).entries).toBeDefined();
    await expect(listItemsPage(deps, w.owner, { cursor: within(3) })).rejects.toBeInstanceOf(InvalidError);
    await expect(listThreads(deps, w.owner, item.id, { cursor: threePart })).rejects.toBeInstanceOf(
      InvalidError,
    );
    // A timestamp of the right shape that is no instant is refused before any SQL, here and elsewhere.
    const noDay = (parts: unknown[]) => Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
    await expect(
      listThreads(deps, w.owner, item.id, { cursor: noDay(["2026-02-30T12:30:00.123456Z", id, 0, 5]) }),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(
      listItemsPage(deps, w.owner, { cursor: noDay(["2026-02-30T12:30:00.123456Z", id]) }),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(listThreads(deps, w.owner, item.id, { cursor: within(1, -1) })).rejects.toBeInstanceOf(
      InvalidError,
    );
    // 0 is "no position inside the row": the plain next thread.
    expect(
      (await listThreads(deps, w.owner, item.id, { cursor: within(0) })).entries.map(
        (t) => t.comments[0]?.body,
      ),
    ).toEqual(["t1", "t2"]);
    for (const bad of [-1, 1.5, "3"]) {
      await expect(listThreads(deps, w.owner, item.id, { cursor: within(bad) })).rejects.toBeInstanceOf(
        InvalidError,
      );
    }
    // A position inside t0 goes on inside it: nothing in t0 is above comment 1, so it is skipped.
    expect(
      (await listThreads(deps, w.owner, item.id, { cursor: within(1) })).entries.map(
        (t) => t.comments[0]?.body,
      ),
    ).toEqual(["t1", "t2"]);
  });
});

describe("comments: the activity probe", () => {
  it("is numbers only, and moves on a new thread, a reply, a resolve, an explicit reopen and a deletion; a list carries the same marker", async () => {
    const { w, deps, item } = await world();
    const probe = (p: Principal = w.viewer) => commentActivity(deps, p, item.id);
    const empty = await probe();
    expect(empty).toEqual({
      threads: 0,
      openThreads: 0,
      latestNumber: 0,
      deletedComments: 0,
      revision: 0,
      role: "viewer",
    });
    // Numbers, and the caller's own role: nothing else.
    expect(Object.keys(empty).sort()).toEqual([
      "deletedComments",
      "latestNumber",
      "openThreads",
      "revision",
      "role",
      "threads",
    ]);

    const seen: unknown[] = [empty];
    const step = async (expected: Record<string, number>) => {
      const now = await probe();
      expect(now).toEqual({ revision: 0, ...expected, role: "viewer" });
      // Every step differs from every earlier one: the page would list again each time.
      for (const before of seen) expect(now).not.toEqual(before);
      seen.push(now);
      // The list reads the same marker, so a page that just listed has nothing to catch up on.
      expect((await listThreads(deps, w.viewer, item.id)).activity).toEqual(now);
    };
    const a = await startThread(deps, w.commenter, item.id, { body: "a" });
    await step({ threads: 1, openThreads: 1, latestNumber: 1, deletedComments: 0 });
    const r = await replyToThread(deps, w.owner, item.id, a.thread.id, { body: "reply" });
    await step({ threads: 1, openThreads: 1, latestNumber: 2, deletedComments: 0 });
    await setThreadResolved(deps, w.owner, item.id, a.thread.id, true);
    await step({ threads: 1, openThreads: 0, latestNumber: 2, deletedComments: 0 });
    await setThreadResolved(deps, w.commenter, item.id, a.thread.id, false);
    await step({ threads: 1, openThreads: 1, latestNumber: 3, deletedComments: 0 });
    await deleteComment(deps, w.owner, item.id, a.thread.id, r.comment.id);
    await step({ threads: 1, openThreads: 1, latestNumber: 3, deletedComments: 0, revision: 1 });
    // Reopening an open thread changes nothing.
    await setThreadResolved(deps, w.owner, item.id, a.thread.id, false);
    expect(await probe()).toEqual(seen[seen.length - 1]);
    // Another item's comments are not counted.
    const other = await publishItem(deps, w.owner, html("quiet"));
    expect(await commentActivity(deps, w.owner, other.item.id)).toEqual({ ...empty, role: "owner" });
  });

  it("carries the caller's own role, so a change of the caller's rights changes the marker; the list carries the same", async () => {
    const { w, deps, item } = await world();
    await startThread(deps, w.owner, item.id, { body: "x" });
    const before = await commentActivity(deps, w.viewer, item.id);
    expect(before.role).toBe("viewer");
    expect((await listThreads(deps, w.viewer, item.id)).activity).toEqual(before);
    // Nothing about the comments changes; only the caller's grant.
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.viewer.userId,
      role: "commenter",
    });
    const after = await commentActivity(deps, w.viewer, item.id);
    expect(after).not.toEqual(before);
    expect(after).toEqual({ ...before, role: "commenter" });
    expect((await listThreads(deps, w.viewer, item.id)).activity).toEqual(after);
    // Another caller's marker says its own role, nothing about the viewer's.
    expect((await commentActivity(deps, w.owner, item.id)).role).toBe("owner");
    const reader = await agentFor(w.owner, ["read"]);
    expect((await commentActivity(deps, reader, item.id)).role).toBe("viewer");
  });

  it("an allowed probe writes no audit row; no access and no such item are the same not-found, audited as comment.activity", async () => {
    const { w, deps, item } = await world();
    await startThread(deps, w.commenter, item.id, { body: "x" });
    const reader = await agentFor(w.viewer, ["read"]);
    const before = (await auditRows(item.id)).length;
    for (const p of [w.owner, w.editor, w.commenter, w.viewer, reader]) {
      expect((await commentActivity(deps, p, item.id)).threads).toBe(1);
    }
    expect((await auditRows(item.id)).length, "allowed probes are not audited").toBe(before);

    const noScope = await agentFor(w.owner, ["share"]);
    const missing = `itm_${randomUUID()}`;
    const errors: string[] = [];
    for (const [p, id] of [
      [w.stranger, item.id],
      [noScope, item.id],
      [w.owner, missing],
    ] as const) {
      const err = await commentActivity(deps, p, id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotFoundError);
      errors.push((err as Error).message);
    }
    expect(new Set(errors).size, "one answer for no access and for no such item").toBe(1);
    const denied = (await auditRows(item.id, "comment.activity")).map((x) => [x.outcome, x.reason]);
    expect(denied).toEqual([
      ["denied", "no_access"],
      ["denied", "no_access"],
    ]);
    expect((await auditRows(missing, "comment.activity")).map((x) => [x.outcome, x.reason])).toEqual([
      ["denied", "not_found"],
    ]);
  });
});

describe("comments: deletion", () => {
  it("deleting a passage thread's first comment drops the passage and keeps the element point", async () => {
    const { w, deps, item, version } = await world();
    const point = { kind: "html" as const, path: [0], tag: "p", x: 0.3, y: 0.5 };
    const anchor = { ...point, text: { exact: "item", prefix: "", suffix: " 1" } };
    const t1 = await startThread(deps, w.commenter, item.id, {
      body: "first",
      versionId: version.id,
      anchor,
    });
    expect(t1.thread).toMatchObject({ quote: "item", anchor });
    let [row] = await t.handle
      .sql`SELECT quote, html_anchor, anchor FROM comment_threads WHERE id = ${t1.thread.id}`;
    // The columns an older release reads are written too.
    expect(row).toEqual({ quote: "item", html_anchor: { path: [0], tag: "p", x: 0.3, y: 0.5 }, anchor });

    await replyToThread(deps, w.commenter, item.id, t1.thread.id, { body: "reply" });
    const { thread } = await deleteComment(deps, w.commenter, item.id, t1.thread.id, t1.comment.id);
    expect(thread).toMatchObject({ quote: null, anchor: point });
    [row] = await t.handle
      .sql`SELECT quote, html_anchor, anchor FROM comment_threads WHERE id = ${t1.thread.id}`;
    expect(row).toEqual({ quote: null, html_anchor: { path: [0], tag: "p", x: 0.3, y: 0.5 }, anchor: point });

    // A text anchor is only a passage: it goes entirely.
    const t2 = await startThread(deps, w.commenter, item.id, { body: "about", quote: "the passage" });
    expect(t2.thread.anchor).toEqual({ kind: "text", text: { exact: "the passage" } });
    await replyToThread(deps, w.commenter, item.id, t2.thread.id, { body: "reply" });
    const gone = await deleteComment(deps, w.commenter, item.id, t2.thread.id, t2.comment.id);
    expect(gone.thread).toMatchObject({ quote: null, anchor: null });
  });

  it("reads a row an older release wrote (no anchor) from its quote and element point", async () => {
    const { w, deps, item } = await world();
    const t1 = await startThread(deps, w.commenter, item.id, { body: "old", quote: "item" });
    await t.handle.sql`UPDATE comment_threads
      SET anchor = NULL, html_anchor = ${JSON.stringify({ path: [0], tag: "p", x: 0.5, y: 0.5 })}::jsonb
      WHERE id = ${t1.thread.id}`;
    const listed = (await listThreads(deps, w.owner, item.id)).entries.find((x) => x.id === t1.thread.id);
    expect(listed).toMatchObject({
      quote: "item",
      anchor: { kind: "html", path: [0], tag: "p", x: 0.5, y: 0.5, text: { exact: "item" } },
    });
  });

  it("deleting a thread's first comment removes its quote everywhere; a reply leaves it; the owner may, another commenter may not", async () => {
    const { w, deps, item } = await world();
    const agent = await agentFor(w.owner, ["read", "publish"]);
    const { clock } = fakeClock();
    const quote = "EMEA total: 12";

    // A reply's deletion leaves the quote.
    const t1 = await startThread(deps, w.commenter, item.id, { body: "wrong total", quote });
    const r1 = await replyToThread(deps, w.commenter, item.id, t1.thread.id, { body: "and the date" });
    const afterReply = await deleteComment(deps, w.commenter, item.id, t1.thread.id, r1.comment.id);
    expect(afterReply.thread?.quote).toBe(quote);
    // Another commenter, not the author, still cannot delete the first comment; the quote stays.
    expect(await outcome(deleteComment(deps, w.editor, item.id, t1.thread.id, t1.comment.id))).toBe(
      "forbidden",
    );
    expect((await listThreads(deps, w.owner, item.id)).entries[0]?.quote).toBe(quote);

    // The author deletes the first comment: the write response, the list and a wait delivery all
    // show no quote.
    await replyToThread(deps, w.commenter, item.id, t1.thread.id, { body: "later reply" });
    const { thread: gone } = await deleteComment(deps, w.commenter, item.id, t1.thread.id, t1.comment.id);
    expect(gone?.quote, "the write response").toBeNull();
    expect((await listThreads(deps, w.owner, item.id)).entries[0]?.quote, "the list").toBeNull();
    await replyToThread(deps, w.commenter, item.id, t1.thread.id, {
      body: "wakes the agent",
    });
    const delivered = await waitForFeedback(deps, agent, item.id, { clock });
    expect(delivered.feedback.find((x) => x.id === t1.thread.id)?.quote, "a wait delivery").toBeNull();
    const [row] = await t.handle.sql`SELECT quote FROM comment_threads WHERE id = ${t1.thread.id}`;
    expect(row?.quote).toBeNull();

    // The owner deletes someone else's first comment: the quote goes too.
    const t2 = await startThread(deps, w.commenter, item.id, { body: "second thread", quote: "Q2" });
    expect((await deleteComment(deps, w.owner, item.id, t2.thread.id, t2.comment.id)).thread).toBeNull();
    // A first comment with no quote: nothing to remove.
    const t3 = await startThread(deps, w.commenter, item.id, { body: "no quote" });
    await deleteComment(deps, w.commenter, item.id, t3.thread.id, t3.comment.id);

    const rows = await auditRows(item.id, "comment.delete");
    expect(
      rows.map((r) => [
        r.outcome,
        r.detail.as ?? null,
        r.detail.changed ?? null,
        r.detail.quoteRemoved ?? null,
      ]),
    ).toEqual([
      ["allowed", "author", true, false],
      ["denied", null, null, null],
      ["allowed", "author", true, true],
      ["allowed", "owner", true, true],
      ["allowed", "author", true, false],
    ]);
  });

  it("a deleted comment keeps its row and number with no body; the thread stays when its first comment is deleted; deleting again changes nothing", async () => {
    const { w, deps, item } = await world();
    const { thread, comment } = await startThread(deps, w.commenter, item.id, { body: "first", quote: "q" });
    await replyToThread(deps, w.owner, item.id, thread.id, { body: "second" });
    const { thread: after } = await deleteComment(deps, w.commenter, item.id, thread.id, comment.id);
    expect(after?.comments.map((c) => [c.number, c.deleted, c.body, c.canDelete])).toEqual([
      [1, true, null, false],
      [2, false, "second", false],
    ]);
    // The quote belonged to the deleted first comment.
    expect(after?.quote).toBeNull();
    expect(after?.comments.map((c) => c.startsThread)).toEqual([true, false]);
    const [row] = await t.handle
      .sql`SELECT body, deleted_at, deleted_by_user_id FROM comments WHERE id = ${comment.id}`;
    expect(row).toMatchObject({ body: null, deleted_by_user_id: w.commenter.userId });
    expect(row?.deleted_at).not.toBeNull();
    await deleteComment(deps, w.commenter, item.id, thread.id, comment.id);
    expect(
      (await auditRows(item.id, "comment.delete")).map((r) => [r.detail.changed, r.detail.quoteRemoved]),
    ).toEqual([
      [true, true],
      [false, false],
    ]);
    // A comment id from another thread of the item is not found in this one.
    const other = await startThread(deps, w.owner, item.id, { body: "elsewhere" });
    await expect(deleteComment(deps, w.owner, item.id, thread.id, other.comment.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("deleting the item deletes its threads and comments in the same transaction, and counts them in item.delete", async () => {
    const { w, deps, item } = await world();
    const a = await startThread(deps, w.owner, item.id, { body: "one" });
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "two" });
    await startThread(deps, w.commenter, item.id, { body: "three" });
    const result = await deleteItem(deps, w.owner, item.id);
    expect(result).toMatchObject({ threadsDeleted: 2, commentsDeleted: 3 });
    const [left] = await t.handle.sql<{ threads: number; comments: number }[]>`
      SELECT (SELECT count(*)::int FROM comment_threads WHERE item_id = ${item.id}) AS threads,
             (SELECT count(*)::int FROM comments WHERE item_id = ${item.id}) AS comments`;
    expect(left).toEqual({ threads: 0, comments: 0 });
    const [tomb] = await auditRows(item.id, "item.delete");
    expect(tomb?.detail).toMatchObject({ threadsDeleted: 2, commentsDeleted: 3 });
    // The comment audit rows keep the ids.
    expect((await auditRows(item.id, "comment.create")).map((r) => r.detail.threadId)).toContain(a.thread.id);

    // A failed delete keeps them (same transaction).
    const second = await publishItem(deps, w.owner, html("kept"));
    await startThread(deps, w.owner, second.item.id, { body: "survives" });
    const failing = {
      ...deps,
      hooks: {
        beforeCommit: () => {
          throw new Error("boom");
        },
      },
    };
    await expect(deleteItem(failing, w.owner, second.item.id)).rejects.toThrow("boom");
    expect((await listThreads(deps, w.owner, second.item.id)).entries).toHaveLength(1);
  });
});

describe("comments: audit", () => {
  it("every action is audited allowed and denied, and no audit row anywhere holds a body or a quote", async () => {
    const { w, deps, item } = await world();
    const marker = `SECRET-${randomBytes(6).toString("hex")}`;
    const body = (s: string) => `${s} ${marker} body`;
    const quote = `${marker} quote`;
    const agent = await agentFor(w.commenter, ["comment"]);
    const reader = await agentFor(w.viewer, ["read"]);
    const { clock } = fakeClock();

    const a = await startThread(deps, w.owner, item.id, { body: body("a"), quote });
    const r = await replyToThread(deps, agent, item.id, a.thread.id, { body: body("r") });
    await waitForFeedback(deps, w.owner, item.id, { clock, timeoutSeconds: 1 });
    await setThreadResolved(deps, agent, item.id, a.thread.id, true);
    await setThreadResolved(deps, agent, item.id, a.thread.id, false);
    await listThreads(deps, w.viewer, item.id);
    await deleteComment(deps, agent, item.id, a.thread.id, r.comment.id);
    // Denials of each action, with bodies and quotes that carry the marker.
    await outcome(startThread(deps, reader, item.id, { body: body("denied"), quote }));
    await outcome(replyToThread(deps, w.viewer, item.id, a.thread.id, { body: body("denied") }));
    await outcome(setThreadResolved(deps, reader, item.id, a.thread.id, true));
    await outcome(setThreadResolved(deps, w.stranger, item.id, a.thread.id, false));
    await outcome(deleteComment(deps, w.editor, item.id, a.thread.id, a.comment.id));
    await outcome(listThreads(deps, w.stranger, item.id));
    await outcome(waitForFeedback(deps, w.stranger, item.id, { clock, timeoutSeconds: 1 }));
    // A refused write whose body is invalid (not audited at all).
    await outcome(startThread(deps, w.owner, item.id, { body: body("x".repeat(10_001)) }));
    // The owner deletes the first comment, removing the quote that carries the marker.
    // One body with the marker stays, for the sanity check below.
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: body("kept") });
    const quoteGone = await deleteComment(deps, w.owner, item.id, a.thread.id, a.comment.id);
    expect(quoteGone.thread?.quote).toBeNull();

    const rows = await auditRows(item.id);
    const seen = new Set(rows.map((x) => `${x.action}:${x.outcome}`));
    for (const action of ["create", "resolve", "reopen", "delete", "list", "wait"]) {
      expect(seen, `comment.${action} allowed`).toContain(`comment.${action}:allowed`);
      expect(seen, `comment.${action} denied`).toContain(`comment.${action}:denied`);
    }

    // The mechanism: comment.* details are built from ids, numbers, counts, booleans and a few
    // fixed words. No other string can be there, so no text a person wrote can be.
    const ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
    const WORDS = new Set([
      "author",
      "owner",
      "open",
      "resolved",
      "all",
      "viewer",
      "commenter",
      "editor",
      "none",
    ]);
    for (const row of rows.filter((x) => x.action.startsWith("comment."))) {
      for (const [key, value] of Object.entries(row.detail)) {
        const ok =
          value === null ||
          typeof value === "number" ||
          typeof value === "boolean" ||
          (typeof value === "string" && (ID.test(value) || WORDS.has(value)));
        expect(ok, `${row.action} detail.${key} = ${JSON.stringify(value)}`).toBe(true);
      }
    }
    // And the whole audit table (every item, every action) never contains the marker.
    const [hits] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_events
      WHERE detail::text LIKE ${`%${marker}%`} OR coalesce(reason, '') LIKE ${`%${marker}%`}`;
    expect(hits?.n).toBe(0);
    // The bodies are in the comments table, so the marker is not simply absent from the run.
    const [stored] = await t.handle.sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM comments WHERE body LIKE ${`%${marker}%`}`;
    expect(stored?.n).toBeGreaterThan(0);
  });
});

describe("waitForFeedback", () => {
  async function setup() {
    const base = await world();
    const agent = await agentFor(base.w.owner, ["read", "publish"]);
    return { ...base, agent };
  }
  const waitCount = async (itemId: string) => (await auditRows(itemId, "comment.wait")).length;

  it("returns at once when an open thread's latest comment is not the caller's (level-triggered)", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "please fix the title" });
    const { clock, state } = fakeClock();
    const r = await waitForFeedback(deps, agent, item.id, { clock });
    expect(r.timedOut).toBe(false);
    expect(state.sleeps).toBe(0);
    expect(r.feedback.map((x) => x.id)).toEqual([thread.id]);
    expect(r.feedback[0]?.comments.map((c) => c.body)).toEqual(["please fix the title"]);
    expect(decodeCommentCursor(item.id, r.waitCursor)).toBe(1);
    const rows = await auditRows(item.id, "comment.wait");
    expect(rows.map((x) => [x.outcome, x.detail])).toEqual([
      ["allowed", { threads: 1, comments: 1, omittedThreads: 0, omittedComments: 0, cursor: 1, since: null }],
    ]);
  });

  it("blocks, and returns when a comment arrives", async () => {
    const { w, deps, item, agent } = await setup();
    let posted: string | undefined;
    const { clock, state } = fakeClock(async (n) => {
      if (n === 3) posted = (await startThread(deps, w.commenter, item.id, { body: "late" })).thread.id;
    });
    const r = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 50 });
    expect(r.timedOut).toBe(false);
    expect(state.sleeps).toBe(3);
    expect(r.feedback.map((x) => x.id)).toEqual([posted]);
  });

  it("ignores the caller's own comments, and a reply or a resolve by the caller clears pending", async () => {
    const { w, deps, item, agent } = await setup();
    const { clock } = fakeClock();
    // The agent's own thread is not feedback for it.
    await startThread(deps, agent, item.id, { body: "agent's own note" });
    const own = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 5 });
    expect(own).toMatchObject({ timedOut: true, feedback: [] });
    // ...but it is for the owner in person (written through an agent, not by them in person).
    expect(
      (await waitForFeedback(deps, w.owner, item.id, { clock, timeoutSeconds: 1 })).feedback,
    ).toHaveLength(1);

    const replied = await startThread(deps, w.commenter, item.id, { body: "change A" });
    const resolved = await startThread(deps, w.commenter, item.id, { body: "change B" });
    expect((await waitForFeedback(deps, agent, item.id, { clock })).feedback.map((x) => x.id)).toEqual([
      replied.thread.id,
      resolved.thread.id,
    ]);
    await replyToThread(deps, agent, item.id, replied.thread.id, { body: "done in v2" });
    await setThreadResolved(deps, agent, item.id, resolved.thread.id, true);
    const before = await waitCount(item.id);
    const after = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 5 });
    expect(after).toMatchObject({ timedOut: true, feedback: [] });
    // An empty timeout is not audited.
    expect(await waitCount(item.id)).toBe(before);
    // A new comment from the person makes the replied thread pending again.
    await replyToThread(deps, w.commenter, item.id, replied.thread.id, { body: "not quite" });
    expect((await waitForFeedback(deps, agent, item.id, { clock })).feedback.map((x) => x.id)).toEqual([
      replied.thread.id,
    ]);
  });

  it("a thread whose only comment by others was deleted is not pending", async () => {
    const { w, deps, item, agent } = await setup();
    const { clock } = fakeClock();
    const { thread, comment } = await startThread(deps, w.commenter, item.id, { body: "oops" });
    await deleteComment(deps, w.commenter, item.id, thread.id, comment.id);
    expect(await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 })).toMatchObject({
      timedOut: true,
    });
  });

  it("with since: only threads with a comment above the cursor that the caller did not write (resolved threads too)", async () => {
    const { w, deps, item, agent } = await setup();
    const { clock } = fakeClock();
    const a = await startThread(deps, w.commenter, item.id, { body: "1" });
    const b = await startThread(deps, w.commenter, item.id, { body: "2" });
    const first = await waitForFeedback(deps, agent, item.id, { clock });
    expect(first.feedback).toHaveLength(2);
    // Nothing new since the cursor: times out, even though both threads are still pending.
    const quiet = await waitForFeedback(deps, agent, item.id, {
      clock,
      since: first.waitCursor,
      timeoutSeconds: 3,
    });
    expect(quiet).toMatchObject({ timedOut: true, feedback: [] });
    expect(decodeCommentCursor(item.id, quiet.waitCursor)).toBe(2);
    // The agent's own reply is above the cursor but is not feedback.
    await replyToThread(deps, agent, item.id, a.thread.id, { body: "3 from the agent" });
    await setThreadResolved(deps, agent, item.id, b.thread.id, true);
    const own = await waitForFeedback(deps, agent, item.id, {
      clock,
      since: quiet.waitCursor,
      timeoutSeconds: 3,
    });
    expect(own.timedOut).toBe(true);
    expect(decodeCommentCursor(item.id, own.waitCursor)).toBe(3);
    // A reply on the resolved thread is above the cursor: delivered with since (and it reopened the thread).
    await replyToThread(deps, w.commenter, item.id, b.thread.id, { body: "4 on a resolved thread" });
    const next = await waitForFeedback(deps, agent, item.id, { clock, since: own.waitCursor });
    expect(next.feedback.map((x) => x.id)).toEqual([b.thread.id]);
    expect(next.feedback[0]?.resolved).toBeNull();
    expect(decodeCommentCursor(item.id, next.waitCursor)).toBe(4);
    // A thread resolved after a newer comment by someone else is still delivered with since.
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "5" });
    await setThreadResolved(deps, agent, item.id, a.thread.id, true);
    const resolvedToo = await waitForFeedback(deps, agent, item.id, { clock, since: next.waitCursor });
    expect(resolvedToo.feedback.map((x) => x.id)).toEqual([a.thread.id]);
    expect(resolvedToo.feedback[0]?.resolved).not.toBeNull();
  });

  it("a reply to a resolved thread reopens it, in the same audited write: a person's reply is pending for the agent, the agent's own is not", async () => {
    const { w, deps, item, agent } = await setup();
    const { clock } = fakeClock();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the title is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });
    await setThreadResolved(deps, agent, item.id, thread.id, true);
    expect(await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 })).toMatchObject({
      timedOut: true,
    });

    // The person answers "still wrong" on the resolved thread: it reopens and wakes the agent.
    const still = await replyToThread(deps, w.commenter, item.id, thread.id, { body: "still wrong" });
    const woke = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 50 });
    expect(woke.timedOut, "a level-triggered wait returns the reply on the resolved thread").toBe(false);
    expect(woke.feedback.map((x) => x.id)).toEqual([thread.id]);
    expect(still.thread.resolved).toBeNull();
    const [row] = await t.handle.sql`SELECT resolved_at, resolved_by_user_id, resolved_by_agent_id
      FROM comment_threads WHERE id = ${thread.id}`;
    expect(row).toEqual({ resolved_at: null, resolved_by_user_id: null, resolved_by_agent_id: null });

    // The agent resolves, then replies after resolving: the reply reopens the thread, but the
    // agent's own comment is not feedback for the agent.
    await setThreadResolved(deps, agent, item.id, thread.id, true);
    const own = await replyToThread(deps, agent, item.id, thread.id, { body: "fixed for real in v3" });
    expect(own.thread.resolved).toBeNull();
    expect(await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 })).toMatchObject({
      timedOut: true,
      feedback: [],
    });
    // ...while for the person in person it is (written through an agent).
    expect((await waitForFeedback(deps, w.commenter, item.id, { clock })).feedback).toHaveLength(1);

    // One comment.create row per comment, with reopened; no comment.reopen row from replies.
    const created = await auditRows(item.id, "comment.create");
    expect(created.map((r) => [r.detail.newThread, r.detail.reopened])).toEqual([
      [true, false],
      [false, false],
      [false, true],
      [false, true],
    ]);
    expect(await auditRows(item.id, "comment.reopen")).toEqual([]);
  });

  it("times out after timeout_seconds with an empty result and a cursor, polling about once per interval", async () => {
    const { deps, item, agent } = await setup();
    const { clock, state } = fakeClock();
    const r = await waitForFeedback(deps, agent, item.id, {
      clock,
      timeoutSeconds: 10,
      pollIntervalMs: 1000,
    });
    expect(r).toEqual({
      feedback: [],
      omittedThreads: 0,
      timedOut: true,
      waitCursor: encodeCommentCursor(item.id, 0),
    });
    expect(state.sleeps).toBe(10);
    expect(state.now).toBe(10_000);
    for (const bad of [0, 51, 1.5]) {
      await expect(waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: bad })).rejects.toThrow(
        "timeout_seconds must be an integer from 1 to 50",
      );
    }
    await expect(waitForFeedback(deps, agent, item.id, { clock, since: "bogus" })).rejects.toBeInstanceOf(
      InvalidError,
    );
  });

  it("a grant removed mid-wait ends the wait with not found, audited, and delivers nothing later", async () => {
    const { w, deps, item } = await setup();
    const agent = await agentFor(w.commenter, ["comment"]);
    const { clock } = fakeClock(async (n) => {
      if (n === 2) {
        await removeGrant(deps, w.owner, item.id, { principalType: "user", principalId: w.commenter.userId });
        await startThread(deps, w.owner, item.id, { body: "must not reach the commenter's agent" });
      }
    });
    await expect(waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 50 })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const rows = await auditRows(item.id, "comment.wait");
    expect(rows.map((x) => [x.outcome, x.reason])).toEqual([["denied", "no_access"]]);
  });

  it("an abort ends the wait at once as a timeout, and polling stops", async () => {
    const { deps, item, agent } = await setup();
    const controller = new AbortController();
    const { clock, state } = fakeClock((n) => {
      if (n === 2) controller.abort();
    });
    const r = await waitForFeedback(deps, agent, item.id, {
      clock,
      timeoutSeconds: 50,
      signal: controller.signal,
    });
    expect(r).toMatchObject({ timedOut: true, feedback: [] });
    expect(state.sleeps).toBe(2);
    expect(state.now).toBe(1000);
  });

  it("works with the real clock and a short poll interval", async () => {
    const { w, deps, item, agent } = await setup();
    const started = Date.now();
    const pending = waitForFeedback(deps, agent, item.id, { timeoutSeconds: 5, pollIntervalMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "real time" });
    const r = await pending;
    expect(r.feedback.map((x) => x.id)).toEqual([thread.id]);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe("explicit reopens (no reply)", () => {
  async function setup() {
    const base = await world();
    const agent = await agentFor(base.w.owner, ["read", "publish"]);
    return { ...base, agent };
  }
  const reopenedNumber = async (threadId: string) => {
    const [row] = await t.handle.sql<{ n: number | null }[]>`
      SELECT reopened_number AS n FROM comment_threads WHERE id = ${threadId}`;
    return row?.n;
  };
  const PERSON = "commenter@example.test";

  /** P (the commenter) asks, the agent A replies and resolves: A's latest comment is the thread's latest. */
  async function answered(s: Awaited<ReturnType<typeof setup>>, body = "the total is wrong") {
    const { thread } = await startThread(s.deps, s.w.commenter, s.item.id, { body });
    await replyToThread(s.deps, s.agent, s.item.id, thread.id, { body: "fixed in v2" });
    await setThreadResolved(s.deps, s.agent, s.item.id, thread.id, true);
    return thread.id;
  }

  it("P reopens A's resolved thread without a reply: A's wait returns it in both modes with `reopened` set; a wait from the new cursor does not", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    const tid = await answered(s);
    const before = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 });
    expect(before).toMatchObject({ timedOut: true, feedback: [] });
    expect(decodeCommentCursor(item.id, before.waitCursor)).toBe(2);

    const view = await setThreadResolved(deps, w.commenter, item.id, tid, false);
    expect(view.resolved).toBeNull();
    expect(view.reopened).toMatchObject({ by: { email: PERSON }, agent: null });
    expect(view.reopened?.at).toBeInstanceOf(Date);
    expect(view.comments.map((c) => c.number)).toEqual([1, 2]);
    expect(await reopenedNumber(tid)).toBe(3);

    const level = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 });
    expect(
      level.feedback.map((x) => x.id),
      "the level-triggered wait returns the thread P reopened",
    ).toEqual([tid]);
    expect(level.feedback[0]?.reopened).toMatchObject({ by: { email: PERSON }, agent: null });
    expect(
      level.feedback[0]?.comments.map((c) => c.number),
      "no new comment",
    ).toEqual([1, 2]);
    expect(
      decodeCommentCursor(item.id, level.waitCursor),
      "the returned cursor covers the reopen's number",
    ).toBe(3);

    const edge = await waitForFeedback(deps, agent, item.id, {
      clock,
      since: before.waitCursor,
      timeoutSeconds: 2,
    });
    expect(
      edge.feedback.map((x) => x.id),
      "a wait from a cursor taken before the reopen returns the thread",
    ).toEqual([tid]);
    expect(decodeCommentCursor(item.id, edge.waitCursor)).toBeGreaterThanOrEqual(3);
    const again = await waitForFeedback(deps, agent, item.id, {
      clock,
      since: edge.waitCursor,
      timeoutSeconds: 2,
    });
    expect(again, "the reopen is not delivered twice from the new cursor").toMatchObject({
      timedOut: true,
      feedback: [],
    });

    // The audit row carries the reopen's number, and no text.
    expect((await auditRows(item.id, "comment.reopen")).map((r) => r.detail)).toEqual([
      { threadId: tid, changed: true, number: 3 },
    ]);
    // Reopening an open thread changes nothing and takes no number.
    await setThreadResolved(deps, w.commenter, item.id, tid, false);
    expect(await reopenedNumber(tid)).toBe(3);
    expect((await auditRows(item.id, "comment.reopen")).map((r) => r.detail)[1]).toEqual({
      threadId: tid,
      changed: false,
    });
  });

  it("after the reopen, A's reply clears it in both modes and `reopened` goes null; so does A's resolve", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    const replied = await answered(s, "change A");
    const resolved = await answered(s, "change B");
    const cursor = (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).waitCursor;
    await setThreadResolved(deps, w.commenter, item.id, replied, false);
    await setThreadResolved(deps, w.commenter, item.id, resolved, false);
    expect(
      (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).feedback.map((x) => x.id),
    ).toEqual([replied, resolved]);

    const reply = await replyToThread(deps, agent, item.id, replied, { body: "done in v3" });
    expect(reply.thread.reopened, "a reply answers the reopen").toBeNull();
    const closed = await setThreadResolved(deps, agent, item.id, resolved, true);
    expect(closed.reopened, "a resolved thread has no unanswered reopen").toBeNull();

    expect(await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 })).toMatchObject({
      timedOut: true,
      feedback: [],
    });
    expect(
      await waitForFeedback(deps, agent, item.id, { clock, since: cursor, timeoutSeconds: 2 }),
    ).toMatchObject({ timedOut: true, feedback: [] });
    const listed = await listThreads(deps, w.owner, item.id);
    expect(listed.entries.map((x) => x.reopened)).toEqual([null, null]);
  });

  it("a reopen by the caller is not feedback for the caller: an agent's own, a person's own in person; a person's own agent's reopen is feedback for them in person", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    // A reopens the thread it resolved.
    const tid = await answered(s);
    const cursor = (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).waitCursor;
    const own = await setThreadResolved(deps, agent, item.id, tid, false);
    expect(own.reopened?.agent?.id).toBe(agent.agentId);
    expect(
      (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 2 })).feedback.map((x) => x.id),
      "A's own reopen does not wake A (no since)",
    ).toEqual([]);
    expect(
      (await waitForFeedback(deps, agent, item.id, { clock, since: cursor, timeoutSeconds: 2 })).feedback.map(
        (x) => x.id,
      ),
      "A's own reopen does not wake A (since)",
    ).toEqual([]);

    // A person reopens their own thread in person: not feedback for them.
    const mine = await startThread(deps, w.editor, item.id, { body: "my own note" });
    await setThreadResolved(deps, w.editor, item.id, mine.thread.id, true);
    const mark = (await waitForFeedback(deps, w.editor, item.id, { clock, timeoutSeconds: 1 })).waitCursor;
    await setThreadResolved(deps, w.editor, item.id, mine.thread.id, false);
    const editorWait = async (since?: string) =>
      (
        await waitForFeedback(deps, w.editor, item.id, {
          clock,
          timeoutSeconds: 1,
          ...(since ? { since } : {}),
        })
      ).feedback
        .map((x) => x.id)
        .filter((id) => id === mine.thread.id);
    expect(await editorWait(), "a person's own reopen does not wake them (no since)").toEqual([]);
    expect(await editorWait(mark), "a person's own reopen does not wake them (since)").toEqual([]);

    // The same person's delegated agent reopens: for the person in person it is someone else's.
    const editorAgent = await agentFor(w.editor, ["comment"]);
    await setThreadResolved(deps, w.editor, item.id, mine.thread.id, true);
    const viaAgent = await setThreadResolved(deps, editorAgent, item.id, mine.thread.id, false);
    expect(viaAgent.reopened).toMatchObject({
      by: { email: "editor@example.test" },
      agent: { id: editorAgent.agentId },
    });
    expect(await editorWait()).toEqual([mine.thread.id]);
  });

  it("P reopens, then P replies: delivered because of the comment, with `reopened` null", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    const tid = await answered(s);
    const cursor = (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).waitCursor;
    await setThreadResolved(deps, w.commenter, item.id, tid, false);
    const r = await replyToThread(deps, w.commenter, item.id, tid, { body: "still wrong" });
    expect(r.comment.number).toBe(4);
    for (const since of [undefined, cursor]) {
      const got = await waitForFeedback(deps, agent, item.id, {
        clock,
        timeoutSeconds: 1,
        ...(since ? { since } : {}),
      });
      expect(got.feedback.map((x) => x.id)).toEqual([tid]);
      expect(got.feedback[0]?.reopened).toBeNull();
      expect(got.feedback[0]?.comments.map((c) => c.number)).toEqual([1, 2, 4]);
    }
  });

  it("P reopens, replies, then deletes that reply: the reopen stands again (a deleted comment is not an answer)", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    const tid = await answered(s);
    await setThreadResolved(deps, w.commenter, item.id, tid, false);
    const r = await replyToThread(deps, w.commenter, item.id, tid, { body: "pasted the wrong thing" });
    expect(r.thread.reopened, "a reply answers the reopen").toBeNull();
    const afterDelete = await deleteComment(deps, w.commenter, item.id, tid, r.comment.id);
    expect(
      afterDelete.thread?.reopened,
      "the view shows the reopen again once its only answer is deleted",
    ).toMatchObject({
      by: { email: PERSON },
    });
    const got = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 });
    expect(
      got.feedback.map((x) => x.id),
      "the thread is open with nothing said since the reopen: still pending for A",
    ).toEqual([tid]);
    expect(got.feedback[0]?.reopened).toMatchObject({ by: { email: PERSON } });
    // A's own reply answers it for good.
    await replyToThread(deps, agent, item.id, tid, { body: "looked again" });
    expect((await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).feedback).toEqual([]);
  });

  it("a comment that shares the reopen's number (written by release v6 code) answers the reopen", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    const tid = await answered(s);
    await setThreadResolved(deps, w.commenter, item.id, tid, false);
    const n = await reopenedNumber(tid);
    expect(n).toBe(3);
    // v6 numbers a comment max(comment number) + 1 and ignores reopened_number: here that is 3 too.
    await t.handle
      .sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, actor_agent_id, author_user_id, body)
      SELECT ${`cmt_${randomUUID()}`}, c.org_id, c.thread_id, c.item_id, ${n as number}, c.actor_agent_id, c.author_user_id, 'looked again (v6)'
      FROM comments c WHERE c.thread_id = ${tid} AND c.number = 2`;
    const listed = await listThreads(deps, w.owner, item.id);
    expect(listed.entries[0]?.reopened, "A's v6 reply answers the reopen").toBeNull();
    expect(
      (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).feedback,
      "and the thread does not come back to A on every wait",
    ).toEqual([]);
  });

  it("P reopens, then someone resolves again: not pending by the reopen in either mode; the reopen's number stays", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const { clock } = fakeClock();
    const tid = await answered(s);
    const cursor = (await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 1 })).waitCursor;
    await setThreadResolved(deps, w.commenter, item.id, tid, false);
    await setThreadResolved(deps, w.editor, item.id, tid, true);
    expect(await reopenedNumber(tid), "resolving never clears or lowers reopened_number").toBe(3);
    for (const since of [undefined, cursor]) {
      expect(
        await waitForFeedback(deps, agent, item.id, {
          clock,
          timeoutSeconds: 1,
          ...(since ? { since } : {}),
        }),
      ).toMatchObject({ timedOut: true, feedback: [] });
    }
    expect((await listThreads(deps, w.owner, item.id)).entries[0]?.reopened).toBeNull();
  });

  it("a reopen takes the item's next number: a later comment is numbered above it, a second reopen higher still, and the list cursor is the highest of either kind", async () => {
    const { w, deps, item } = await world();
    const a = await startThread(deps, w.commenter, item.id, { body: "one" }); // 1
    await setThreadResolved(deps, w.owner, item.id, a.thread.id, true);
    await setThreadResolved(deps, w.commenter, item.id, a.thread.id, false); // 2
    expect(await reopenedNumber(a.thread.id)).toBe(2);
    expect(decodeCommentCursor(item.id, (await listThreads(deps, w.owner, item.id)).waitCursor)).toBe(2);

    const b = await startThread(deps, w.owner, item.id, { body: "after the reopen" });
    expect(b.comment.number, "a comment written after a reopen is numbered above it").toBe(3);

    await setThreadResolved(deps, w.owner, item.id, a.thread.id, true);
    await setThreadResolved(deps, w.commenter, item.id, a.thread.id, false); // 4
    expect(
      await reopenedNumber(a.thread.id),
      "a second reopen of the same thread takes a higher number",
    ).toBe(4);
    expect(decodeCommentCursor(item.id, (await listThreads(deps, w.owner, item.id)).waitCursor)).toBe(4);
    expect((await auditRows(item.id, "comment.reopen")).map((r) => r.detail.number)).toEqual([2, 4]);

    const r = await replyToThread(deps, w.owner, item.id, a.thread.id, { body: "answer" });
    expect(r.comment.number).toBe(5);
    expect(
      r.thread.comments.map((c) => c.number),
      "comment numbers have gaps where reopens took one",
    ).toEqual([1, 5]);
    expect(decodeCommentCursor(item.id, (await listThreads(deps, w.owner, item.id)).waitCursor)).toBe(5);
  });

  it("a wait in flight is woken by a reopen made after it started", async () => {
    const s = await setup();
    const { deps, w, item, agent } = s;
    const tid = await answered(s);
    const { clock, state } = fakeClock(async (n) => {
      if (n === 2) await setThreadResolved(deps, w.commenter, item.id, tid, false);
    });
    const r = await waitForFeedback(deps, agent, item.id, { clock, timeoutSeconds: 50 });
    expect(r.timedOut).toBe(false);
    expect(state.sleeps).toBe(2);
    expect(r.feedback.map((x) => x.id)).toEqual([tid]);
    expect(r.feedback[0]?.reopened).toMatchObject({ by: { email: PERSON } });
    expect(decodeCommentCursor(item.id, r.waitCursor)).toBe(3);
  });

  it("a thread row written the way v6 code writes it (no reopen columns) works with every operation", async () => {
    const s = await setup();
    const { deps, w, item, version, agent } = s;
    const { clock } = fakeClock();
    // v6 inserts exactly these columns (0007's), and its comments numbered max(comment) + 1.
    const tid = newId("commentThread");
    await t.handle.sql`INSERT INTO comment_threads (id, org_id, item_id, version_id, quote)
      VALUES (${tid}, ${w.orgId}, ${item.id}, ${version.id}, 'v6 quote')`;
    await t.handle.sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body)
      VALUES (${`cmt_${randomUUID()}`}, ${w.orgId}, ${tid}, ${item.id}, 1, ${w.commenter.userId}, 'v6 body')`;

    const listed = await listThreads(deps, w.owner, item.id);
    expect(listed.entries.map((x) => [x.id, x.reopened, x.resolved])).toEqual([[tid, null, null]]);
    expect(decodeCommentCursor(item.id, listed.waitCursor)).toBe(1);
    expect((await waitForFeedback(deps, agent, item.id, { clock })).feedback.map((x) => x.id)).toEqual([tid]);
    const reply = await replyToThread(deps, agent, item.id, tid, { body: "on it" });
    expect(reply.comment.number).toBe(2);
    expect((await setThreadResolved(deps, agent, item.id, tid, true)).resolved).not.toBeNull();
    const reopened = await setThreadResolved(deps, w.commenter, item.id, tid, false);
    expect(reopened.reopened).toMatchObject({ by: { email: PERSON } });
    expect(await reopenedNumber(tid)).toBe(3);
    expect((await waitForFeedback(deps, agent, item.id, { clock })).feedback.map((x) => x.id)).toEqual([tid]);
    const deleted = await deleteComment(deps, w.owner, item.id, tid, reply.comment.id);
    expect(deleted.thread?.comments.map((c) => c.deleted)).toEqual([false]);
    expect((await getItem(deps, w.owner, item.id, { commentCounts: true })).commentCounts).toEqual({
      threads: 1,
      openThreads: 1,
    });
    await deleteItem(deps, w.owner, item.id);
  });
});

describe("resolve with last_seen_comment", () => {
  async function setup() {
    const base = await world();
    // A: the owner's delegated agent. P: the commenter, in person.
    const agent = await agentFor(base.w.owner, ["read", "publish"]);
    return { ...base, agent };
  }
  /** What a resolve does: "resolved", "no-op", or the error, as a value an assertion can name. */
  async function resolveOutcome(p: Promise<unknown>) {
    try {
      const view = (await p) as { resolved: unknown };
      return view.resolved ? "resolved" : "open";
    } catch (err) {
      if (err instanceof ThreadChangedError) {
        return { code: err.code, newestUnseen: err.newestUnseen, unseen: err.unseen, message: err.message };
      }
      return `other: ${(err as Error)?.name}: ${(err as Error)?.message}`;
    }
  }
  const stateOf = async (deps: CoreDeps, p: Principal, itemId: string, threadId: string) => {
    const page = await listThreads(deps, p, itemId);
    const thread = page.entries.find((x) => x.id === threadId);
    return { resolved: thread?.resolved ?? null, numbers: thread?.comments.map((c) => c.number) };
  };
  const refusedFor = (newestUnseen: number, unseen = 1) => ({
    code: "thread_changed",
    newestUnseen,
    unseen,
    message:
      unseen === 1
        ? `comment #${newestUnseen} was added after the one you saw; read the thread, then resolve again`
        : `${unseen} comments, the newest #${newestUnseen}, were added after the one you saw; read the thread, then resolve again`,
  });

  it("P saw up to n, A adds n+1: P's resolve with n is refused (still open, no resolver, no audit row); with n+1 it resolves", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "which total?" });
    // P has the thread on screen with #1 and #2. A adds #3 meanwhile.
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });

    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.commenter, item.id, thread.id, true, { lastSeenComment: 2 }),
      ),
      "P resolves with n: refused",
    ).toEqual(refusedFor(3));
    expect(await stateOf(deps, w.owner, item.id, thread.id)).toEqual({ resolved: null, numbers: [1, 2, 3] });
    expect(await auditRows(item.id, "comment.resolve"), "a refused precondition writes no audit row").toEqual(
      [],
    );

    const done = await setThreadResolved(deps, w.commenter, item.id, thread.id, true, { lastSeenComment: 3 });
    expect(done.resolved).toMatchObject({ by: { email: "commenter@example.test" }, agent: null });
    expect((await auditRows(item.id, "comment.resolve")).map((r) => r.detail)).toEqual([
      { threadId: thread.id, changed: true },
    ]);
  });

  it("the mirror: A saw up to n, P adds n+1, A replies n+2: A's resolve with n is refused for n+1 (its own n+2 does not count); with n+2 it resolves", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    // A received the thread from wait (#1). While A works, P adds "also fix X" (#2).
    await replyToThread(deps, w.commenter, item.id, thread.id, { body: "also fix the date" });
    const reply = await replyToThread(deps, agent, item.id, thread.id, { body: "done" });
    expect(reply.comment.number).toBe(3);

    expect(
      await resolveOutcome(setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: 1 })),
    ).toEqual(refusedFor(2));
    expect((await stateOf(deps, w.owner, item.id, thread.id)).resolved).toBeNull();
    // Two unseen comments: the message counts them and names the newest.
    await replyToThread(deps, w.commenter, item.id, thread.id, { body: "and the title" });
    expect(
      await resolveOutcome(setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: 1 })),
    ).toEqual(refusedFor(4, 2));
    expect(
      await resolveOutcome(setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: 4 })),
      "A states it has read through #4",
    ).toBe("resolved");
  });

  it("an unseen reopen: P reopens without a word after A's page; A's resolve with the newest comment is refused, with the reopen's number it resolves; a reopen that is the caller's own or that it answered does not refuse", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });
    await setThreadResolved(deps, agent, item.id, thread.id, true);
    // A's page shows #1, #2 and the thread resolved. P reopens it without replying (#3).
    const reopened = await setThreadResolved(deps, w.commenter, item.id, thread.id, false);
    expect(reopened.reopened, "the view carries the reopen's number").toMatchObject({ number: 3 });

    expect(
      await resolveOutcome(setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: 2 })),
      "A resolves with the newest comment it saw: refused",
    ).toEqual({
      code: "thread_changed",
      newestUnseen: 3,
      unseen: 0,
      message: "the thread was reopened (#3) after the one you saw; read the thread, then resolve again",
    });
    expect((await stateOf(deps, w.owner, item.id, thread.id)).resolved, "still open").toBeNull();
    expect(
      (await auditRows(item.id, "comment.resolve")).map((r) => r.detail),
      "only A's first resolve; the refused one writes no row",
    ).toEqual([{ threadId: thread.id, changed: true }]);
    expect(
      await resolveOutcome(setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: 3 })),
      "with the reopen's number",
    ).toBe("resolved");

    // P's own reopen does not refuse P's resolve.
    await setThreadResolved(deps, w.commenter, item.id, thread.id, false);
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.commenter, item.id, thread.id, true, { lastSeenComment: 2 }),
      ),
      "P's own reopen",
    ).toBe("resolved");

    // A reopen A has answered (its reply #6 after P's reopen #5) does not refuse A's resolve.
    await setThreadResolved(deps, w.commenter, item.id, thread.id, false);
    await replyToThread(deps, agent, item.id, thread.id, { body: "looked again, still right" });
    expect(
      await resolveOutcome(setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: 2 })),
      "an answered reopen",
    ).toBe("resolved");
  });

  it("an unseen comment that was deleted before the resolve does not refuse it", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    const late = await replyToThread(deps, agent, item.id, thread.id, { body: "wrong paste" });
    await deleteComment(deps, agent, item.id, thread.id, late.comment.id);
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.commenter, item.id, thread.id, true, { lastSeenComment: 1 }),
      ),
    ).toBe("resolved");
  });

  it("when the only newer comment is the caller's own, the resolve goes through (a person in person, an agent)", async () => {
    const { w, deps, item, agent } = await setup();
    const a = await startThread(deps, w.owner, item.id, { body: "please check" });
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "checked, all good" });
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.commenter, item.id, a.thread.id, true, { lastSeenComment: 1 }),
      ),
      "P's own #2",
    ).toBe("resolved");

    const b = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, b.thread.id, { body: "fixed in v2" });
    expect(
      await resolveOutcome(
        setThreadResolved(deps, agent, item.id, b.thread.id, true, { lastSeenComment: b.comment.number }),
      ),
      "A's own reply",
    ).toBe("resolved");
  });

  it("a person has not seen what their own delegated agent wrote: refused in person; the agent itself is not refused by its own comment", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread, comment } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.owner, item.id, thread.id, true, { lastSeenComment: comment.number }),
      ),
      "the owner in person",
    ).toEqual(refusedFor(2));
    expect(
      await resolveOutcome(
        setThreadResolved(deps, agent, item.id, thread.id, true, { lastSeenComment: comment.number }),
      ),
      "the owner's agent",
    ).toBe("resolved");
  });

  it("a thread that is already resolved stays a no-op (changed: false) whatever last_seen_comment says", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });
    await setThreadResolved(deps, agent, item.id, thread.id, true);
    const again = await setThreadResolved(deps, w.commenter, item.id, thread.id, true, {
      lastSeenComment: 1,
    });
    expect(again.resolved, "still resolved by A").toMatchObject({ agent: { id: agent.agentId } });
    expect((await auditRows(item.id, "comment.resolve")).map((r) => r.detail)).toEqual([
      { threadId: thread.id, changed: true },
      { threadId: thread.id, changed: false },
    ]);
  });

  it("without the argument it resolves as before, unseen comments or not", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });
    expect(await resolveOutcome(setThreadResolved(deps, w.commenter, item.id, thread.id, true))).toBe(
      "resolved",
    );
    await setThreadResolved(deps, w.commenter, item.id, thread.id, false);
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.commenter, item.id, thread.id, true, { lastSeenComment: null }),
      ),
      "null is the same as leaving it out",
    ).toBe("resolved");
  });

  it("invalid values are refused before anything is read: 0, negative, non-integer, a string, not finite", async () => {
    const { w, deps, item } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    for (const value of [0, -1, 1.5, "3", Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(
        await outcome(
          setThreadResolved(deps, w.commenter, item.id, thread.id, true, {
            lastSeenComment: value as unknown as number,
          }),
        ),
        String(value),
      ).toBe("invalid: last_seen_comment must be a comment number (an integer from 1)");
    }
    // A number above anything in the item is valid (nothing is unseen) and resolves.
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.commenter, item.id, thread.id, true, { lastSeenComment: 2 ** 40 }),
      ),
    ).toBe("resolved");
  });

  it("an unanswered reopen by someone else refuses a third person's resolve from a stale page, though it is not a comment (finding 1 interplay)", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "the total is wrong" });
    await replyToThread(deps, agent, item.id, thread.id, { body: "fixed in v2" });
    await setThreadResolved(deps, agent, item.id, thread.id, true);
    const reopened = await setThreadResolved(deps, w.commenter, item.id, thread.id, false);
    expect(reopened.reopened).not.toBeNull();
    // The owner in person saw #1 and #2; the reopen took #3. It is not a comment (no unseen
    // comments), but resolving over it would close the thread P just reopened without a word.
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.owner, item.id, thread.id, true, { lastSeenComment: 2 }),
      ),
    ).toMatchObject({ code: "thread_changed", newestUnseen: 3, unseen: 0 });
    expect(
      await resolveOutcome(
        setThreadResolved(deps, w.owner, item.id, thread.id, true, { lastSeenComment: 3 }),
      ),
    ).toBe("resolved");
  });
});
