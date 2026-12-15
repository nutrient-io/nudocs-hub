// purgeDeletedItemComments: the sweep for comments and threads left behind by an item deleted
// on code from before Milestone 2 (release v5 and earlier), which tombstoned the item without
// knowing the comment tables. Every case runs on Postgres directly and through PgBouncer.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deleteComment,
  deleteItem,
  publishItem,
  purgeDeletedItemComments,
  replyToThread,
  startThread,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase, VIAS } from "./helpers.js";

const dbs = { direct: useTestDatabase(), pgbouncer: useTestDatabase({ via: "pgbouncer" }) } as const;

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

describe.each(VIAS)("comments of deleted items (%s)", (via) => {
  const t = dbs[via];

  /** An item with two threads and four comments: one deleted, one thread with a quote. */
  async function commentedItem(label: string) {
    const w = await makeOrg(t.db, ["owner"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html(`${label} ${randomBytes(3).toString("hex")}`));
    await startThread(deps, w.owner, item.id, { body: `${label}: first point`, quote: label });
    const b = await startThread(deps, w.owner, item.id, { body: `${label}: second point` });
    const wrong = await replyToThread(deps, w.owner, item.id, b.thread.id, {
      body: `${label}: pasted wrong`,
    });
    await replyToThread(deps, w.owner, item.id, b.thread.id, { body: `${label}: a reply` });
    await deleteComment(deps, w.owner, item.id, b.thread.id, wrong.comment.id);
    return { w, deps, itemId: item.id };
  }

  /** What pre-Milestone-2 deleteItem left: the tombstone, and every comment row. */
  async function tombstoneLikeOldCode(itemId: string) {
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${itemId}`;
  }

  async function rowsOf(itemId: string) {
    const [row] = await t.handle.sql<{ threads: number; comments: number }[]>`
      SELECT (SELECT count(*)::int FROM comment_threads WHERE item_id = ${itemId}) AS threads,
             (SELECT count(*)::int FROM comments WHERE item_id = ${itemId}) AS comments`;
    return row;
  }

  async function snapshot(itemId: string) {
    return {
      threads: await t.handle.sql`SELECT * FROM comment_threads WHERE item_id = ${itemId} ORDER BY id`,
      comments: await t.handle.sql`SELECT * FROM comments WHERE item_id = ${itemId} ORDER BY number`,
    };
  }

  /** Removes leftovers other cases planted, so each case's counts are its own. */
  async function sweepAll() {
    await purgeDeletedItemComments(memoryDeps(t.db), { limit: 10_000 });
  }

  it("removes every comment and thread of an item deleted by old code, audits the counts, leaves a live item alone; a second run finds nothing", async () => {
    await sweepAll();
    const gone = await commentedItem("gone");
    const live = await commentedItem("live");
    await tombstoneLikeOldCode(gone.itemId);
    expect(await rowsOf(gone.itemId), "old code left the rows").toEqual({ threads: 2, comments: 4 });
    const liveBefore = await snapshot(live.itemId);
    expect(liveBefore.comments).toHaveLength(4);

    const run = await purgeDeletedItemComments(gone.deps);
    expect(await rowsOf(gone.itemId), "no row left for the deleted item").toEqual({
      threads: 0,
      comments: 0,
    });
    expect(await snapshot(live.itemId), "the live item's threads and comments are untouched").toEqual(
      liveBefore,
    );
    expect(run).toEqual({ items: 1, threadsDeleted: 2, commentsDeleted: 4 });

    const audits = await t.handle.sql<
      { action: string; outcome: string; actor_user_id: string | null; detail: Record<string, unknown> }[]
    >`SELECT action, outcome, actor_user_id, detail FROM audit_events
      WHERE item_id = ${gone.itemId} AND action = 'comment.purge'`;
    expect(audits).toEqual([
      {
        action: "comment.purge",
        outcome: "allowed",
        actor_user_id: null,
        detail: { threadsDeleted: 2, commentsDeleted: 4 },
      },
    ]);
    expect(JSON.stringify(audits), "no comment text or quote in the audit row").not.toMatch(/gone/);

    expect(await purgeDeletedItemComments(gone.deps), "a second run finds nothing").toEqual({
      items: 0,
      threadsDeleted: 0,
      commentsDeleted: 0,
    });
    expect(await snapshot(live.itemId)).toEqual(liveBefore);
  });

  it("deleteItem on current code still deletes and reports its own comments; the sweep then finds nothing", async () => {
    await sweepAll();
    const { w, deps, itemId } = await commentedItem("current");
    const deleted = await deleteItem(deps, w.owner, itemId);
    expect(deleted).toMatchObject({ threadsDeleted: 2, commentsDeleted: 4 });
    expect(await rowsOf(itemId)).toEqual({ threads: 0, comments: 0 });
    expect(await purgeDeletedItemComments(deps)).toEqual({ items: 0, threadsDeleted: 0, commentsDeleted: 0 });
  });

  it("two sweeps at once remove each item's rows once; an aborted signal sweeps nothing; limit caps the items", async () => {
    await sweepAll();
    const first = await commentedItem("one");
    const second = await commentedItem("two");
    await tombstoneLikeOldCode(first.itemId);
    await tombstoneLikeOldCode(second.itemId);

    const aborted = new AbortController();
    aborted.abort();
    expect(await purgeDeletedItemComments(first.deps, { signal: aborted.signal })).toEqual({
      items: 0,
      threadsDeleted: 0,
      commentsDeleted: 0,
    });
    expect(await rowsOf(first.itemId)).toEqual({ threads: 2, comments: 4 });

    const capped = await purgeDeletedItemComments(first.deps, { limit: 1 });
    expect(capped).toEqual({ items: 1, threadsDeleted: 2, commentsDeleted: 4 });

    // A third deleted item, so the two concurrent sweeps share two candidates (second, third).
    const third = await commentedItem("three");
    await tombstoneLikeOldCode(third.itemId);
    const [a, b] = await Promise.all([
      purgeDeletedItemComments(first.deps),
      purgeDeletedItemComments(second.deps),
    ]);
    expect(a.items + b.items, "each item swept by exactly one of the two").toBe(2);
    expect(a.commentsDeleted + b.commentsDeleted).toBe(8);
    expect(a.threadsDeleted + b.threadsDeleted).toBe(4);
    for (const id of [first.itemId, second.itemId, third.itemId]) {
      expect(await rowsOf(id)).toEqual({ threads: 0, comments: 0 });
    }
    const [audits] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_events
      WHERE action = 'comment.purge' AND item_id IN (${first.itemId}, ${second.itemId}, ${third.itemId})`;
    expect(audits?.n, "one audit row per swept item").toBe(3);
  });
});
