// The size budget of a `waitForFeedback` answer (M2 review finding 5): at most WAIT_MAX_COMMENTS
// comments and WAIT_MAX_TEXT_CHARS characters of bodies and quotes; selection by feedback
// number (latest without `since`, lowest above it with `since`); only the first selected thread
// is cut; left-out threads hold the cursor back so the next wait delivers them.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type AgentPrincipal,
  createAgentToken,
  decodeCommentCursor,
  deleteComment,
  encodeCommentCursor,
  InvalidError,
  listThreads,
  publishItem,
  replyToThread,
  resolveAgentToken,
  setGrant,
  setThreadResolved,
  startThread,
  type ThreadView,
  type UserPrincipal,
  WAIT_MAX_COMMENTS,
  WAIT_MAX_TEXT_CHARS,
  type WaitClock,
  type WaitOptions,
  waitForFeedback,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

async function setup() {
  const w = await makeOrg(t.db, ["owner", "commenter"]);
  const deps = memoryDeps(t.db);
  const { item } = await publishItem(deps, w.owner, {
    kind: "html",
    title: `budget ${randomBytes(3).toString("hex")}`,
    bytes: bytes("<p>budget</p>"),
    mediaType: "text/html",
  });
  await setGrant(deps, w.owner, item.id, {
    principalType: "user",
    principalId: w.commenter.userId,
    role: "commenter",
  });
  const created = await createAgentToken(t.db, w.owner as UserPrincipal, {
    name: "agent",
    scopes: ["read", "publish"],
    kind: "delegated",
  });
  const agent = (await resolveAgentToken(t.db, created.rawToken)) as AgentPrincipal;
  return { w, deps, item, agent };
}

/** A clock whose sleeps advance virtual time at once, so a timeout costs no real seconds. */
function fakeClock(): WaitClock {
  let now = 0;
  return {
    now: () => now,
    async sleep(ms) {
      now += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const ids = (feedback: ThreadView[]) => feedback.map((x) => x.id);
const numbers = (thread: ThreadView | undefined) => thread?.comments.map((c) => c.number);

/** Inserts `count` comments numbered from `from` in one statement (bodies of `chars` x's). */
async function bulkComments(o: {
  orgId: string;
  itemId: string;
  threadId: string;
  userId: string;
  from: number;
  count: number;
  chars: number;
}) {
  await t.handle.sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body)
    SELECT gen_random_uuid(), ${o.orgId}::uuid, ${o.threadId}::uuid, ${o.itemId}::uuid, n, ${o.userId}::uuid,
      repeat('x', ${o.chars}::int)
    FROM generate_series(${o.from}::int, ${o.from + o.count - 1}::int) AS n`;
}

async function waitAudit(itemId: string) {
  return t.handle.sql<{ detail: Record<string, unknown> }[]>`
    SELECT detail FROM audit_events WHERE item_id = ${itemId} AND action = 'comment.wait' AND outcome = 'allowed'
    ORDER BY at, id`;
}

describe("wait budget", () => {
  it("under budget the answer is the whole answer, as the list shows it, with both counts 0", async () => {
    const { w, deps, item, agent } = await setup();
    const a = await startThread(deps, w.commenter, item.id, { body: "first", quote: "budget" });
    await replyToThread(deps, agent, item.id, a.thread.id, { body: "agent's answer" });
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "not quite" });
    await startThread(deps, w.commenter, item.id, { body: "second" });
    const r = await waitForFeedback(deps, agent, item.id, { clock: fakeClock() });
    expect(r.omittedThreads).toBe(0);
    expect(r.feedback.map((x) => x.omittedComments)).toEqual([0, 0]);
    const listed = await listThreads(deps, agent, item.id);
    expect(r.feedback).toEqual(listed.entries);
    expect(r.waitCursor).toBe(listed.waitCursor);
    expect(numbers(r.feedback[0])).toEqual([1, 2, 3]);
    expect(r.feedback[0]?.comments.map((c) => c.startsThread)).toEqual([true, false, false]);
  });

  it("a thread over the comment budget keeps its newest comments, in number order; deleted ones count", async () => {
    const { w, deps, item, agent } = await setup();
    const { thread } = await startThread(deps, w.commenter, item.id, { body: "c1" });
    const replies = [];
    for (let n = 2; n <= 8; n++) {
      replies.push((await replyToThread(deps, w.commenter, item.id, thread.id, { body: `c${n}` })).comment);
    }
    await deleteComment(deps, w.commenter, item.id, thread.id, (replies[5] as { id: string }).id); // #7
    const clock = fakeClock();
    const cut = await waitForFeedback(deps, agent, item.id, { clock, maxComments: 3 });
    expect(cut.omittedThreads).toBe(0);
    const [view] = cut.feedback;
    expect(view?.omittedComments, "omitted_comments").toBe(5);
    expect(numbers(view)).toEqual([6, 7, 8]);
    expect(view?.comments.map((c) => c.body)).toEqual(["c6", null, "c8"]);
    expect(view?.comments.map((c) => c.startsThread)).toEqual([false, false, false]);
    expect(decodeCommentCursor(item.id, cut.waitCursor)).toBe(8);
    const whole = await waitForFeedback(deps, agent, item.id, { clock, maxComments: 8 });
    expect(numbers(whole.feedback[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(whole.feedback[0]?.omittedComments).toBe(0);
    expect(whole.feedback[0]?.comments.map((c) => c.startsThread)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    // The audit row keeps counts only.
    const [first] = await waitAudit(item.id);
    expect(first?.detail).toEqual({
      threads: 1,
      comments: 3,
      omittedThreads: 0,
      omittedComments: 5,
      cursor: 8,
      since: null,
    });
  });

  it("the text budget counts UTF-8 bytes (octet_length) of bodies and the quote (finding C5)", async () => {
    const { w, deps, item, agent } = await setup();
    // A: quote "€€" (6 bytes), bodies "😀😀😀" (12 bytes) + "ééé" (6 bytes) + "xyz" (3 bytes) = 27 UTF-8 bytes.
    const a = await startThread(deps, w.commenter, item.id, { body: "😀😀😀", quote: "€€" });
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "ééé" });
    await replyToThread(deps, w.commenter, item.id, a.thread.id, { body: "xyz" });
    const b = await startThread(deps, w.commenter, item.id, { body: "b" }); // 1 UTF-8 byte
    const clock = fakeClock();
    const at = async (maxTextChars: number) => {
      const r = await waitForFeedback(deps, agent, item.id, { clock, maxTextChars });
      return {
        ids: ids(r.feedback),
        numbers: r.feedback.map(numbers),
        omittedComments: r.feedback.map((x) => x.omittedComments),
        omittedThreads: r.omittedThreads,
      };
    };
    // 27 fits A whole, and B (1 byte) does not fit after it.
    expect(await at(27)).toEqual({
      ids: [a.thread.id],
      numbers: [[1, 2, 3]],
      omittedComments: [0],
      omittedThreads: 1,
    });
    expect(await at(28)).toEqual({
      ids: [a.thread.id, b.thread.id],
      numbers: [[1, 2, 3], [4]],
      omittedComments: [0, 0],
      omittedThreads: 0,
    });
    // 15: A is cut to its quote (6) and two newest comments (6 + 3 = 15), leaving 0 bytes for B.
    expect(await at(15)).toEqual({
      ids: [a.thread.id],
      numbers: [[2, 3]],
      omittedComments: [1],
      omittedThreads: 1,
    });
    // 1: the first thread is still delivered, with its quote and its newest comment.
    const tiny = await waitForFeedback(deps, agent, item.id, { clock, maxTextChars: 1 });
    expect(numbers(tiny.feedback[0])).toEqual([3]);
    expect(tiny.feedback[0]?.quote).toBe("€€");
    expect(tiny.feedback[0]?.omittedComments).toBe(2);
    expect(tiny.omittedThreads).toBe(1);
  });

  it("without since: selected by latest feedback number, listed oldest first; the cursor stops below the left-out thread", async () => {
    const { w, deps, item, agent } = await setup();
    const clock = fakeClock();
    const t1 = (await startThread(deps, w.commenter, item.id, { body: "#1" })).thread.id;
    const t2 = (await startThread(deps, w.commenter, item.id, { body: "#2" })).thread.id;
    const t3 = (await startThread(deps, w.commenter, item.id, { body: "#3" })).thread.id;
    await replyToThread(deps, w.commenter, item.id, t1, { body: "#4" });
    await replyToThread(deps, w.commenter, item.id, t2, { body: "#5" });
    // Latest feedback: t3 = 3, t1 = 4, t2 = 5. Three comments fit t3 (1) and t1 (2), not t2.
    const level = await waitForFeedback(deps, agent, item.id, { clock, maxComments: 3 });
    expect(ids(level.feedback), "delivered, oldest thread first").toEqual([t1, t3]);
    expect(level.omittedThreads).toBe(1);
    expect(decodeCommentCursor(item.id, level.waitCursor)).toBe(4);
    // With that cursor the left-out thread comes, and the delivered ones do not come back.
    const next = await waitForFeedback(deps, agent, item.id, {
      clock,
      maxComments: 3,
      since: level.waitCursor,
    });
    expect(ids(next.feedback)).toEqual([t2]);
    expect(next.omittedThreads).toBe(0);
    expect(decodeCommentCursor(item.id, next.waitCursor)).toBe(5);
    // Without a cursor, the same answer until the delivered threads are answered; then the rest.
    expect(ids((await waitForFeedback(deps, agent, item.id, { clock, maxComments: 3 })).feedback)).toEqual([
      t1,
      t3,
    ]);
    await setThreadResolved(deps, agent, item.id, t1, true);
    await replyToThread(deps, agent, item.id, t3, { body: "done" });
    const rest = await waitForFeedback(deps, agent, item.id, { clock, maxComments: 3 });
    expect(ids(rest.feedback)).toEqual([t2]);
    expect(rest.omittedThreads).toBe(0);
  });

  it("with since: selected by lowest feedback number above it (thread A old with #5-#20, B newer with #4)", async () => {
    const { w, deps, item, agent } = await setup();
    const clock = fakeClock();
    const a = (await startThread(deps, w.commenter, item.id, { body: "#1" })).thread.id;
    await replyToThread(deps, agent, item.id, a, { body: "#2" });
    await replyToThread(deps, agent, item.id, a, { body: "#3" });
    const b = (await startThread(deps, w.commenter, item.id, { body: "#4" })).thread.id;
    for (let n = 5; n <= 20; n++) await replyToThread(deps, w.commenter, item.id, a, { body: `#${n}` });
    // The budget fits B, or a cut A, never both.
    let since = encodeCommentCursor(item.id, 3);
    const answers: string[][] = [];
    const cursors: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await waitForFeedback(deps, agent, item.id, {
        clock,
        since,
        maxComments: 5,
        timeoutSeconds: 1,
      });
      if (r.timedOut) break;
      answers.push(ids(r.feedback));
      cursors.push(decodeCommentCursor(item.id, r.waitCursor));
      since = r.waitCursor;
    }
    expect(answers, `B (${b}) first, then A (${a}), then a timeout`).toEqual([[b], [a]]);
    expect(cursors).toEqual([4, 20]);
  });

  it("with since: repeated waits, each passing the cursor returned, deliver every thread and then time out", async () => {
    const { w, deps, item, agent } = await setup();
    const clock = fakeClock();
    const threads: string[] = [];
    for (let i = 0; i < 6; i++) {
      threads.push((await startThread(deps, w.commenter, item.id, { body: `start ${i}` })).thread.id);
    }
    const replies: [number, number][] = [
      [0, 3],
      [3, 2],
      [1, 1],
      [5, 4],
      [0, 1],
      [2, 2],
    ];
    for (const [ti, count] of replies) {
      for (let k = 0; k < count; k++) {
        await replyToThread(deps, w.commenter, item.id, threads[ti] as string, { body: `more ${k}` });
      }
    }
    const delivered = new Set<string>();
    let since = encodeCommentCursor(item.id, 0);
    let last = 0;
    let timedOut = false;
    for (let i = 0; i < 30 && !timedOut; i++) {
      const r = await waitForFeedback(deps, agent, item.id, {
        clock,
        since,
        maxComments: 3,
        timeoutSeconds: 1,
      });
      timedOut = r.timedOut;
      for (const id of ids(r.feedback)) delivered.add(id);
      const cursor = decodeCommentCursor(item.id, r.waitCursor);
      if (!r.timedOut) expect(cursor, "the cursor always advances").toBeGreaterThan(last);
      last = cursor;
      since = r.waitCursor;
    }
    expect(
      threads.filter((id) => !delivered.has(id)),
      "threads never delivered",
    ).toEqual([]);
    expect(timedOut).toBe(true);
  });

  it("an unanswered reopen takes part in the selection and holds the cursor", async () => {
    const { w, deps, item, agent } = await setup();
    const clock = fakeClock();
    const r = (await startThread(deps, w.commenter, item.id, { body: "#1" })).thread.id;
    await replyToThread(deps, agent, item.id, r, { body: "#2 fixed" });
    await setThreadResolved(deps, agent, item.id, r, true);
    const s = (await startThread(deps, w.commenter, item.id, { body: "#3" })).thread.id;
    await setThreadResolved(deps, w.commenter, item.id, r, false); // the reopen takes #4
    // Latest feedback: s = 3, r = 4 (its reopen; its own latest comment by others is #1).
    const level = await waitForFeedback(deps, agent, item.id, { clock, maxComments: 1 });
    expect(ids(level.feedback)).toEqual([s]);
    expect(level.omittedThreads).toBe(1);
    expect(decodeCommentCursor(item.id, level.waitCursor)).toBe(3);
    const next = await waitForFeedback(deps, agent, item.id, {
      clock,
      maxComments: 1,
      since: level.waitCursor,
    });
    expect(ids(next.feedback)).toEqual([r]);
    expect(next.feedback[0]?.reopened).not.toBeNull();
    // Cut to one comment, the view still says the reopen is unanswered (read over all comments).
    expect(next.feedback[0]?.omittedComments).toBe(1);
    expect(decodeCommentCursor(item.id, next.waitCursor)).toBe(4);
  });

  it("threads that share a selection number (a release-v6 comment beside a reopen) are delivered together, so the cursor advances", async () => {
    const { w, deps, item, agent } = await setup();
    const clock = fakeClock();
    const x = (await startThread(deps, w.commenter, item.id, { body: "#1" })).thread.id;
    await replyToThread(deps, agent, item.id, x, { body: "#2" });
    const y = (await startThread(deps, w.commenter, item.id, { body: "#3" })).thread.id;
    // As if a v6 process had numbered y's comment from comments alone after x was reopened as #3.
    await t.handle.sql`UPDATE comment_threads SET reopened_number = 3, reopened_at = now(),
      reopened_by_user_id = ${w.commenter.userId} WHERE id = ${x}`;
    const since = encodeCommentCursor(item.id, 2);
    const r = await waitForFeedback(deps, agent, item.id, { clock, since, maxComments: 1 });
    expect(ids(r.feedback)).toEqual([x, y]);
    expect(r.omittedThreads).toBe(0);
    expect(decodeCommentCursor(item.id, r.waitCursor)).toBe(3);
  });

  it("at the real constants: 50 comments, the newest, and the next thread left out", async () => {
    const { w, deps, item, agent } = await setup();
    expect([WAIT_MAX_COMMENTS, WAIT_MAX_TEXT_CHARS]).toEqual([50, 40_000]);
    const big = (await startThread(deps, w.commenter, item.id, { body: "#1" })).thread.id;
    await bulkComments({
      orgId: w.orgId,
      itemId: item.id,
      threadId: big,
      userId: w.commenter.userId,
      from: 2,
      count: 59,
      chars: 10,
    });
    const other = (await startThread(deps, w.commenter, item.id, { body: "#61" })).thread.id;
    const r = await waitForFeedback(deps, agent, item.id, { clock: fakeClock() });
    expect(ids(r.feedback)).toEqual([big]);
    expect(numbers(r.feedback[0])).toEqual(Array.from({ length: 50 }, (_, i) => 11 + i));
    expect(r.feedback[0]?.omittedComments).toBe(10);
    expect(r.omittedThreads).toBe(1);
    // The left-out thread's latest feedback is #61: the cursor stops at 60.
    expect(decodeCommentCursor(item.id, r.waitCursor)).toBe(60);
    const next = await waitForFeedback(deps, agent, item.id, { clock: fakeClock(), since: r.waitCursor });
    expect(ids(next.feedback)).toEqual([other]);
  });

  it("refuses a budget that is not a positive integer", async () => {
    const { deps, item, agent } = await setup();
    const bad: WaitOptions[] = [{ maxComments: 0 }, { maxComments: 1.5 }, { maxTextChars: -1 }];
    for (const opts of bad) {
      await expect(
        waitForFeedback(deps, agent, item.id, { clock: fakeClock(), timeoutSeconds: 1, ...opts }),
      ).rejects.toBeInstanceOf(InvalidError);
    }
  });
});
