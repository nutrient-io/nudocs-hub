import { describe, expect, it } from "vitest";
import type { Comment, CommentList, Thread } from "../api/types";
import {
  activityAfterWrite,
  applyCounts,
  applyThread,
  commentAuthor,
  commentsTabTitle,
  deleteConfirmText,
  flattenThreads,
  keptOffPage,
  NOTHING_DELETED,
  newestCommentNumber,
  noteDeletions,
  probeDelayMs,
  resolverWords,
  sameActivity,
  showsDelete,
  splitThreads,
  versionRelation,
  withDeletions,
} from "./comments";

const alice = { email: "alice@nutrient.io", name: "Alice" };

function comment(partial: Partial<Comment> = {}): Comment {
  return {
    id: "cmt_1",
    number: 1,
    thread_id: "thr_1",
    body: "hello",
    deleted: false,
    author: alice,
    agent: null,
    created_at: "2026-11-22T10:00:00.000Z",
    deleted_at: null,
    mine: true,
    can_delete: true,
    starts_thread: true,
    ...partial,
  };
}

function thread(id: string, partial: Partial<Thread> = {}): Thread {
  return {
    id,
    item_id: "itm_1",
    version_id: "ver_1",
    version_number: 1,
    outdated: false,
    quote: null,
    created_at: "2026-11-22T10:00:00.000Z",
    resolved: null,
    reopened: null,
    comments: [comment({ thread_id: id })],
    ...partial,
  };
}

const RESOLVED = { at: "2026-11-22T11:00:00.000Z", by: alice, agent: null };

function page(threads: Thread[], next: string | null = null): CommentList {
  return { threads, next_cursor: next, role: "owner", can_comment: true, wait_cursor: "c" };
}

describe("splitThreads", () => {
  it("puts open threads first and keeps the server's order within each group", () => {
    const a = thread("a", { resolved: RESOLVED });
    const b = thread("b");
    const c = thread("c", { resolved: RESOLVED });
    const d = thread("d");
    const { open, resolved } = splitThreads([a, b, c, d]);
    expect(open.map((t) => t.id)).toEqual(["b", "d"]);
    expect(resolved.map((t) => t.id)).toEqual(["a", "c"]);
  });
});

describe("applyThread", () => {
  it("a new thread is appended to the last page and adds one thread and one open thread", () => {
    const pages = [page([thread("a")], "next"), page([thread("b")])];
    const r = applyThread(pages, thread("n"));
    expect(r.pages.map((p) => p.threads.map((t) => t.id))).toEqual([["a"], ["b", "n"]]);
    expect(r.delta).toEqual({ threads: 1, open_threads: 1 });
    // The input is not mutated (the query cache keeps its old object until replaced).
    expect(pages[1]?.threads).toHaveLength(1);
  });

  it("resolving replaces the thread in place and removes one open thread", () => {
    const pages = [page([thread("a"), thread("b")])];
    const r = applyThread(pages, thread("a", { resolved: RESOLVED }));
    expect(r.pages[0]?.threads[0]?.resolved).toEqual(RESOLVED);
    expect(r.pages[0]?.threads.map((t) => t.id)).toEqual(["a", "b"]);
    expect(r.delta).toEqual({ threads: 0, open_threads: -1 });
  });

  it("a reply that reopened a resolved thread adds one open thread", () => {
    const pages = [page([thread("a", { resolved: RESOLVED })])];
    const reopened = thread("a", { comments: [comment(), comment({ id: "cmt_2", number: 2 })] });
    const r = applyThread(pages, reopened);
    expect(r.pages[0]?.threads[0]?.comments).toHaveLength(2);
    expect(r.delta).toEqual({ threads: 0, open_threads: 1 });
  });

  it("a reply or a delete on an open thread leaves the counts alone", () => {
    const pages = [page([thread("a")])];
    expect(applyThread(pages, thread("a", { comments: [] })).delta).toEqual({ threads: 0, open_threads: 0 });
  });

  it("replaces every copy when a thread is on two pages", () => {
    const pages = [page([thread("a")], "next"), page([thread("a")])];
    const r = applyThread(pages, thread("a", { resolved: RESOLVED }));
    expect(r.pages.every((p) => p.threads[0]?.resolved !== null)).toBe(true);
    expect(r.delta).toEqual({ threads: 0, open_threads: -1 });
  });
});

describe("flattenThreads", () => {
  it("puts together a thread the hub cut across pages, by number, and says what is still not loaded", () => {
    const c = (n: number) => comment({ id: `cmt_${n}`, number: n, thread_id: "big" });
    const part1 = thread("big", { comments: [c(1), c(2)], more_comments: 3, omitted_comments: 0 });
    const part2 = thread("big", { comments: [c(3), c(4)], more_comments: 1, omitted_comments: 2 });
    const one = flattenThreads([page([part1]), page([part2, thread("z")])]);
    expect(one.map((t) => t.id)).toEqual(["big", "z"]);
    expect(one[0]?.comments.map((x) => x.number)).toEqual([1, 2, 3, 4]);
    expect([one[0]?.more_comments, one[0]?.omitted_comments]).toEqual([1, 0]);
    // The last part: nothing more.
    const part3 = thread("big", { comments: [c(5)], more_comments: 0, omitted_comments: 4 });
    const all = flattenThreads([page([part1]), page([part2]), page([part3])]);
    expect(all[0]?.comments.map((x) => x.number)).toEqual([1, 2, 3, 4, 5]);
    expect(all[0]?.more_comments).toBe(0);
  });

  it("keeps each thread once, at its first position, with the newest copy", () => {
    const fresh = thread("n", { resolved: RESOLVED });
    const flat = flattenThreads([page([thread("a"), thread("n")]), page([thread("b"), fresh])]);
    expect(flat.map((t) => t.id)).toEqual(["a", "n", "b"]);
    expect(flat[1]).toBe(fresh);
  });
});

describe("counts and the tab title", () => {
  it("applies a delta and never goes below zero", () => {
    expect(applyCounts({ threads: 2, open_threads: 1 }, { threads: 1, open_threads: 1 })).toEqual({
      threads: 3,
      open_threads: 2,
    });
    expect(applyCounts({ threads: 0, open_threads: 0 }, { threads: 0, open_threads: -1 })).toEqual({
      threads: 0,
      open_threads: 0,
    });
  });

  it("names the open threads, or nothing when the item response has no counts", () => {
    expect(commentsTabTitle({ threads: 3, open_threads: 2 })).toBe("Comments (2 open)");
    expect(commentsTabTitle({ threads: 0, open_threads: 0 })).toBe("Comments (0 open)");
    expect(commentsTabTitle(undefined)).toBe("Comments");
  });
});

describe("authors and versions", () => {
  it("a person; a person through an agent; a service agent", () => {
    expect(commentAuthor({ author: alice, agent: null })).toEqual({
      name: "Alice",
      title: alice.email,
      via: null,
    });
    expect(commentAuthor({ author: alice, agent: { id: "agt_1", name: "claude-code" } })).toEqual({
      name: "Alice",
      title: alice.email,
      via: "via claude-code",
    });
    expect(commentAuthor({ author: { email: "x@nutrient.io", name: "" }, agent: null }).name).toBe(
      "x@nutrient.io",
    );
    expect(commentAuthor({ author: null, agent: { id: "agt_2", name: "nightly-bot" } })).toEqual({
      name: "nightly-bot",
      title: null,
      via: null,
    });
    expect(resolverWords({ ...RESOLVED, agent: { id: "agt_1", name: "claude-code" } })).toBe(
      "Alice via claude-code",
    );
  });

  it("compares the thread's version with the one shown", () => {
    expect(versionRelation(2, 2)).toBe("same");
    expect(versionRelation(1, 2)).toBe("older");
    expect(versionRelation(3, 1)).toBe("newer");
  });
});

describe("deleteConfirmText", () => {
  const rest = "A “comment deleted” marker stays while there are later comments. This cannot be undone.";
  it("a thread's first comment takes the thread's quoted passage with it", () => {
    expect(deleteConfirmText(comment({ starts_thread: true }), { quote: "EMEA total: 12" })).toBe(
      `Its text and the thread's quoted passage are removed for everyone who can open this item. ${rest}`,
    );
  });
  it("a reply, or a first comment of a thread without a quote, removes only its text", () => {
    const only = `Its text is removed for everyone who can open this item. ${rest}`;
    expect(deleteConfirmText(comment({ starts_thread: false }), { quote: "EMEA total: 12" })).toBe(only);
    expect(deleteConfirmText(comment({ starts_thread: true }), { quote: null })).toBe(only);
  });
});

describe("newestCommentNumber", () => {
  it("is the highest number shown in the thread, deleted comments included, whatever the order", () => {
    expect(
      newestCommentNumber({
        comments: [
          comment({ number: 2 }),
          comment({ number: 9, deleted: true, body: null }),
          comment({ number: 5 }),
        ],
      }),
    ).toBe(9);
    expect(newestCommentNumber({ comments: [comment({ number: 1 })] })).toBe(1);
  });

  it("counts an unanswered reopen shown on the thread, which takes a number of its own", () => {
    const reopened = { number: 7, at: "2026-11-26T00:00:00.000Z", by: null, agent: null };
    expect(newestCommentNumber({ comments: [comment({ number: 4 })], reopened })).toBe(7);
    expect(newestCommentNumber({ comments: [comment({ number: 4 })], reopened: null })).toBe(4);
  });
});

describe("sameActivity and activityAfterWrite", () => {
  const marker = { threads: 2, open_threads: 1, latest_number: 5, deleted_comments: 0 };
  const c = (number: number, partial: Partial<Comment> = {}) =>
    comment({ id: `cmt_${number}`, number, thread_id: "t", ...partial });

  it("sameActivity compares every number, and an unknown marker is never the same", () => {
    expect(sameActivity(marker, { ...marker })).toBe(true);
    for (const key of Object.keys(marker) as (keyof typeof marker)[]) {
      expect(sameActivity(marker, { ...marker, [key]: marker[key] + 1 }), key).toBe(false);
    }
    expect(sameActivity(undefined, marker)).toBe(false);
    // The caller's own role: a change of rights is a change, though no comment changed.
    expect(sameActivity({ ...marker, role: "viewer" }, { ...marker, role: "commenter" })).toBe(false);
    expect(sameActivity({ ...marker, role: "viewer" }, { ...marker, role: "viewer" })).toBe(true);
    expect(sameActivity(marker, undefined)).toBe(false);
  });

  it("this page's own new thread, reply, resolve, reopen and delete move the marker as the server's would", () => {
    const started = thread("t", { comments: [c(6)] });
    expect(activityAfterWrite(marker, undefined, started)).toEqual({
      ...marker,
      threads: 3,
      open_threads: 2,
      latest_number: 6,
    });

    const open = thread("t", { comments: [c(3)] });
    expect(activityAfterWrite(marker, open, thread("t", { comments: [c(3), c(6)] }))).toEqual({
      ...marker,
      latest_number: 6,
    });
    // A reply to a resolved thread reopens it.
    const resolved = thread("t", { comments: [c(3)], resolved: RESOLVED });
    expect(activityAfterWrite(marker, resolved, thread("t", { comments: [c(3), c(6)] }))).toEqual({
      ...marker,
      open_threads: 2,
      latest_number: 6,
    });
    expect(activityAfterWrite(marker, open, resolved)).toEqual({ ...marker, open_threads: 0 });
    const reopen = { number: 6, at: "2026-11-26T00:00:00.000Z", by: alice, agent: null };
    expect(activityAfterWrite(marker, resolved, thread("t", { comments: [c(3)], reopened: reopen }))).toEqual(
      {
        ...marker,
        open_threads: 2,
        latest_number: 6,
      },
    );
    expect(
      activityAfterWrite(marker, open, thread("t", { comments: [c(3, { deleted: true, body: null })] })),
    ).toEqual({ ...marker, deleted_comments: 1 });
  });

  it("a number the page had not seen that is not next in line drops the marker, so the next poll lists", () => {
    const open = thread("t", { comments: [c(3)] });
    // Someone else took 6 elsewhere on the item; this reply got 7.
    expect(activityAfterWrite(marker, open, thread("t", { comments: [c(3), c(7)] }))).toBeUndefined();
    expect(activityAfterWrite(marker, undefined, thread("t", { comments: [c(9)] }))).toBeUndefined();
    // Someone else's reply in this thread (6) shown by this page's reply (7): both are on screen.
    expect(activityAfterWrite(marker, open, thread("t", { comments: [c(3), c(6), c(7)] }))).toEqual({
      ...marker,
      latest_number: 7,
    });
    expect(activityAfterWrite(undefined, open, open)).toBeUndefined();
  });

  it("a write to a thread the list had cut: its older comments, now shown whole, are not new activity", () => {
    // The card shows 1..4 of five (5 not loaded); this page replies, 6; the answer is whole.
    const partial = thread("t", { comments: [c(1), c(2), c(3), c(4)], more_comments: 1 });
    const whole = thread("t", { comments: [c(1), c(2), c(3), c(4), c(5), c(6)] });
    expect(activityAfterWrite(marker, partial, whole)).toEqual({ ...marker, latest_number: 6 });
  });

  it("a deleted comment the page never had, older than the marker, drops the marker (it may be counted already)", () => {
    const partial = thread("t", { comments: [c(1), c(2), c(3), c(4)], more_comments: 1 });
    const whole = thread("t", {
      comments: [c(1), c(2), c(3), c(4), c(5, { deleted: true, body: null }), c(6)],
    });
    expect(activityAfterWrite({ ...marker, deleted_comments: 1 }, partial, whole)).toBeUndefined();
  });

  it("an answer older than the page's copy (it lacks a comment on screen) drops the marker", () => {
    // This page's reply took 5; while its answer was out, a list brought 5 and someone else's 6
    // (marker 6). The answer, read before 6, then arrives: it must not keep marker 6 over a copy
    // without 6.
    const listed = thread("t", { comments: [c(3), c(5), c(6)] });
    const late = thread("t", { comments: [c(3), c(5)] });
    expect(activityAfterWrite({ ...marker, latest_number: 6 }, listed, late)).toBeUndefined();
  });
});

describe("a deleted comment never comes back from a late answer", () => {
  const marker = { threads: 1, open_threads: 1, latest_number: 2, deleted_comments: 1 };
  const first = comment({ id: "cmt_1", number: 1, thread_id: "t", starts_thread: true });
  const reply = comment({ id: "cmt_2", number: 2, thread_id: "t", starts_thread: false, body: "my reply" });
  const tombstone = {
    ...reply,
    body: null,
    deleted: true,
    deleted_at: "2026-11-26T12:00:00.000Z",
    can_delete: false,
  };

  it("applyThread keeps a comment the page shows as deleted deleted, whatever an older answer says", () => {
    // On screen (from a list): the reply already deleted by someone else.
    const shown = thread("t", { comments: [first, tombstone] });
    // The reply's own answer, read before the delete, arrives late with the text.
    const late = thread("t", { comments: [first, reply] });
    const [p] = applyThread([page([shown])], late).pages;
    const kept = p?.threads[0]?.comments[1];
    expect(kept?.deleted).toBe(true);
    expect(kept?.body).toBeNull();
  });

  it("applyThread keeps a quote the page shows as removed (its first comment deleted)", () => {
    const deletedFirst = { ...first, body: null, deleted: true };
    const shown = thread("t", { quote: null, comments: [deletedFirst] });
    const late = thread("t", { quote: "the passage", comments: [first, reply] });
    const [p] = applyThread([page([shown])], late).pages;
    expect(p?.threads[0]?.quote).toBeNull();
    expect(p?.threads[0]?.comments[0]?.body).toBeNull();
  });

  it("applyThread keeps a quote removed when the null quote and the deleted first comment are on different pages (a cut thread)", () => {
    // Page 1 was loaded before the first comment was deleted: it shows the first comment alive,
    // with the quote. Page 2 (Load more, after the deletion) carries the thread's later comments
    // and the quote as null; it does not carry the first comment.
    const c = (n: number) => comment({ id: `cmt_${n}`, number: n, thread_id: "t", starts_thread: n === 1 });
    const part1 = thread("t", { quote: "the passage", comments: [c(1), c(2)], more_comments: 2 });
    const part2 = thread("t", { quote: null, comments: [c(3), c(4)], omitted_comments: 2 });
    const pages = [page([part1], "next"), page([part2])];
    expect(flattenThreads(pages)[0]?.quote, "on screen before the answer").toBeNull();
    // A reply's answer read before the deletion arrives: the whole thread, quote and all.
    const late = thread("t", { quote: "the passage", comments: [c(1), c(2), c(3), c(4), c(5)] });
    const r = applyThread(pages, late);
    expect(
      r.pages.flatMap((p) => p.threads.map((t) => t.quote)),
      "the quote does not come back on any page",
    ).toEqual([null, null]);
    expect(flattenThreads(r.pages)[0]?.quote).toBeNull();
  });

  it("two late answers in turn: one that predates a deleted comment does not erase its tombstone, so the next cannot bring its text back", () => {
    const third = comment({ id: "cmt_3", number: 3, thread_id: "t", starts_thread: false, body: "third" });
    const thirdGone = { ...third, body: null, deleted: true };
    // On screen: 1, 2 and 3, with 3 deleted (a list showed it).
    const shown = thread("t", { comments: [first, reply, thirdGone] });
    // An answer read before 3 existed, then one read after 3 and before its deletion.
    const older = thread("t", { comments: [first, reply] });
    const later = thread("t", { comments: [first, reply, third] });
    const [afterOlder] = applyThread([page([shown])], older).pages;
    const kept = afterOlder?.threads[0]?.comments.find((c) => c.id === "cmt_3");
    expect(kept?.deleted, "the tombstone the older answer did not know about stays").toBe(true);
    const [afterLater] = applyThread(afterOlder ? [afterOlder] : [], later).pages;
    const still = afterLater?.threads[0]?.comments.find((c) => c.id === "cmt_3");
    expect([still?.deleted, still?.body]).toEqual([true, null]);
    expect(afterLater?.threads[0]?.comments.map((c) => c.number)).toEqual([1, 2, 3]);
  });

  it("activityAfterWrite drops the marker for an answer that shows a deleted comment live, so the next poll lists", () => {
    const shown = thread("t", { comments: [first, tombstone] });
    const late = thread("t", { comments: [first, reply] });
    expect(activityAfterWrite(marker, shown, late)).toBeUndefined();
  });
});

describe("showsDelete: what the caller may do follows the list on screen", () => {
  it("Delete shows only when the list says the caller may comment and the comment says it may be deleted", () => {
    const mine = comment({ can_delete: true });
    // Bob lowered to viewer: the list says can_comment false; a late answer's can_delete true
    // (built while he was a commenter) does not show Delete, whichever page holds the comment.
    expect(showsDelete(mine, false), "a viewer's list: no Delete").toBe(false);
    expect(showsDelete(mine, true)).toBe(true);
    // Within a list that may comment, the comment's own flag still decides.
    expect(showsDelete(comment({ can_delete: false }), true), "someone else's comment").toBe(false);
    expect(showsDelete({ ...mine, deleted: true }, true), "already deleted").toBe(false);
  });
});

describe("noteDeletions and withDeletions: every result of the list is shown with the deletions seen", () => {
  const first = comment({ id: "cmt_1", number: 1, thread_id: "t", starts_thread: true, body: "opening" });
  const gone = { ...first, body: null, deleted: true, can_delete: false };
  const other = comment({ id: "cmt_2", number: 2, thread_id: "u", starts_thread: true, body: "other" });

  it("a list read before the delete shows the comment deleted and the quote removed, and nothing else changes", () => {
    const seen = noteDeletions(NOTHING_DELETED, [thread("t", { quote: null, comments: [gone] })]);
    const untouched = thread("u", { quote: "kept", comments: [other] });
    const stale = [page([thread("t", { quote: "the passage", comments: [first] }), untouched])];
    const [p] = withDeletions(stale, seen);
    expect(p?.threads[0]?.quote).toBeNull();
    expect(p?.threads[0]?.comments[0]).toBe(gone);
    expect(p?.threads[1], "a thread with nothing seen is the same object").toBe(untouched);
  });

  it("adds nothing a page does not carry, and returns the same objects when nothing was seen", () => {
    const seen = noteDeletions(NOTHING_DELETED, [thread("t", { comments: [gone] })]);
    const part = thread("t", {
      quote: null,
      comments: [comment({ id: "cmt_3", number: 3, thread_id: "t" })],
    });
    const pages = [page([part])];
    expect(withDeletions(pages, seen)[0], "a part without the comment is left as it is").toBe(pages[0]);
    expect(withDeletions(pages, NOTHING_DELETED)).toBe(pages);
    expect(noteDeletions(seen, [thread("t", { comments: [gone] })]), "nothing new: the same object").toBe(
      seen,
    );
  });
});

describe("keptOffPage", () => {
  it("lists the threads started here that no loaded page holds, and none a page holds", () => {
    const mine = thread("mine");
    expect(keptOffPage([thread("a")], [mine]).map((t) => t.id)).toEqual(["mine"]);
    expect(keptOffPage([thread("a"), thread("mine")], [mine])).toEqual([]);
  });
});

describe("probeDelayMs", () => {
  it("is 15 s normally, doubles per refused probe in a row, and stops growing at 5 minutes", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(probeDelayMs)).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
  });
});
