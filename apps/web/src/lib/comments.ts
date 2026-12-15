// Comment threads on the client: ordering, keeping the cached list and the item's thread counts
// in step with a write's response (so the app never lists again after its own write: every list
// is an audited `comment.list`), and the wording for authors and versions.

import type { Comment, CommentActivity, CommentCounts, CommentList, Thread } from "../api/types";

/** Open threads first, then resolved; each group keeps the server's order (oldest first). */
export function splitThreads(threads: readonly Thread[]): { open: Thread[]; resolved: Thread[] } {
  const open: Thread[] = [];
  const resolved: Thread[] = [];
  for (const t of threads) (t.resolved ? resolved : open).push(t);
  return { open, resolved };
}

/**
 * The threads of every loaded page, each once. A thread started here is appended to the last
 * page, so a later "load more" can bring it again: the first position wins, the newest copy
 * (the last one) supplies the data. A thread too large for one page comes in parts on
 * consecutive pages (the hub cuts it by size): their comments are put together by number, the
 * later copy's winning for a number both have, and the thread says what is still not loaded
 * (`more_comments` of the part with the highest number; `omitted_comments` of the lowest).
 */
export function flattenThreads(pages: readonly CommentList[]): Thread[] {
  const byId = new Map<string, Thread>();
  const order: string[] = [];
  for (const page of pages) {
    for (const t of page.threads) {
      const seen = byId.get(t.id);
      if (!seen) {
        order.push(t.id);
        byId.set(t.id, t);
        continue;
      }
      const has = new Set(t.comments.map((c) => c.number));
      if (seen.comments.every((c) => has.has(c.number))) {
        byId.set(t.id, t);
        continue;
      }
      const byNumber = new Map(seen.comments.map((c) => [c.number, c]));
      for (const c of t.comments) byNumber.set(c.number, c);
      const top = (x: Thread) => x.comments[x.comments.length - 1]?.number ?? 0;
      const low = (x: Thread) => x.comments[0]?.number ?? Number.MAX_SAFE_INTEGER;
      byId.set(t.id, {
        ...t,
        comments: [...byNumber.values()].sort((a, b) => a.number - b.number),
        more_comments: (top(t) >= top(seen) ? t : seen).more_comments ?? 0,
        omitted_comments: (low(t) <= low(seen) ? t : seen).omitted_comments ?? 0,
      });
    }
  }
  return order.map((id) => byId.get(id) as Thread);
}

/**
 * The threads started on this page that no loaded page holds. A list that arrives by itself
 * reloads the same number of pages from the start, and a new thread is the newest, so it can fall
 * past them. The panel shows each as a placeholder that says it is further down, with no comment
 * text: its kept copy is not refreshed, so it could show text deleted since.
 */
export function keptOffPage(flat: readonly Thread[], local: readonly Thread[]): Thread[] {
  const shown = new Set(flat.map((t) => t.id));
  return local.filter((t) => !shown.has(t.id));
}

export interface CountDelta {
  threads: number;
  open_threads: number;
}

const isOpen = (t: Thread) => t.resolved === null;

/**
 * `answer` with every deletion the page already shows kept: a deletion is final on the hub, so a
 * comment shown as deleted in any copy of the thread stays deleted (no text), also when the answer
 * predates the comment and does not carry it. A quote shown as null in any copy stays null: the
 * hub sets a quote only when the thread starts and removes it only with its first comment, and
 * every part of a thread cut across pages carries it, so a part that does not carry the first
 * comment still shows the removal. An answer read before the deletion (a write's answer that
 * arrived after a list) cannot put the text back on screen.
 */
export function keepDeletions(shown: readonly Thread[], answer: Thread): Thread {
  if (answer.revision !== undefined) return answer;
  const deleted = new Map<string, Comment>();
  let quoteRemoved = false;
  for (const t of shown) {
    for (const c of t.comments) if (c.deleted) deleted.set(c.id, c);
    if (t.quote === null) quoteRemoved = true;
  }
  if (deleted.size === 0 && !quoteRemoved) return answer;
  const comments = answer.comments.map((c) =>
    !c.deleted && deleted.has(c.id) ? (deleted.get(c.id) as Comment) : c,
  );
  // An answer read before a comment existed does not have it: its tombstone stays too, or a
  // second late answer that does have it (alive) could bring the text back.
  const inAnswer = new Set(answer.comments.map((c) => c.id));
  for (const c of deleted.values()) if (!inAnswer.has(c.id)) comments.push(c);
  comments.sort((a, b) => a.number - b.number);
  return { ...answer, comments, quote: quoteRemoved ? null : answer.quote };
}

/**
 * The deletions this page has seen, in any list page or write's answer: comments shown deleted
 * (by id, the copy that shows it) and threads shown without a quote. Both are final on the hub
 * (keepDeletions says why), so every result of the list is shown with them (withDeletions): a
 * list read before a delete, or pages captured before it (Load more keeps the pages it started
 * with), cannot bring the text or the quote back.
 */
export interface SeenDeletions {
  comments: ReadonlyMap<string, Comment>;
  noQuote: ReadonlySet<string>;
  revision?: number;
}

export const NOTHING_DELETED: SeenDeletions = { comments: new Map(), noQuote: new Set() };

/** `seen` with what `threads` show deleted added; the same object when they add nothing. */
export function noteDeletions(
  seen: SeenDeletions,
  threads: readonly Thread[],
  revision = seen.revision,
): SeenDeletions {
  const latest = Math.max(seen.revision ?? 0, revision ?? 0);
  let comments: Map<string, Comment> | null = null;
  let noQuote: Set<string> | null = null;
  for (const t of threads) {
    if (t.quote === null && !seen.noQuote.has(t.id)) {
      noQuote ??= new Set(seen.noQuote);
      noQuote.add(t.id);
    }
    for (const c of t.comments) {
      if (!c.deleted || seen.comments.has(c.id)) continue;
      comments ??= new Map(seen.comments);
      comments.set(c.id, c);
    }
  }
  if (!comments && !noQuote && latest === (seen.revision ?? 0)) return seen;
  return { comments: comments ?? seen.comments, noQuote: noQuote ?? seen.noQuote, revision: latest };
}

/**
 * The pages as shown: each thread copy with the deletions seen applied (a comment seen deleted is
 * its tombstone, a quote seen removed is null). A copy keeps only the comments it carries. Pages
 * and threads that change nothing are the same objects.
 */
export function withDeletions(pages: readonly CommentList[], seen: SeenDeletions): CommentList[] {
  if (seen.comments.size === 0 && seen.noQuote.size === 0) return pages as CommentList[];
  return pages.map((p) => {
    let changed = false;
    const threads = p.threads.map((t) => {
      const dropQuote = t.quote !== null && seen.noQuote.has(t.id);
      const stale = t.comments.some((c) => !c.deleted && seen.comments.has(c.id));
      if (!dropQuote && !stale) return t;
      changed = true;
      return {
        ...t,
        quote: dropQuote ? null : t.quote,
        comments: stale
          ? t.comments.map((c) =>
              !c.deleted && seen.comments.has(c.id) ? (seen.comments.get(c.id) as Comment) : c,
            )
          : t.comments,
      };
    });
    return changed ? { ...p, threads } : p;
  });
}

/**
 * Whether a comment shows Delete: its own `can_delete`, and the list on screen says the caller may
 * comment (`can_comment` of its first page, `rank >= commenter` on the hub). The hub allows a
 * delete to the item's owner, or to the comment's author at commenter rank or above
 * (`mayDelete`), and an item's owner never changes, so the only change of the caller's role that
 * changes any `can_delete` is crossing the commenter line, which `can_comment` follows. The list
 * owns what the caller may do now: the activity probe carries the caller's role, so a change
 * lists again. A write's answer is built with the rights the caller had when it wrote; one
 * that arrives after a list that followed a lowered role cannot show a Delete the hub would
 * refuse, whichever page holds the comment. It only hides: a list without `can_comment` (an older
 * hub) shows no Delete.
 */
export function showsDelete(c: Pick<Comment, "can_delete" | "deleted">, canComment: boolean): boolean {
  return canComment && c.can_delete && !c.deleted;
}

/**
 * Puts a write's returned thread into the cached pages: replaces every copy of it, or appends it
 * to the last page when it is new. Deletions the page already shows are kept (keepDeletions).
 * Returns the new pages and how the item's counts change.
 */
export function applyThread(
  pages: readonly CommentList[],
  answer: Thread,
): { pages: CommentList[]; delta: CountDelta } {
  const copies: Thread[] = [];
  for (const p of pages) {
    for (const t of p.threads) if (t.id === answer.id) copies.push(t);
  }
  const before: Thread | undefined = copies[0];
  const thread = keepDeletions(copies, answer);
  const delta: CountDelta = {
    threads: before ? 0 : 1,
    open_threads: (isOpen(thread) ? 1 : 0) - (before && isOpen(before) ? 1 : 0),
  };
  if (before) {
    return {
      pages: pages.map((p) => ({ ...p, threads: p.threads.map((t) => (t.id === thread.id ? thread : t)) })),
      delta,
    };
  }
  if (pages.length === 0) return { pages: [], delta };
  const last = pages.length - 1;
  return {
    pages: pages.map((p, i) => (i === last ? { ...p, threads: [...p.threads, thread] } : p)),
    delta,
  };
}

/** The Comments tab's poll interval. */
export const COMMENT_ACTIVITY_POLL_MS = 15_000;
/** The longest the poll waits after refused probes in a row (see probeDelayMs). */
export const COMMENT_ACTIVITY_MAX_BACKOFF_MS = 5 * 60_000;

/**
 * How long the Comments tab waits before its next probe. Normally 15 s. After `refusedInARow`
 * probes the hub answered 404 or 403 while the list still worked (a hub without the probe route,
 * an older release during a rollout, answers just as a lost item does, C97), it doubles per
 * refusal up to 5 minutes: each such probe costs one audited list.
 */
export function probeDelayMs(refusedInARow: number): number {
  if (refusedInARow <= 0) return COMMENT_ACTIVITY_POLL_MS;
  return Math.min(COMMENT_ACTIVITY_POLL_MS * 2 ** refusedInARow, COMMENT_ACTIVITY_MAX_BACKOFF_MS);
}

/** The same marker: nothing a list can show has changed between the two reads. */
export function sameActivity(a: CommentActivity | undefined, b: CommentActivity | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.threads === b.threads &&
    a.open_threads === b.open_threads &&
    a.latest_number === b.latest_number &&
    a.deleted_comments === b.deleted_comments &&
    a.revision === b.revision &&
    a.role === b.role
  );
}

/**
 * The marker after this page's own write, from the thread before (as listed; undefined for a new
 * thread) and after (the write's response), so the next poll does not list again for it. The
 * numbers the response shows that the page had not seen must be exactly the next ones after the
 * marker's highest (numbers are given out in order, per item): a gap means something else on the
 * item took a number, and the marker is dropped (undefined), so the next poll lists. Counts and
 * deletions are applied as this thread changed; a change elsewhere still makes the poll differ.
 * An answer that lacks a comment the page already shows is older than the page's copy (a list
 * arrived while the write was out): the marker is dropped too, so the next poll lists again.
 */
export function activityAfterWrite(
  marker: CommentActivity | undefined,
  before: Thread | undefined,
  after: Thread,
): CommentActivity | undefined {
  if (!marker || marker.revision !== after.revision) return undefined;
  const known = new Set<number>(before?.comments.map((c) => c.number) ?? []);
  const answered = new Set(after.comments.map((c) => c.number));
  if ([...known].some((n) => !answered.has(n))) return undefined;
  // An answer that shows live a comment the page shows as deleted was read before the deletion:
  // older than the page's copy, so the marker cannot be moved from it.
  const shownDeleted = new Set(before?.comments.filter((c) => c.deleted).map((c) => c.id) ?? []);
  if (after.comments.some((c) => !c.deleted && shownDeleted.has(c.id))) return undefined;
  if (before?.reopened) known.add(before.reopened.number);
  // Only numbers above the marker are new: one at or below it existed when the marker was read
  // (an older comment of a thread the list had cut, which the write's answer shows whole).
  const fresh = new Set<number>();
  const isNew = (n: number) => !known.has(n) && n > marker.latest_number;
  for (const c of after.comments) if (isNew(c.number)) fresh.add(c.number);
  if (after.reopened && isNew(after.reopened.number)) fresh.add(after.reopened.number);
  const numbers = [...fresh].sort((x, y) => x - y);
  if (numbers.some((n, i) => n !== marker.latest_number + 1 + i)) return undefined;
  const wasDeleted = new Map(before?.comments.map((c) => [c.id, c.deleted]) ?? []);
  // A deleted comment the page never had, from before the marker (an unloaded part of a cut
  // thread): whether the marker already counted it cannot be told, so the marker is dropped.
  if (after.comments.some((c) => c.deleted && !wasDeleted.has(c.id) && c.number <= marker.latest_number)) {
    return undefined;
  }
  const deleted = after.comments.filter((c) => c.deleted && wasDeleted.get(c.id) !== true).length;
  return {
    threads: marker.threads + (before ? 0 : 1),
    open_threads: marker.open_threads + (isOpen(after) ? 1 : 0) - (before && isOpen(before) ? 1 : 0),
    latest_number: marker.latest_number + numbers.length,
    deleted_comments: marker.deleted_comments + deleted,
    ...(marker.revision !== undefined ? { revision: marker.revision } : {}),
    ...(marker.role !== undefined ? { role: marker.role } : {}),
  };
}

export function applyCounts(counts: CommentCounts, delta: CountDelta): CommentCounts {
  return {
    threads: Math.max(0, counts.threads + delta.threads),
    open_threads: Math.max(0, counts.open_threads + delta.open_threads),
  };
}

/** The tab title: the number of open threads, from the item response. */
export function commentsTabTitle(counts: CommentCounts | undefined): string {
  return counts ? `Comments (${counts.open_threads} open)` : "Comments";
}

/** Who wrote a comment: the person, and "via <agent>" when an agent wrote it (as in Versions). */
export function commentAuthor(c: Pick<Comment, "author" | "agent">): {
  name: string;
  title: string | null;
  via: string | null;
} {
  if (c.author) {
    return {
      name: c.author.name || c.author.email,
      title: c.author.email,
      via: c.agent ? `via ${c.agent.name}` : null,
    };
  }
  // A service agent: no person behind it.
  return { name: c.agent?.name || "An agent", title: null, via: null };
}

/**
 * The highest number in the thread as shown: its comments (deleted ones included) and an
 * unanswered reopen. What Resolve sends as `last_seen_comment`, so the hub refuses when someone
 * commented, or reopened the thread without a word, after what is on screen.
 */
export function newestCommentNumber(
  thread: Pick<Thread, "comments"> & Partial<Pick<Thread, "reopened">>,
): number {
  const comments = thread.comments.reduce((max, c) => Math.max(max, c.number), 0);
  return Math.max(comments, thread.reopened?.number ?? 0);
}

/** Shown on a thread when Resolve was refused because a comment arrived (`thread_changed`). */
export const THREAD_CHANGED_NOTICE = {
  title: "A new comment arrived.",
  description: "Read it, then resolve again.",
} as const;

/** Who resolved (or reopened) a thread, in the same words. */
export function resolverWords(r: NonNullable<Thread["resolved"]>): string {
  const who = commentAuthor({ author: r.by, agent: r.agent });
  return who.via ? `${who.name} ${who.via}` : who.name;
}

/**
 * How a thread's version relates to the version being shown: the same, an older one (the thread
 * is outdated for what is on screen) or a newer one (someone is looking at an old version).
 */
export function versionRelation(threadVersion: number, shownVersion: number): "same" | "older" | "newer" {
  if (threadVersion === shownVersion) return "same";
  return threadVersion < shownVersion ? "older" : "newer";
}

/**
 * What the delete confirmation says is removed. The thread's quote belongs to its first comment
 * (`starts_thread`, from the API): deleting that comment removes the quote too, so the dialog
 * names it when there is one. A reply, or a first comment of a thread without a quote, removes
 * only its own text.
 */
export function deleteConfirmText(
  comment: Pick<Comment, "starts_thread">,
  thread: Pick<Thread, "quote">,
): string {
  const removed =
    comment.starts_thread && thread.quote !== null
      ? "Its text and the thread's quoted passage are removed for everyone who can open this item."
      : "Its text is removed for everyone who can open this item.";
  return `${removed} A “comment deleted” marker stays while there are later comments. This cannot be undone.`;
}
