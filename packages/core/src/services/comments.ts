// Hub-owned comment threads on items.
//
// Access uses `requireItem` and the existing ranks; there is no rule of its own:
//   - list threads, wait:      viewer
//   - start a thread, reply:   commenter (a token needs `comment` or `publish`: `scopeCap`)
//   - resolve, reopen:         commenter
//   - edit a comment:          its author at commenter rank or above
//   - delete a comment/thread: its author/starter at commenter rank or above, or the item owner
// Numbers are allocated under the item row lock so feedback cursors advance in commit order.
// Deleting rows preserves the highest number in the item's comment_number_floor.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  type Actor,
  type EffectiveRole,
  type Principal,
  RANK,
  resolveActor,
  roleFromRank,
  roleRankSql,
  scopeCap,
  visibleItemWhere,
} from "../access.js";
import { type AuditAction, actorFields, deny, runAudited, writeAudit } from "../audit.js";
import {
  type CommentAnchor,
  legacyColumns,
  parseCommentAnchor,
  storedCommentAnchor,
  withoutText,
} from "../comment-anchor.js";
import type { Db, Executor } from "../db/client.js";
import {
  agents,
  comments,
  commentThreads,
  items,
  slackCommentMessages,
  slackInboundMessages,
  slackInboundQueue,
  slackInboundReceipts,
  slackPosts,
  slackRevokedIdentities,
  slackUserBindings,
  users,
  versions,
} from "../db/schema.js";
import { ForbiddenError, InvalidError, NotFoundError, ThreadChangedError } from "../errors.js";
import { newId, normalizeId } from "../ids.js";
import { type CoreDeps, type ItemRow, loadItemWithRank, requireItem } from "./common.js";
import { decodeCursor, encodeCursor, pageSize } from "./cursor.js";
import type { Page } from "./items.js";

/** At most this many comments (deleted ones included) in one thread. */
export const MAX_COMMENTS_PER_THREAD = 200;
/** At most this many comments (deleted ones included) on one item. */
export const MAX_COMMENTS_PER_ITEM = 2000;
/** A comment body is 1 to this many characters (Unicode code points) after trimming. */
export const MAX_COMMENT_BODY_CHARS = 10_000;
/** A quote is 1 to this many characters (Unicode code points) after trimming. */
export const MAX_QUOTE_CHARS = 1000;
/** `waitForFeedback` timeout bounds, in seconds. Many MCP clients give a tool call 60 s. */
export const WAIT_TIMEOUT_SECONDS = { min: 1, max: 50, default: 30 } as const;
/** How often a wait polls the database by default. */
export const WAIT_POLL_INTERVAL_MS = 1000;
/**
 * A `waitForFeedback` answer carries at most this many comments (deleted ones included: they
 * are entries in the list), so an MCP client that caps a tool result can take it.
 */
export const WAIT_MAX_COMMENTS = 50;
/**.
 * ..and at most this many characters (Unicode code points) of comment bodies and thread quotes
 * together (a deleted comment adds none). The first thread an answer selects is always delivered,
 * with at least its newest comment and its quote, so one answer can exceed this by one comment
 * body and one quote (more only in planDelivery's release-v6 tie case).
 */
export const WAIT_MAX_TEXT_CHARS = 40_000;
/**
 * A `listThreads` page carries at most this many comments and characters, as a wait answer does
 *  and for the same reason, and ends at a thread boundary. A thread too large for an empty
 * page is cut to its oldest comments (at least one, and its quote, so a page can exceed the
 * characters by one body and one quote), and the page's cursor goes on inside it.
 */
export const LIST_MAX_COMMENTS = WAIT_MAX_COMMENTS;
export const LIST_MAX_TEXT_CHARS = WAIT_MAX_TEXT_CHARS;

export const THREAD_STATUSES = ["open", "resolved", "all"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export interface CommentView {
  id: string;
  number: number;
  threadId: string;
  /** Null once deleted. */
  body: string | null;
  deleted: boolean;
  /** The person who wrote it (for a delegated agent's comment, the person it acts for); null for a service agent. */
  author: { email: string; name: string } | null;
  /** The agent that wrote it, if any. */
  agent: { id: string; name: string } | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  /**
   * The caller wrote it, by the wait's rule (isOwnComment): for an agent, through this agent; for
   * a person, in person. Not the delete rule: a person's own comment read through their token is
   * not the token's, and canDelete says what may be deleted.
   */
  mine: boolean;
  /** The caller may delete it now (not yet deleted; author or the item's owner). */
  canDelete: boolean;
  canEdit: boolean;
  /**
   * It is the thread's first comment (its lowest number), the one the thread's quote belongs
   * to: deleting it also removes the quote.
   */
  startsThread: boolean;
}

export interface ThreadView {
  id: string;
  itemId: string;
  /** The caller started the thread or owns the item and may delete it. */
  canDelete: boolean;
  /** The item's edit/delete revision in the snapshot that produced this view. */
  revision: number;
  /** The version the thread was started on (its anchor). */
  versionId: string;
  versionNumber: number;
  /** The anchor is not the item's current version. */
  outdated: boolean;
  /** The anchor's passage (`anchor.text.exact`), kept for clients that read only this. */
  quote: string | null;
  /** Where the thread points in its version; null for a thread about the whole version. */
  anchor: CommentAnchor | null;
  createdAt: Date;
  /** Null while open. */
  resolved: {
    at: Date;
    by: { email: string; name: string } | null;
    agent: { id: string; name: string } | null;
  } | null;
  /**
   * An explicit reopen nobody has answered yet: non-null only while the thread is open and no
   * comment in it that still has its text (not deleted) is numbered at or above the reopen. A
   * reply or a resolve clears it; deleting that reply brings it back. A reply that reopens a
   * resolved thread is not an explicit reopen (its comment is the signal), so it never sets this.
   */
  reopened: {
    /** The reopen's number, from the item's sequence; a resolve's `lastSeenComment` may name it. */
    number: number;
    at: Date;
    by: { email: string; name: string } | null;
    agent: { id: string; name: string } | null;
  } | null;
  /** In number order, deleted ones included (body null). */
  comments: CommentView[];
  /**
   * How many of the thread's comments this answer left out: its oldest ones, before
   * `comments[0]`. A `waitForFeedback` answer over its budget cuts a thread to its newest
   * comments; a `listThreads` page that goes on inside a thread an earlier page cut leaves out the
   * ones that page carried. Elsewhere it is 0.
   */
  omittedComments: number;
  /**
   * How many of the thread's comments this answer left out after the last of `comments`: only a
   * `listThreads` page cuts a thread that way (its oldest comments kept), and its `nextCursor`
   * then goes on inside the thread. Elsewhere it is 0.
   */
  moreComments: number;
}

export interface ThreadPage extends Page<ThreadView> {
  /** The caller's effective role on the item. */
  role: EffectiveRole;
  /** The caller may start threads and reply (rank commenter or above). Derived from the rank. */
  canComment: boolean;
  /**
   * The item's highest number (comment or explicit reopen) when the page was read, as a
   * `waitForFeedback` cursor (pass it as `since`). Not the paging cursor: that is `nextCursor`.
   */
  waitCursor: string;
  /** The item's activity marker, read before the threads (see `commentActivity`). */
  activity: CommentActivity;
}

/** Poll marker for list changes. Holds only numbers and the caller's own role. */
export interface CommentActivity {
  threads: number;
  openThreads: number;
  /** The item's highest number of either kind (comment or explicit reopen); 0 with none. */
  latestNumber: number;
  /** Deleted comments still visible as tombstones. */
  deletedComments: number;
  revision: number;
  /**
   * The caller's own effective role on the item, from the same access check: what it may do
   * (comment, delete its own comments) follows from it, so a change of the caller's rights
   * changes the marker. It says nothing about anyone else.
   */
  role: EffectiveRole;
}

// ---- Validation ----

const codePoints = (s: string) => [...s].length;

function normalizeText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new InvalidError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new InvalidError(`${field} must not be empty`);
  if (codePoints(trimmed) > max) throw new InvalidError(`${field} must be at most ${max} characters`);
  if (trimmed.includes("\u0000")) throw new InvalidError(`${field} must not contain NUL characters`);
  return trimmed;
}

const normalizeBody = (body: unknown) => normalizeText(body, "body", MAX_COMMENT_BODY_CHARS);

function normalizeQuote(quote: unknown): string | null {
  if (quote === undefined || quote === null) return null;
  return normalizeText(quote, "quote", MAX_QUOTE_CHARS);
}

function optionalId(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0) throw new InvalidError(`${field} must be a string`);
  return value;
}

/** An opaque `waitForFeedback` cursor: the item and its highest number (comment or reopen) seen. */
export function encodeCommentCursor(itemId: string, number: number): string {
  return Buffer.from(JSON.stringify([itemId, number]), "utf8").toString("base64url");
}

/** The comment number in a cursor made for `itemId`. Throws InvalidError for anything else. */
export function decodeCommentCursor(itemId: string, cursor: unknown): number {
  try {
    if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) throw new Error("format");
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      (normalizeId(parsed[0], "item") ?? parsed[0]) === (normalizeId(itemId, "item") ?? itemId) &&
      Number.isInteger(parsed[1]) &&
      (parsed[1] as number) >= 0
    ) {
      return parsed[1] as number;
    }
  } catch {}
  throw new InvalidError(
    "since is not a wait cursor for this item (pass the wait_cursor a previous wait or comments list returned)",
  );
}

// ---- Authorship ----

/**
 * Is the actor the comment's author (by identity)? A person, or any delegated agent of theirs,
 * for a comment whose person is them; a service agent for its own comments. The rank
 * condition of the delete rule is applied by the callers.
 */
function isAuthorOf(actor: Actor, c: { authorUserId: string | null; actorAgentId: string | null }): boolean {
  if (actor.agentKind === "service") return c.authorUserId === null && c.actorAgentId === actor.agentId;
  return actor.userId !== null && c.authorUserId === actor.userId;
}

/** Did the caller write it? The rule of ownCommentSql: for an agent, through this agent; for a person, in person. */
function isOwnComment(
  actor: Actor,
  c: { authorUserId: string | null; actorAgentId: string | null },
): boolean {
  if (actor.agentKind !== null) return c.actorAgentId === actor.agentId;
  return c.actorAgentId === null && c.authorUserId === actor.userId;
}

/** May the actor delete this comment? Author at commenter rank or above, or the item's owner. */
function mayDelete(
  actor: Actor,
  rank: number,
  c: { authorUserId: string | null; actorAgentId: string | null },
) {
  return rank >= RANK.owner || (isAuthorOf(actor, c) && rank >= RANK.commenter);
}

// ---- Views ----

type CommentRow = typeof comments.$inferSelect;

// The person and agent who last reopened a thread, joined beside the resolver.
const reopener = alias(users, "reopener");
const reopenerAgent = alias(agents, "reopener_agent");

/**
 * Threads to deliver cut: thread id → the lowest comment number kept and how many older ones are
 * left out, and, for a list page, the highest number kept (`to`) and how many newer ones are left
 * out (`more`). Threads not named are whole.
 */
type ThreadCuts = Map<string, { from: number; omitted: number; to?: number; more?: number }>;

// The thread row in loadThreadViews' own query, named in full: that query joins other tables,
// and a correlated subquery must not bind to its own `comments` table instead.
const viewThread = sql.raw(`"comment_threads"`);

async function loadThreadViews(
  tx: Executor,
  actor: Actor,
  rank: number,
  item: ItemRow,
  where: SQL,
  limit: number = MAX_COMMENTS_PER_ITEM + 1,
  cuts: ThreadCuts = new Map(),
): Promise<(ThreadView & { ts: string })[]> {
  const starter = tx
    .select({
      number: comments.number,
      authorUserId: comments.authorUserId,
      actorAgentId: comments.actorAgentId,
    })
    .from(comments)
    .where(eq(comments.threadId, commentThreads.id))
    .orderBy(asc(comments.number))
    .limit(1)
    .as("starter");
  const threads = await tx
    .select({
      thread: commentThreads,
      versionNumber: versions.number,
      resolverEmail: users.email,
      resolverName: users.displayName,
      resolverAgentName: agents.name,
      reopenerEmail: reopener.email,
      reopenerName: reopener.displayName,
      reopenerAgentName: reopenerAgent.name,
      ts: sql<string>`to_char(${commentThreads.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      // Read over all the thread's comments, so they stay right when the view is cut.
      starter: {
        number: starter.number,
        authorUserId: starter.authorUserId,
        actorAgentId: starter.actorAgentId,
      },
      reopenAnswered: sql<boolean>`${reopenAnsweredSql(viewThread)}`,
    })
    .from(commentThreads)
    .leftJoinLateral(starter, sql`true`)
    .innerJoin(
      versions,
      and(eq(versions.itemId, commentThreads.itemId), eq(versions.id, commentThreads.versionId)),
    )
    .leftJoin(
      users,
      and(eq(users.orgId, commentThreads.orgId), eq(users.id, commentThreads.resolvedByUserId)),
    )
    .leftJoin(
      agents,
      and(eq(agents.orgId, commentThreads.orgId), eq(agents.id, commentThreads.resolvedByAgentId)),
    )
    .leftJoin(
      reopener,
      and(eq(reopener.orgId, commentThreads.orgId), eq(reopener.id, commentThreads.reopenedByUserId)),
    )
    .leftJoin(
      reopenerAgent,
      and(
        eq(reopenerAgent.orgId, commentThreads.orgId),
        eq(reopenerAgent.id, commentThreads.reopenedByAgentId),
      ),
    )
    .where(and(eq(commentThreads.itemId, item.id), where))
    .orderBy(asc(commentThreads.createdAt), asc(commentThreads.id))
    .limit(limit);
  if (threads.length === 0) return [];
  const rows = await tx
    .select({ c: comments, authorEmail: users.email, authorName: users.displayName, agentName: agents.name })
    .from(comments)
    .leftJoin(users, and(eq(users.orgId, comments.orgId), eq(users.id, comments.authorUserId)))
    .leftJoin(agents, and(eq(agents.orgId, comments.orgId), eq(agents.id, comments.actorAgentId)))
    .where(
      and(
        eq(comments.itemId, item.id),
        inArray(
          comments.threadId,
          threads.map((t) => t.thread.id),
        ),
        ...[...cuts].map(
          ([threadId, cut]) =>
            sql`NOT (${comments.threadId} = ${threadId} AND ${comments.number} < ${cut.from})`,
        ),
        ...[...cuts]
          .filter(([, cut]) => cut.to !== undefined)
          .map(
            ([threadId, cut]) =>
              sql`NOT (${comments.threadId} = ${threadId} AND ${comments.number} > ${cut.to})`,
          ),
      ),
    )
    .orderBy(asc(comments.number));
  const firstNumbers = new Map(threads.map((t) => [t.thread.id, t.starter?.number]));
  const byThread = new Map<string, CommentView[]>();
  for (const r of rows) {
    const list = byThread.get(r.c.threadId) ?? [];
    // The thread's lowest number, read over all its comments (the first one may be cut).
    const startsThread = Number(firstNumbers.get(r.c.threadId)) === r.c.number;
    list.push({ ...commentView(actor, rank, r.c, r), startsThread });
    byThread.set(r.c.threadId, list);
  }
  return threads.map((r) => {
    const t = r.thread;
    const list = byThread.get(t.id) ?? [];
    return {
      id: t.id,
      itemId: t.itemId,
      canDelete: rank >= RANK.owner || (r.starter !== null && mayDelete(actor, rank, r.starter)),
      revision: item.commentRevision,
      versionId: t.versionId,
      versionNumber: r.versionNumber,
      outdated: t.versionId !== item.currentVersionId,
      ...threadAnchorFields(t),
      createdAt: t.createdAt,
      resolved: t.resolvedAt
        ? {
            at: t.resolvedAt,
            by: t.resolvedByUserId ? { email: r.resolverEmail ?? "", name: r.resolverName ?? "" } : null,
            agent: t.resolvedByAgentId ? { id: t.resolvedByAgentId, name: r.resolverAgentName ?? "" } : null,
          }
        : null,
      // The same rule as othersUnansweredReopenSql (reopenAnsweredSql), over all the thread's
      // comments, not only the ones this view carries.
      reopened:
        t.resolvedAt === null && t.reopenedNumber !== null && t.reopenedAt !== null && !r.reopenAnswered
          ? {
              number: t.reopenedNumber,
              at: t.reopenedAt,
              by: t.reopenedByUserId ? { email: r.reopenerEmail ?? "", name: r.reopenerName ?? "" } : null,
              agent: t.reopenedByAgentId
                ? { id: t.reopenedByAgentId, name: r.reopenerAgentName ?? "" }
                : null,
            }
          : null,
      comments: list,
      omittedComments: cuts.get(t.id)?.omitted ?? 0,
      moreComments: cuts.get(t.id)?.more ?? 0,
      ts: r.ts,
    };
  });
}

function commentView(
  actor: Actor,
  rank: number,
  c: CommentRow,
  names: { authorEmail: string | null; authorName: string | null; agentName: string | null },
): Omit<CommentView, "startsThread"> {
  const deleted = c.deletedAt !== null;
  return {
    id: c.id,
    number: c.number,
    threadId: c.threadId,
    body: deleted ? null : c.body,
    deleted,
    author: c.authorUserId ? { email: names.authorEmail ?? "", name: names.authorName ?? "" } : null,
    agent: c.actorAgentId ? { id: c.actorAgentId, name: names.agentName ?? "" } : null,
    createdAt: c.createdAt,
    editedAt: c.editedAt,
    deletedAt: c.deletedAt,
    mine: isOwnComment(actor, c),
    canDelete: !deleted && mayDelete(actor, rank, c),
    canEdit: !deleted && rank >= RANK.commenter && isAuthorOf(actor, c),
  };
}

const stripTs = ({ ts: _ts, ...view }: ThreadView & { ts: string }): ThreadView => view;

async function requireThreadView(
  tx: Executor,
  actor: Actor,
  rank: number,
  item: ItemRow,
  threadId: string,
): Promise<ThreadView> {
  const [view] = await loadThreadViews(tx, actor, rank, item, eq(commentThreads.id, threadId), 1);
  if (!view) throw new NotFoundError("thread");
  return stripTs(view);
}

/** The thread row, if it belongs to the item. Locks it when asked. */
async function findThread(tx: Executor, item: ItemRow, threadId: string, lock: boolean) {
  const q = tx
    .select()
    .from(commentThreads)
    .where(and(eq(commentThreads.itemId, item.id), eq(commentThreads.id, threadId)));
  const [row] = lock ? await q.for("update") : await q;
  if (!row) throw new NotFoundError("thread");
  return row;
}

// ---- Numbers ----

/** The item's highest feedback number, including numbers preserved when rows were deleted. */
async function maxItemNumber(tx: Executor, itemId: string): Promise<number> {
  const [row] = (await tx.execute(sql`SELECT ${maxItemNumberSql(sql`${itemId}`)} AS max`)) as unknown as {
    max: number;
  }[];
  return Number(row?.max ?? 0);
}

/** maxItemNumber as an expression, for the item whose id is `itemId` (a value or an outer column). */
function maxItemNumberSql(itemId: SQL): SQL<number> {
  return sql<number>`GREATEST(
    (SELECT i.comment_number_floor FROM items i WHERE i.id = ${itemId}),
    (SELECT COALESCE(max(c.number), 0) FROM comments c WHERE c.item_id = ${itemId}),
    (SELECT COALESCE(max(ct.reopened_number), 0) FROM comment_threads ct WHERE ct.item_id = ${itemId}))`;
}

/** The item's activity marker, in one statement (one snapshot). */
async function readActivity(tx: Executor, itemId: string, rank: number): Promise<CommentActivity> {
  const [row] = (await tx.execute(sql`SELECT
    (SELECT count(*) FROM comment_threads ct WHERE ct.item_id = ${itemId}) AS threads,
    (SELECT count(*) FROM comment_threads ct WHERE ct.item_id = ${itemId} AND ct.resolved_at IS NULL) AS open_threads,
    ${maxItemNumberSql(sql`${itemId}`)} AS latest_number,
    (SELECT i.comment_revision FROM items i WHERE i.id = ${itemId}) AS revision,
    (SELECT count(*) FROM comments c WHERE c.item_id = ${itemId} AND c.deleted_at IS NOT NULL) AS deleted_comments`)) as unknown as {
    threads: number | string;
    open_threads: number | string;
    latest_number: number | string;
    deleted_comments: number | string;
    revision: number;
  }[];
  return {
    threads: Number(row?.threads ?? 0),
    openThreads: Number(row?.open_threads ?? 0),
    latestNumber: Number(row?.latest_number ?? 0),
    deletedComments: Number(row?.deleted_comments ?? 0),
    revision: row?.revision ?? 0,
    role: roleFromRank(rank),
  };
}

/**
 * The item's next number, for a comment or an explicit reopen. The caller holds the item row
 * lock (requireItem with `lock: true`), so it is free and every lower number has committed.
 */
async function nextItemNumber(tx: Executor, itemId: string): Promise<number> {
  return (await maxItemNumber(tx, itemId)) + 1;
}

// ---- Writes ----

/**
 * Inserts the item's next comment, numbered by nextItemNumber. The caller holds the item row
 * lock (requireItem with `lock: true`). Refuses a full thread or item (InvalidError naming the
 * limit).
 */
async function insertComment(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  threadId: string,
  body: string,
  existingThread: boolean,
): Promise<{ id: string; number: number }> {
  const [counts] = await tx
    .select({
      onItem: sql<number>`count(*)`.mapWith(Number),
      onThread: sql<number>`count(*) FILTER (WHERE ${comments.threadId} = ${threadId})`.mapWith(Number),
    })
    .from(comments)
    .where(eq(comments.itemId, item.id));
  if ((counts?.onItem ?? 0) >= MAX_COMMENTS_PER_ITEM) {
    throw new InvalidError(`an item holds at most ${MAX_COMMENTS_PER_ITEM} comments`);
  }
  if (existingThread && (counts?.onThread ?? 0) >= MAX_COMMENTS_PER_THREAD) {
    throw new InvalidError(`a thread holds at most ${MAX_COMMENTS_PER_THREAD} comments`);
  }
  const number = await nextItemNumber(tx, item.id);
  const id = newId("comment");
  await tx.insert(comments).values({
    id,
    orgId: item.orgId,
    threadId,
    itemId: item.id,
    number,
    authorUserId: actor.userId,
    actorAgentId: actor.agentId,
    body,
  });
  return { id, number };
}

export interface StartThreadInput {
  body: string;
  /**
   * The passage the thread is about, 1 to 1000 characters: shorthand for a text anchor, or the
   * text of an html anchor that has none. With an anchor that has text it must equal that text.
   */
  quote?: string | null;
  /** The version to anchor to; default the item's current version. Must be a version of the item. */
  versionId?: string | null;
  /** A CommentAnchor, or the element point of a client from before `anchor` existed. */
  anchor?: unknown;
}

/** A thread's `quote` and `anchor` as views show them, from its stored columns. */
function threadAnchorFields(t: {
  anchor: CommentAnchor | null;
  htmlAnchor: Parameters<typeof storedCommentAnchor>[0]["htmlAnchor"];
  quote: string | null;
}): { quote: string | null; anchor: CommentAnchor | null } {
  const anchor = storedCommentAnchor(t);
  return { quote: anchor?.text?.exact ?? null, anchor };
}

/** The anchor a new thread stores, from its input's `anchor` and `quote`. */
function newThreadAnchor(input: StartThreadInput | undefined): CommentAnchor | null {
  const quote = normalizeQuote(input?.quote);
  if (input?.anchor === undefined || input.anchor === null) {
    return quote ? { kind: "text", text: { exact: quote } } : null;
  }
  const anchor = parseCommentAnchor(input.anchor);
  if (!anchor) throw new InvalidError("invalid comment anchor");
  if (anchor.kind === "html" && anchor.text) {
    anchor.text = { ...anchor.text, exact: normalizeQuote(anchor.text.exact) as string };
  }
  if (!quote) return anchor;
  if (anchor.text) {
    if (anchor.text.exact !== quote) throw new InvalidError("quote must equal the anchor's text");
    return anchor;
  }
  return { ...anchor, text: { exact: quote } };
}

/**
 * Starts a thread with its first comment. Requires commenter. The anchor version must be a
 * version of the item (an unknown one is NotFound and writes no allowed row). Audited as
 * `comment.create` with `newThread: true`.
 */
export async function startThread(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: StartThreadInput,
): Promise<{ thread: ThreadView; comment: CommentView }> {
  const body = normalizeBody(input?.body);
  const wantedVersion = optionalId(input?.versionId, "versionId");
  const anchor = newThreadAnchor(input);
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, "comment.create", itemId, RANK.commenter, {
      lock: true,
    });
    if (anchor?.kind === "html" && (item.kind !== "html" || !wantedVersion)) {
      throw new InvalidError("an HTML comment anchor requires an explicit HTML version");
    }
    const versionId = wantedVersion ?? item.currentVersionId;
    if (!versionId) throw new NotFoundError("version");
    const [version] = await tx
      .select({ id: versions.id })
      .from(versions)
      .where(and(eq(versions.itemId, item.id), eq(versions.id, versionId)));
    if (!version) throw new NotFoundError("version");
    const threadId = newId("commentThread");
    await tx.insert(commentThreads).values({
      id: threadId,
      orgId: item.orgId,
      itemId: item.id,
      versionId,
      anchor,
      ...legacyColumns(anchor),
    });
    const c = await insertComment(tx, actor, item, threadId, body, false);
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "comment.create",
      outcome: "allowed",
      itemId: item.id,
      versionId,
      detail: { threadId, commentId: c.id, number: c.number, newThread: true, reopened: false },
    });
    const thread = await requireThreadView(tx, actor, rank, item, threadId);
    return { thread, comment: thread.comments.find((x) => x.id === c.id) as CommentView };
  });
}

/**
 * Adds a reply to a thread of the item. Requires commenter. A reply to a resolved thread, by
 * anyone, reopens it (clears `resolved_at` and the resolver) in the same transaction, so a
 * level-triggered wait sees the reply: a person answering "still wrong" on a thread an agent
 * resolved is never lost. To close a thread with a last word, reply first, then resolve.
 * Audited as one `comment.create` row with `newThread: false` and `reopened` (no separate
 * `comment.reopen` row).
 */
export async function replyToThread(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  threadId: string,
  input: { body: string },
): Promise<{ thread: ThreadView; comment: CommentView }> {
  const body = normalizeBody(input?.body);
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, "comment.create", itemId, RANK.commenter, {
      lock: true,
    });
    const thread = await findThread(tx, item, threadId, true);
    const c = await insertComment(tx, actor, item, thread.id, body, true);
    const reopened = thread.resolvedAt !== null;
    if (reopened) {
      await tx
        .update(commentThreads)
        .set({ resolvedAt: null, resolvedByUserId: null, resolvedByAgentId: null })
        .where(eq(commentThreads.id, thread.id));
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "comment.create",
      outcome: "allowed",
      itemId: item.id,
      versionId: thread.versionId,
      detail: { threadId: thread.id, commentId: c.id, number: c.number, newThread: false, reopened },
    });
    const view = await requireThreadView(tx, actor, rank, item, thread.id);
    return { thread: view, comment: view.comments.find((x) => x.id === c.id) as CommentView };
  });
}

export interface SetResolvedOptions {
  /**
   * Resolve only: the number of the newest comment in this thread the caller has read (a
   * positive integer). Resolving an open thread is refused with ThreadChangedError, changing
   * nothing and writing no audit row, when the thread holds a non-deleted comment numbered above
   * it that the caller did not write (by the wait's rule: for an agent, written through this
   * agent; for a person, by them in person). So a comment someone added while the caller was
   * reading is not buried in the resolved list. It is refused the same way when the thread has
   * an unanswered reopen (the view's `reopened`) numbered above it that the caller did not make,
   * so a thread someone just reopened without a word is not resolved from a stale page; the
   * reopen's number counts as read. Omitted: no check. Ignored for a reopen, and for a thread
   * that is already resolved (a no-op as without it).
   */
  lastSeenComment?: number | null;
}

/** A comment number, or nothing: a positive safe integer. */
function optionalCommentNumber(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidError(`${field} must be a comment number (an integer from 1)`);
  }
  return value;
}

/**
 * The thread's non-deleted comments numbered above `lastSeen` that the caller did not write
 * (ownCommentSql): how many, and the newest one's number. Deleted ones do not count: there is
 * nothing left to read.
 */
async function unseenComments(
  tx: Executor,
  actor: Actor,
  threadId: string,
  lastSeen: number,
): Promise<{ count: number; newest: number | null }> {
  const [row] = (await tx.execute(sql`SELECT count(*)::int AS count, max(c.number) AS newest
    FROM comments c WHERE c.thread_id = ${threadId} AND c.number > ${lastSeen}::bigint
      AND c.deleted_at IS NULL AND NOT ${ownCommentSql(actor)}`)) as unknown as {
    count: number;
    newest: number | null;
  }[];
  return { count: Number(row?.count ?? 0), newest: row?.newest == null ? null : Number(row.newest) };
}

/**
 * The thread's reopen, when it is numbered above `lastSeen`, unanswered and not the caller's
 * (othersUnansweredReopenSql, the view's `reopened`): its number; else null.
 */
async function unseenReopen(
  tx: Executor,
  actor: Actor,
  threadId: string,
  lastSeen: number,
): Promise<number | null> {
  const [row] = (await tx.execute(sql`SELECT ct.reopened_number AS number FROM comment_threads ct
    WHERE ct.id = ${threadId} AND ct.reopened_number > ${lastSeen}::bigint
      AND ${othersUnansweredReopenSql(actor)}`)) as unknown as { number: number | string }[];
  return row ? Number(row.number) : null;
}

/**
 * Resolves (`resolved: true`) or reopens a thread. Requires commenter. Resolving an already
 * resolved thread (or reopening an open one) changes nothing and keeps the original resolver;
 * it is still audited, with `changed: false`. Audited as `comment.resolve` / `comment.reopen`.
 *
 * `opts.lastSeenComment` (resolve only) refuses the resolve of an open thread that gained a
 * comment the caller has not seen (SetResolvedOptions). The check runs under the item and
 * thread row locks taken here, the locks every comment is written under, so a comment committed
 * before this resolve is seen by it.
 *
 * A reopen that changes the thread is an event in the item's number order: it takes the
 * item's next number (`reopened_number`, with the time and who reopened it), so a `wait` by
 * anyone else sees it as feedback until someone replies or resolves (the view's `reopened`).
 * The audit row's detail then carries that `number`. Resolving leaves the reopen columns as
 * they are; a later reopen overwrites them with a higher number. They are never cleared, so the
 * item's highest number never goes down.
 */
export async function setThreadResolved(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  threadId: string,
  resolved: boolean,
  opts: SetResolvedOptions = {},
): Promise<ThreadView> {
  if (typeof resolved !== "boolean") throw new InvalidError("resolved must be a boolean");
  const lastSeen = optionalCommentNumber(opts?.lastSeenComment, "last_seen_comment");
  const action: AuditAction = resolved ? "comment.resolve" : "comment.reopen";
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, action, itemId, RANK.commenter, { lock: true });
    const thread = await findThread(tx, item, threadId, true);
    const changed = (thread.resolvedAt !== null) !== resolved;
    if (changed && resolved && lastSeen !== null) {
      // A refused precondition, like a full thread's InvalidError: rolled back, not audited.
      const unseen = await unseenComments(tx, actor, thread.id, lastSeen);
      if (unseen.newest !== null) throw new ThreadChangedError(unseen.newest, unseen.count);
      const reopen = await unseenReopen(tx, actor, thread.id, lastSeen);
      if (reopen !== null) throw new ThreadChangedError(reopen, 0, true);
    }
    let number: number | null = null;
    if (changed && resolved) {
      await tx
        .update(commentThreads)
        .set({ resolvedAt: sql`now()`, resolvedByUserId: actor.userId, resolvedByAgentId: actor.agentId })
        .where(eq(commentThreads.id, thread.id));
    } else if (changed) {
      // Under the item row lock taken by requireItem, like a comment's number.
      number = await nextItemNumber(tx, item.id);
      await tx
        .update(commentThreads)
        .set({
          resolvedAt: null,
          resolvedByUserId: null,
          resolvedByAgentId: null,
          reopenedNumber: number,
          reopenedAt: sql`now()`,
          reopenedByUserId: actor.userId,
          reopenedByAgentId: actor.agentId,
        })
        .where(eq(commentThreads.id, thread.id));
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action,
      outcome: "allowed",
      itemId: item.id,
      versionId: thread.versionId,
      detail: number === null ? { threadId: thread.id, changed } : { threadId: thread.id, changed, number },
    });
    return requireThreadView(tx, actor, rank, item, thread.id);
  });
}

async function findComment(tx: Executor, threadId: string, commentId: string) {
  const [comment] = await tx
    .select()
    .from(comments)
    .where(and(eq(comments.threadId, threadId), eq(comments.id, commentId)));
  if (!comment) throw new NotFoundError("comment");
  return comment;
}

async function firstComment(tx: Executor, threadId: string) {
  const [comment] = await tx
    .select()
    .from(comments)
    .where(eq(comments.threadId, threadId))
    .orderBy(asc(comments.number))
    .limit(1);
  return comment;
}

/** Called under the item lock, before removing any numbered rows. */
async function recordCommentChange(tx: Executor, item: ItemRow, deleting: boolean): Promise<ItemRow> {
  const [updated] = await tx
    .update(items)
    .set({
      commentRevision: sql`${items.commentRevision} + 1`,
      ...(deleting ? { commentNumberFloor: await maxItemNumber(tx, item.id) } : {}),
    })
    .where(eq(items.id, item.id))
    .returning();
  if (!updated) throw new NotFoundError("item");
  return updated;
}

/** Edits the author's own comment in place, keeping its number and thread state. */
export async function editComment(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  threadId: string,
  commentId: string,
  body: unknown,
): Promise<ThreadView> {
  const text = normalizeBody(body);
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, "comment.edit", itemId, RANK.commenter, {
      lock: true,
    });
    const thread = await findThread(tx, item, threadId, false);
    const c = await findComment(tx, thread.id, commentId);
    if (!isAuthorOf(actor, c)) {
      throw deny(
        actor,
        "comment.edit",
        new ForbiddenError("only the comment's author can edit it"),
        "not_author",
        {
          itemId: item.id,
          detail: { threadId: thread.id, commentId: c.id, role: roleFromRank(rank) },
        },
      );
    }
    if (c.deletedAt !== null) throw new NotFoundError("comment");
    const changed = c.body !== text;
    if (changed) {
      await tx
        .update(comments)
        .set({ body: text, editedAt: sql`clock_timestamp()` })
        .where(eq(comments.id, c.id));
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "comment.edit",
      outcome: "allowed",
      itemId: item.id,
      versionId: thread.versionId,
      detail: { threadId: thread.id, commentId: c.id, number: c.number, changed },
    });
    const currentItem = changed ? await recordCommentChange(tx, item, false) : item;
    return requireThreadView(tx, actor, rank, currentItem, thread.id);
  });
}

/** Deletes a comment and drops any tombstones at the end of the thread. */
export async function deleteComment(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  threadId: string,
  commentId: string,
): Promise<{ thread: ThreadView | null; revision: number }> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, "comment.delete", itemId, RANK.viewer, {
      lock: true,
    });
    const thread = await findThread(tx, item, threadId, false);
    const c = await findComment(tx, thread.id, commentId);
    const author = isAuthorOf(actor, c);
    if (!mayDelete(actor, rank, c)) {
      const capped = actor.agentKind !== null && scopeCap(actor.scopes ?? []) < RANK.commenter;
      throw deny(
        actor,
        "comment.delete",
        new ForbiddenError("only the comment's author or the item's owner can delete it"),
        author ? (capped ? "token_scope" : "insufficient_role") : "not_author",
        { itemId: item.id, detail: { threadId: thread.id, commentId: c.id, role: roleFromRank(rank) } },
      );
    }
    const changed = c.deletedAt === null;
    let quoteRemoved = false;
    let threadRemoved = false;
    let currentItem = item;
    if (changed) {
      currentItem = await recordCommentChange(tx, item, true);
      const anchor = storedCommentAnchor(thread);
      quoteRemoved = anchor?.text !== undefined && (await firstComment(tx, thread.id))?.id === c.id;
      await tx
        .update(comments)
        .set({
          body: null,
          deletedAt: sql`now()`,
          deletedByUserId: actor.userId,
          deletedByAgentId: actor.agentId,
          editedAt: null,
        })
        .where(eq(comments.id, c.id));
      const [last] = await tx
        .select({ number: comments.number })
        .from(comments)
        .where(and(eq(comments.threadId, thread.id), isNull(comments.deletedAt)))
        .orderBy(desc(comments.number))
        .limit(1);
      await tx
        .delete(comments)
        .where(and(eq(comments.threadId, thread.id), sql`${comments.number} > ${last?.number ?? 0}`));
      threadRemoved = last === undefined;
      if (threadRemoved) {
        await tx.delete(commentThreads).where(eq(commentThreads.id, thread.id));
      } else if (quoteRemoved) {
        const kept = withoutText(storedCommentAnchor(thread));
        await tx
          .update(commentThreads)
          .set({ anchor: kept, ...legacyColumns(kept) })
          .where(eq(commentThreads.id, thread.id));
      }
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "comment.delete",
      outcome: "allowed",
      itemId: item.id,
      versionId: thread.versionId,
      detail: {
        threadId: thread.id,
        commentId: c.id,
        number: c.number,
        changed,
        as: author ? "author" : "owner",
        quoteRemoved,
      },
    });
    return {
      thread: threadRemoved ? null : await requireThreadView(tx, actor, rank, currentItem, thread.id),
      revision: currentItem.commentRevision,
    };
  });
}

/** Removes the thread, its quote and all its comments. The starter or item owner may delete it. */
export async function deleteThread(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  threadId: string,
): Promise<number> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, "comment.delete_thread", itemId, RANK.viewer, {
      lock: true,
    });
    const thread = await findThread(tx, item, threadId, false);
    const starter = await firstComment(tx, thread.id);
    if (rank < RANK.owner && (!starter || !mayDelete(actor, rank, starter))) {
      const author = starter && isAuthorOf(actor, starter);
      const capped = actor.agentKind !== null && scopeCap(actor.scopes ?? []) < RANK.commenter;
      throw deny(
        actor,
        "comment.delete_thread",
        new ForbiddenError("only the thread's starter or the item's owner can delete it"),
        author ? (capped ? "token_scope" : "insufficient_role") : "not_author",
        { itemId: item.id, detail: { threadId: thread.id, role: roleFromRank(rank) } },
      );
    }
    const currentItem = await recordCommentChange(tx, item, true);
    await tx.delete(comments).where(eq(comments.threadId, thread.id));
    await tx.delete(commentThreads).where(eq(commentThreads.id, thread.id));
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "comment.delete_thread",
      outcome: "allowed",
      itemId: item.id,
      versionId: thread.versionId,
      detail: { threadId: thread.id },
    });
    return currentItem.commentRevision;
  });
}

// ---- Reads ----

/** The item's thread counts: all threads, and those not resolved. Read from the table, never cached. */
export async function countThreads(
  tx: Executor,
  itemId: string,
): Promise<{ threads: number; openThreads: number }> {
  const [row] = await tx
    .select({
      threads: sql<number>`count(*)`.mapWith(Number),
      openThreads: sql<number>`count(*) FILTER (WHERE ${commentThreads.resolvedAt} IS NULL)`.mapWith(Number),
    })
    .from(commentThreads)
    .where(eq(commentThreads.itemId, itemId));
  return { threads: row?.threads ?? 0, openThreads: row?.openThreads ?? 0 };
}

/** A candidate thread for a list page: its sizes, read before any text (lengths only). */
interface ListSized {
  id: string;
  ts: string;
  quoteChars: number;
  /** In number order; a deleted comment has 0 characters. */
  comments: { number: number; chars: number }[];
}

/**
 * Which threads a list page carries within the budget and the thread limit, oldest first.
 * Threads are taken whole while they fit. The first thread that does not fit ends the page,
 * unless the page is still empty: then it is cut to its oldest comments while they fit (at least
 * one, with its quote) and the page's cursor goes on inside it (`within` = the last number kept).
 * `resume` is that position from the cursor this page was asked with: the first candidate is then
 * the thread it names, and only its comments above `resume.after` are this page's.
 */
export function planListPage(
  candidates: ListSized[],
  limit: number,
  budget: { comments: number; chars: number },
  resume: { id: string; after: number } | null,
): {
  delivered: ListSized[];
  cuts: ThreadCuts;
  next: { ts: string; id: string; within?: number } | null;
  /** The lowest comment number this page left out inside the cut thread, if it cut one. */
  cutRest: number | null;
} {
  const delivered: ListSized[] = [];
  const cuts: ThreadCuts = new Map();
  let comments = budget.comments;
  let chars = budget.chars;
  const lastDelivered = () => {
    const last = delivered[delivered.length - 1];
    return last ? { ts: last.ts, id: last.id } : null;
  };
  for (const t of candidates) {
    const earlier = resume && t.id === resume.id ? resume.after : 0;
    const rest = t.comments.filter((c) => c.number > earlier);
    const omitted = t.comments.length - rest.length;
    // Nothing left of the thread the cursor went on inside (not reachable: comments stay).
    if (rest.length === 0) continue;
    if (delivered.length === limit) return { delivered, cuts, next: lastDelivered(), cutRest: null };
    const total = rest.reduce((n, c) => n + c.chars, t.quoteChars);
    if (rest.length <= comments && total <= chars) {
      delivered.push(t);
      if (omitted > 0) cuts.set(t.id, { from: rest[0]?.number ?? 0, omitted, more: 0 });
      comments -= rest.length;
      chars -= total;
      continue;
    }
    if (delivered.length > 0) return { delivered, cuts, next: lastDelivered(), cutRest: null };
    let kept = 0;
    let used = t.quoteChars;
    for (const c of rest) {
      if (kept > 0 && (kept + 1 > comments || used + c.chars > chars)) break;
      kept++;
      used += c.chars;
    }
    const last = rest[kept - 1] as { number: number };
    delivered.push(t);
    cuts.set(t.id, {
      from: rest[0]?.number ?? 0,
      omitted,
      to: last.number,
      more: rest.length - kept,
    });
    return {
      delivered,
      cuts,
      next: { ts: t.ts, id: t.id, within: last.number },
      cutRest: rest[kept]?.number ?? null,
    };
  }
  return { delivered, cuts, next: null, cutRest: null };
}

/**
 * The item's threads with their comments, oldest thread first, paged by thread (`limit` 1–100,
 * default 50, opaque `cursor`) and by size: at most LIST_MAX_COMMENTS comments and
 * LIST_MAX_TEXT_CHARS characters a page (planListPage). A thread too large for an empty page is
 * cut to its oldest comments (`moreComments` says how many newer ones are left) and `nextCursor`
 * goes on inside it, so following `nextCursor` until null reads everything; the page that goes on
 * says how many of its older comments earlier pages carried (`omittedComments`). `status`: open,
 * resolved or all (default); `threadId`: that thread only. Requires viewer. An explicit content
 * read: audited as `comment.list` when allowed (after the request is known to be answerable)
 * and when denied.
 *
 * `waitCursor` is the item's highest number, except when this page left something out (threads
 * after it, or the rest of a cut thread): then it is one below the lowest number among what it
 * left out, so a `wait` from it delivers that, as a wait's own cursor does for left-out threads.
 * One repeatable-read snapshot for the cursor, the sizes and the text.
 */
export async function listThreads(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: { status?: ThreadStatus; limit?: number; cursor?: string; threadId?: string } = {},
): Promise<ThreadPage> {
  const status = opts.status ?? "all";
  if (!(THREAD_STATUSES as readonly string[]).includes(status)) {
    throw new InvalidError("status must be open, resolved or all");
  }
  const limit = pageSize(opts.limit);
  const after = opts.cursor ? decodeCursor(opts.cursor, { extra: true }) : null;
  // A list cursor carries the walk's starting mark. One without it comes from the release
  // before the bound: with no mark its last wait cursor could pass a reply written meanwhile, so
  // it is refused and the caller starts the walk again, as a new cursor at an old release must.
  if (after && !after.extra) throw new InvalidError("invalid cursor");
  const within = after?.extra && after.extra.within > 0 ? after.extra.within : null;
  const threadId = optionalId(opts.threadId, "thread_id");
  const actor = await resolveActor(deps.db, principal);
  return runAudited(
    deps.db,
    async (tx) => {
      const { item, rank } = await requireItem(tx, actor, "comment.list", itemId, RANK.viewer, {
        lock: false,
      });
      // Read before the threads: a comment or reopen committed in between is then in the page
      // but above the cursor, so a wait from this cursor delivers it again rather than never.
      // The same holds for the activity marker: a change in between makes the next probe differ,
      // so the web app lists once more rather than never.
      const activity = await readActivity(tx, item.id, rank);
      const max = activity.latestNumber;
      const filter = and(
        eq(commentThreads.itemId, item.id),
        status === "open" ? isNull(commentThreads.resolvedAt) : undefined,
        status === "resolved" ? isNotNull(commentThreads.resolvedAt) : undefined,
        threadId ? eq(commentThreads.id, threadId) : undefined,
      ) as SQL;
      const beyond = (ts: string, id: string) =>
        sql`(${commentThreads.createdAt}, ${commentThreads.id}) > (${ts}::timestamptz, ${id})`;
      // A cursor that goes on inside a thread includes that thread again, whatever its status
      // is now: the walk finishes the thread it began (the page before said how many comments
      // were still to come, and its wait cursor counted on this page). The status filter applies
      // to the threads after it; the item and `threadId` still do.
      const resumed =
        after && within !== null
          ? (and(
              eq(commentThreads.itemId, item.id),
              eq(commentThreads.id, after.id),
              threadId ? eq(commentThreads.id, threadId) : undefined,
            ) as SQL)
          : undefined;
      const later = after ? (and(filter, beyond(after.ts, after.id)) as SQL) : filter;
      const heads = await tx
        .select({
          id: commentThreads.id,
          ts: sql<string>`to_char(${commentThreads.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          // Finding C5: budget by UTF-8 byte length (`octet_length`) so multi-byte emoji/CJK
          // comments cannot exceed inline MCP tool caps by up to 4x.
          quoteChars: sql<number>`COALESCE(octet_length(${commentThreads.quote}), 0)`.mapWith(Number),
        })
        .from(commentThreads)
        .where(resumed ? or(resumed, later) : later)
        .orderBy(asc(commentThreads.createdAt), asc(commentThreads.id))
        .limit(limit + 1);
      const sizes =
        heads.length === 0
          ? []
          : await tx
              .select({
                threadId: comments.threadId,
                number: comments.number,
                chars: sql<number>`COALESCE(octet_length(${comments.body}), 0)`.mapWith(Number),
              })
              .from(comments)
              .where(
                and(
                  eq(comments.itemId, item.id),
                  inArray(
                    comments.threadId,
                    heads.map((h) => h.id),
                  ),
                ),
              )
              .orderBy(asc(comments.number));
      const byThread = new Map<string, { number: number; chars: number }[]>();
      for (const r of sizes) {
        const list = byThread.get(r.threadId) ?? [];
        list.push({ number: Number(r.number), chars: Number(r.chars) });
        byThread.set(r.threadId, list);
      }
      const plan = planListPage(
        heads.map((h) => ({ ...h, comments: byThread.get(h.id) ?? [] })),
        limit,
        { comments: LIST_MAX_COMMENTS, chars: LIST_MAX_TEXT_CHARS },
        after && within !== null ? { id: after.id, after: within } : null,
      );
      const rows =
        plan.delivered.length === 0
          ? []
          : await loadThreadViews(
              tx,
              actor,
              rank,
              item,
              inArray(
                commentThreads.id,
                plan.delivered.map((t) => t.id),
              ),
              plan.delivered.length,
              plan.cuts,
            );
      // What this page left out, for the wait cursor: the rest of a cut thread, every thread after
      // the page that the filter takes, and, with `threadId`, every other thread of the item (a
      // caller reading one thread a wait cut must not lose the threads that wait left out). The
      // status filter is the caller's choice and does not count, as before this bound.
      let leftOut: number | null = plan.cutRest;
      const scopes: SQL[] = [];
      if (plan.next) scopes.push(and(filter, beyond(plan.next.ts, plan.next.id)) as SQL);
      if (threadId) {
        scopes.push(and(eq(commentThreads.itemId, item.id), sql`${commentThreads.id} <> ${threadId}`) as SQL);
      }
      for (const scope of scopes) {
        const [low] = (await tx.execute(sql`SELECT
          (SELECT min(c.number) FROM comments c WHERE c.item_id = ${item.id} AND c.thread_id IN (
            SELECT ${commentThreads.id} FROM ${commentThreads} WHERE ${scope})) AS comment,
          (SELECT min(${commentThreads.reopenedNumber}) FROM ${commentThreads} WHERE ${scope}) AS reopen`)) as unknown as {
          comment: number | string | null;
          reopen: number | string | null;
        }[];
        for (const n of [low?.comment, low?.reopen]) {
          if (n !== null && n !== undefined)
            leftOut = leftOut === null ? Number(n) : Math.min(leftOut, Number(n));
        }
      }
      // A walk's later pages are read in later snapshots: a comment written meanwhile to a thread
      // an earlier page delivered whole is above the walk's starting mark, never on a page. So no
      // page of the walk answers a wait cursor above that mark.
      const mark = after?.extra ? Math.min(after.extra.mark, max) : max;
      const cursor = leftOut === null ? mark : Math.max(0, Math.min(mark, leftOut - 1));
      await writeAudit(tx, {
        ...actorFields(actor),
        action: "comment.list",
        outcome: "allowed",
        itemId: item.id,
        versionId: item.currentVersionId,
        detail: { status, threads: rows.length, cursor },
      });
      return {
        entries: rows.map(stripTs),
        nextCursor: plan.next
          ? encodeCursor(plan.next.ts, plan.next.id, { within: plan.next.within ?? 0, mark })
          : null,
        role: roleFromRank(rank),
        canComment: rank >= RANK.commenter,
        waitCursor: encodeCommentCursor(item.id, cursor),
        activity,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

/**
 * The item's activity marker (numbers and the caller's own role; no text, no ids), for the web app's Comments tab to
 * poll while it is visible and list (audited) only when the marker changes. Requires viewer, the
 * same check as `listThreads`: no access and no such item are the same not-found, and both are
 * audited as a denied `comment.activity`. An allowed probe reads only metadata.
 * The list it leads to is audited as `comment.list`.
 */
export async function commentActivity(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<CommentActivity> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(
    deps.db,
    async (tx) => {
      const { item, rank } = await requireItem(tx, actor, "comment.activity", itemId, RANK.viewer, {
        lock: false,
      });
      return readActivity(tx, item.id, rank);
      // One snapshot for the access check and the numbers: a grant removed meanwhile cannot let
      // through numbers written after it.
    },
    { isolationLevel: "repeatable read" },
  );
}

/**
 * What the page needs to mark open threads: each anchor (with its passage text, so the page can
 * find and highlight it) and who started the thread (for its marker). Not audited as a read:
 * loading a page is not looking at its comments, and polling it would bury the log. Comment
 * bodies are read only through the audited thread list, which opening a thread uses.
 */
export async function listCommentAnchors(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string,
) {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(
    deps.db,
    async (tx) => {
      const { item, rank } = await requireItem(tx, actor, "comment.activity", itemId, RANK.viewer, {
        lock: false,
      });
      if (item.kind !== "html") throw new InvalidError("only HTML versions have comment anchors");
      const [version] = await tx
        .select({ number: versions.number })
        .from(versions)
        .where(and(eq(versions.itemId, item.id), eq(versions.id, versionId)));
      if (!version) throw new NotFoundError("version");
      const rows = await tx
        .select({
          threadId: commentThreads.id,
          versionNumber: versions.number,
          anchor: commentThreads.anchor,
          htmlAnchor: commentThreads.htmlAnchor,
          quote: commentThreads.quote,
        })
        .from(commentThreads)
        .innerJoin(
          versions,
          and(eq(versions.itemId, commentThreads.itemId), eq(versions.id, commentThreads.versionId)),
        )
        .where(
          and(
            eq(commentThreads.itemId, item.id),
            isNull(commentThreads.resolvedAt),
            or(
              and(
                eq(commentThreads.versionId, versionId),
                or(
                  isNotNull(commentThreads.anchor),
                  isNotNull(commentThreads.htmlAnchor),
                  isNotNull(commentThreads.quote),
                ),
              ),
              // Only quoted passages can follow a version forward. The quote column mirrors
              // anchor.text.exact, including when deletion strips the text from a point.
              and(lt(versions.number, version.number), isNotNull(commentThreads.quote)),
            ),
          ),
        )
        .orderBy(asc(commentThreads.createdAt), asc(commentThreads.id));
      // Who started each thread, for the marker beside its passage: the first comment's person
      // and agent (a delegated agent has both), read even when that comment was deleted.
      const ids = rows.map((r) => r.threadId);
      const starters = ids.length
        ? await tx
            .selectDistinctOn([comments.threadId], {
              threadId: comments.threadId,
              email: users.email,
              name: users.displayName,
              agentId: comments.actorAgentId,
              agentName: agents.name,
            })
            .from(comments)
            .leftJoin(users, eq(users.id, comments.authorUserId))
            .leftJoin(agents, eq(agents.id, comments.actorAgentId))
            .where(inArray(comments.threadId, ids))
            .orderBy(comments.threadId, asc(comments.number))
        : [];
      const starterOf = new Map(starters.map((s) => [s.threadId, s]));
      // Text anchors too (an agent's quote): the page looks for the passage and highlights it.
      return {
        canComment: rank >= RANK.commenter,
        anchors: rows.flatMap((row) => {
          const anchor = storedCommentAnchor(row);
          if (!anchor) return [];
          const s = starterOf.get(row.threadId);
          return [
            {
              threadId: row.threadId,
              earlierVersion: row.versionNumber < version.number ? row.versionNumber : null,
              anchor,
              author: s?.email ? { email: s.email, name: s.name ?? "" } : null,
              agent: s?.agentId ? { id: s.agentId, name: s.agentName ?? "" } : null,
            },
          ];
        }),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

// ---- wait ----

/** The clock a wait uses; injectable so tests need not sleep for real seconds. */
export interface WaitClock {
  now(): number;
  /** Resolves after `ms`, or as soon as `signal` aborts. Never rejects. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realWaitClock: WaitClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    }),
};

export interface WaitOptions {
  /** A `waitCursor` from an earlier wait or list. Without it the wait is level-triggered (see waitForFeedback). */
  since?: string | null;
  /** 1 to 50, default 30. */
  timeoutSeconds?: number;
  /** Ends the wait early, answered as a timeout (shutdown, client gone). */
  signal?: AbortSignal;
  /** Default WAIT_POLL_INTERVAL_MS. */
  pollIntervalMs?: number;
  /** Default realWaitClock. */
  clock?: WaitClock;
  /** The answer's comment budget; default WAIT_MAX_COMMENTS. A positive integer. */
  maxComments?: number;
  /** The answer's text budget in characters; default WAIT_MAX_TEXT_CHARS. A positive integer. */
  maxTextChars?: number;
}

export interface WaitResult {
  /**
   * Threads with feedback, oldest thread first; empty on timeout. Within the answer's budget
   * (WAIT_MAX_COMMENTS, WAIT_MAX_TEXT_CHARS): only the first thread selected is cut
   * (`omittedComments`; see planDelivery for the one exception), and threads that did not fit
   * are left out (`omittedThreads`).
   */
  feedback: ThreadView[];
  /** Threads with feedback left out of this answer for the budget; they come with the next wait. 0 on timeout. */
  omittedThreads: number;
  timedOut: boolean;
  /**
   * Pass it as `since` next time. The item's highest number (comment or explicit reopen) seen
   * by this wait, or, when threads were left out, the number just below the left-out threads'
   * feedback (see waitForFeedback), so the next wait from it delivers them.
   */
  waitCursor: string;
}

/** "This comment was written by the caller", over `comments` aliased `c`. Never null. */
function ownCommentSql(actor: Actor): SQL {
  if (actor.agentKind !== null) {
    return sql`COALESCE(c.actor_agent_id = ${actor.agentId}, false)`;
  }
  return sql`COALESCE(c.actor_agent_id IS NULL AND c.author_user_id = ${actor.userId}, false)`;
}

/** "The thread's latest reopen was made by the caller", over `comment_threads` aliased `ct`, by the rule of ownCommentSql. Never null. */
function ownReopenSql(actor: Actor): SQL {
  if (actor.agentKind !== null) {
    return sql`COALESCE(ct.reopened_by_agent_id = ${actor.agentId}, false)`;
  }
  return sql`COALESCE(ct.reopened_by_agent_id IS NULL AND ct.reopened_by_user_id = ${actor.userId}, false)`;
}

/**
 * "The thread has an unanswered explicit reopen that the caller did not make", over
 * `comment_threads` aliased `ct`: it is open, and no non-deleted comment in it is numbered at or
 * above `reopened_number`. The view's `reopened` follows the same rule.
 *
 * Non-deleted, like the "latest non-deleted comment" rule beside it: if the only answer to a
 * reopen is deleted, the thread is open with nothing said, and the reopen stands. "At or above":
 * this code never gives a comment a reopen's number, but a process on release v6 code (which
 * numbers comments from comments alone) can, and such a comment is an answer too.
 */
function othersUnansweredReopenSql(actor: Actor): SQL {
  return sql`(ct.resolved_at IS NULL AND ct.reopened_number IS NOT NULL
    AND NOT ${reopenAnsweredSql(sql.raw("ct"))}
    AND NOT ${ownReopenSql(actor)})`;
}

/**
 * "A non-deleted comment in the thread is numbered at or above its `reopened_number`" (the
 * reopen is answered), for the `comment_threads` row named `thread` (an alias or the table).
 * False when the thread has no reopen. Never null.
 */
function reopenAnsweredSql(thread: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM comments c WHERE c.thread_id = ${thread}.id AND c.deleted_at IS NULL
      AND c.number >= ${thread}.reopened_number)`;
}

/**
 * Threads with feedback for the caller, over `comment_threads` aliased `ct`:
 *  - without `since`: open threads whose latest non-deleted comment the caller did not write,
 *    or with an unanswered reopen the caller did not make;
 *  - with `since`: threads with a non-deleted comment numbered above it that the caller did not
 *    write, or with an unanswered reopen numbered above it that the caller did not make.
 */
function feedbackSql(actor: Actor, since: number | null): SQL {
  const own = ownCommentSql(actor);
  const reopen = othersUnansweredReopenSql(actor);
  if (since === null) {
    return sql`ct.resolved_at IS NULL AND ((SELECT NOT ${own} FROM comments c
      WHERE c.thread_id = ct.id AND c.deleted_at IS NULL ORDER BY c.number DESC LIMIT 1) IS TRUE
      OR ${reopen})`;
  }
  return sql`(EXISTS (SELECT 1 FROM comments c WHERE c.thread_id = ct.id AND c.number > ${since}
      AND c.deleted_at IS NULL AND NOT ${own})
    OR (${reopen} AND ct.reopened_number > ${since}))`;
}

/**
 * One statement: the caller's rank (null when the item is missing, deleted or in another
 * organisation), the item's highest number (comment or reopen) and the ids of threads with
 * feedback, all from one snapshot.
 */
async function probeFeedback(ex: Executor, actor: Actor, itemId: string, since: number | null) {
  // Nested, so drizzle qualifies it ("items"."id"): a column placed directly in a select
  // field of a single-table query is rendered bare ("id"), which inside these subqueries would
  // resolve to the subquery's own table.
  const outerItemId = sql`${items.id}`;
  const [row] = await ex
    .select({
      rank: roleRankSql(actor, { includeLink: true }),
      max: sql<number>`${maxItemNumberSql(outerItemId)}`.mapWith(Number),
      threadIds: sql<string[] | null>`(SELECT array_agg(ct.id ORDER BY ct.created_at, ct.id)
        FROM comment_threads ct WHERE ct.item_id = ${outerItemId} AND ${feedbackSql(actor, since)})`,
    })
    .from(items)
    .where(and(eq(items.id, itemId), visibleItemWhere(actor)));
  return row ? { rank: row.rank, max: row.max, threadIds: row.threadIds ?? [] } : null;
}

/** What the budget needs to know about one thread with feedback, without its text. */
interface SizedThread {
  id: string;
  /** Its place in presentation order (oldest thread first). */
  order: number;
  /**
   * The number it is selected by (lowest first). Without `since`: its LATEST feedback number,
   * the higher of its latest non-deleted comment by someone else and its unanswered reopen by
   * someone else. With `since`: its LOWEST feedback number above the cursor, of the same two
   * kinds.
   */
  pick: number;
  quoteChars: number;
  /** In number order; a deleted comment has 0 characters. */
  comments: { number: number; chars: number }[];
}

/**
 * The feedback threads' sizes (quote and body lengths in code points: `char_length` on a UTF-8
 * database) and selection numbers, without loading their text. Two statements in the caller's
 * transaction.
 */
async function sizeFeedback(
  tx: Executor,
  actor: Actor,
  itemId: string,
  since: number | null,
  ids: string[],
): Promise<SizedThread[]> {
  const own = ownCommentSql(actor);
  const reopen = othersUnansweredReopenSql(actor);
  const idList = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
  // GREATEST and LEAST ignore nulls; a thread with feedback has at least one of the two.
  const pick =
    since === null
      ? sql`GREATEST(
          (SELECT max(c.number) FROM comments c WHERE c.thread_id = ct.id AND c.deleted_at IS NULL AND NOT ${own}),
          CASE WHEN ${reopen} THEN ct.reopened_number END)`
      : sql`LEAST(
          (SELECT min(c.number) FROM comments c WHERE c.thread_id = ct.id AND c.number > ${since}
            AND c.deleted_at IS NULL AND NOT ${own}),
          CASE WHEN ${reopen} AND ct.reopened_number > ${since} THEN ct.reopened_number END)`;
  // Finding C5: budget by UTF-8 byte length (`octet_length`) so multi-byte emoji/CJK comments
  // cannot blow past MCP client inline payload caps.
  const threads = (await tx.execute(sql`SELECT ct.id, ${pick} AS pick,
      COALESCE(octet_length(ct.quote), 0)::int AS quote_chars
    FROM comment_threads ct WHERE ct.item_id = ${itemId} AND ct.id IN (${idList})
    ORDER BY ct.created_at, ct.id`)) as unknown as { id: string; pick: number | null; quote_chars: number }[];
  const rows = (await tx.execute(sql`SELECT c.thread_id, c.number,
      COALESCE(octet_length(c.body), 0)::int AS chars
    FROM comments c WHERE c.item_id = ${itemId} AND c.thread_id IN (${idList})
    ORDER BY c.number`)) as unknown as { thread_id: string; number: number; chars: number }[];
  const byThread = new Map<string, { number: number; chars: number }[]>();
  for (const r of rows) {
    const list = byThread.get(r.thread_id) ?? [];
    list.push({ number: Number(r.number), chars: Number(r.chars) });
    byThread.set(r.thread_id, list);
  }
  return threads.map((t, order) => ({
    id: t.id,
    order,
    // Not reachable (the ids were selected by the same rule in this snapshot); sorts it last.
    pick: t.pick === null ? Number.MAX_SAFE_INTEGER : Number(t.pick),
    quoteChars: Number(t.quote_chars),
    comments: byThread.get(t.id) ?? [],
  }));
}

/**
 * Which threads an answer delivers within the budget, and which of them are cut.
 *
 * Threads are taken in selection order (`pick`, lowest first) while each fits whole in what is
 * left. The first one is always delivered: if it does not fit whole, it is cut, keeping its
 * newest comments while they fit (the newest always, and its quote, which counts toward the
 * text budget). The first thread that does not fit ends the answer: it and every thread after
 * it are left out, so no delivered thread's `pick` is above a left-out one's. (Two threads share
 * a `pick` only when a comment written by a release-v6 process, which numbers from comments
 * alone, took a reopen's number. A thread whose `pick` equals the first one's is treated like the
 * first, delivered and cut if need be: leaving it out could hold a `since` cursor in place.)
 */
function planDelivery(
  threads: SizedThread[],
  budget: { comments: number; chars: number },
): { delivered: Set<string>; cuts: ThreadCuts; leftOut: SizedThread[] } {
  const sorted = [...threads].sort((a, b) => a.pick - b.pick || a.order - b.order);
  const delivered = new Set<string>();
  const cuts: ThreadCuts = new Map();
  let comments = budget.comments;
  let chars = budget.chars;
  for (const [i, t] of sorted.entries()) {
    const total = t.comments.reduce((n, c) => n + c.chars, t.quoteChars);
    if (t.comments.length <= comments && total <= chars) {
      delivered.add(t.id);
      comments -= t.comments.length;
      chars -= total;
      continue;
    }
    if (i > 0 && t.pick !== sorted[0]?.pick) return { delivered, cuts, leftOut: sorted.slice(i) };
    let kept = 0;
    let used = t.quoteChars;
    let from = Number.MAX_SAFE_INTEGER;
    for (let j = t.comments.length - 1; j >= 0; j--) {
      const c = t.comments[j] as { number: number; chars: number };
      if (kept > 0 && (kept + 1 > comments || used + c.chars > chars)) break;
      kept++;
      used += c.chars;
      from = c.number;
    }
    delivered.add(t.id);
    if (kept < t.comments.length) cuts.set(t.id, { from, omitted: t.comments.length - kept });
    comments = Math.max(0, comments - kept);
    chars = Math.max(0, chars - used);
  }
  return { delivered, cuts, leftOut: [] };
}

/**
 * One poll. Re-checks access (a refusal is audited as a denied `comment.wait` and thrown). With
 * no feedback it returns `feedback: null` after that single statement. With feedback it reads
 * the threads' sizes, picks what fits the budget (planDelivery) and reads only those comments,
 * all in a repeatable-read transaction (so the cursor and the threads come from one snapshot),
 * and writes the allowed `comment.wait` row there. `cursor` is the cursor to return: the item's
 * highest number, or, when threads were left out, (the lowest `pick` among them) − 1.
 */
async function pollFeedback(
  deps: CoreDeps,
  actor: Actor,
  itemId: string,
  since: number | null,
  budget: { comments: number; chars: number },
): Promise<{ feedback: ThreadView[] | null; max: number; cursor: number; omittedThreads: number }> {
  const probe = await probeFeedback(deps.db, actor, itemId, since);
  if (!probe || probe.rank <= RANK.none) {
    await writeAudit(deps.db, {
      ...actorFields(actor),
      action: "comment.wait",
      outcome: "denied",
      reason: probe ? "no_access" : "not_found",
      itemId,
    });
    throw new NotFoundError("item");
  }
  const highest = (max: number) => Math.max(since ?? 0, max);
  if (probe.threadIds.length === 0) {
    return { feedback: null, max: probe.max, cursor: highest(probe.max), omittedThreads: 0 };
  }
  return runAudited(
    deps.db,
    async (tx) => {
      const { item, rank } = await requireItem(tx, actor, "comment.wait", itemId, RANK.viewer, {
        lock: false,
      });
      const again = await probeFeedback(tx, actor, itemId, since);
      const ids = again?.threadIds ?? [];
      const max = again?.max ?? probe.max;
      // Resolved or answered between the two reads: nothing to deliver after all.
      if (ids.length === 0) return { feedback: null, max, cursor: highest(max), omittedThreads: 0 };
      const plan = planDelivery(await sizeFeedback(tx, actor, item.id, since, ids), budget);
      // Left-out threads hold the cursor just below their lowest selection number, so the next
      // wait from it delivers each of them: with `since`, their lowest feedback above the cursor;
      // without, their latest feedback (and, since every delivered thread's latest feedback is
      // below it, a wait from it does not bring the delivered ones back for what they had).
      const cursor =
        plan.leftOut.length > 0 ? Math.min(...plan.leftOut.map((t) => t.pick)) - 1 : highest(max);
      const views = (
        await loadThreadViews(
          tx,
          actor,
          rank,
          item,
          inArray(commentThreads.id, [...plan.delivered]),
          undefined,
          plan.cuts,
        )
      ).map(stripTs);
      await writeAudit(tx, {
        ...actorFields(actor),
        action: "comment.wait",
        outcome: "allowed",
        itemId: item.id,
        versionId: item.currentVersionId,
        detail: {
          threads: views.length,
          comments: views.reduce((n, t) => n + t.comments.length, 0),
          omittedThreads: plan.leftOut.length,
          omittedComments: views.reduce((n, t) => n + t.omittedComments, 0),
          cursor,
          since,
        },
      });
      return { feedback: views, max, cursor, omittedThreads: plan.leftOut.length };
    },
    { isolationLevel: "repeatable read" },
  );
}

/**
 * Blocks until the item has feedback for the caller, or the timeout passes (or `signal`
 * aborts, answered as a timeout).
 *
 * - Without `since` it is level-triggered: it returns at once if an open thread's latest
 *   non-deleted comment was not written by the caller (for an agent: not through this agent;
 *   for a person: not by them in person), so no wakeup is lost between a publish and a wait.
 *   Replying to the thread or resolving it clears that; a reply by someone else to a resolved
 *   thread reopens it, so it is pending again. An explicit reopen by someone else (no reply)
 *   also makes an open thread pending, with the view's `reopened` set, until someone replies
 *   or resolves.
 * - With `since` it returns threads that have a non-deleted comment numbered above the cursor
 *   that the caller did not write, or an unanswered reopen numbered above the cursor that the
 *   caller did not make.
 *
 * An answer is bounded: at most `maxComments` comments (WAIT_MAX_COMMENTS, deleted ones
 * included) and `maxTextChars` characters of bodies and quotes (WAIT_MAX_TEXT_CHARS), because
 * an MCP client refuses a tool result far smaller than an item's 2000 comments, and a
 * level-triggered wait would then return the same refused answer for ever. Threads are
 * selected (planDelivery) by a number: without `since` by their latest feedback number, with
 * `since` by their lowest feedback number above it; lowest first, each whole while it fits.
 * The first is always delivered, cut to its newest comments if it must be (`omittedComments`;
 * only that one thread can be cut, but for planDelivery's release-v6 tie); the first that does
 * not fit and all after it are left out
 * (`omittedThreads`), and the returned `waitCursor` is then (their lowest selection number) − 1,
 * so the next wait, with that cursor or without one, delivers them. With `since` that cursor is
 * always above `since`, so repeated waits each passing the `waitCursor` returned deliver every
 * thread and then time out; a delivered thread may come again. Comments omitted inside a cut
 * thread do not hold the cursor back: read the thread with `listThreads`. The answer lists the
 * delivered threads oldest first, as without a budget; under budget it is the whole answer
 * with both counts 0.
 *
 * Polls the database every `pollIntervalMs` with one short statement, holding no connection
 * or transaction between polls and relying on no session state (works through a
 * transaction-mode pooler and across machines). Access is re-checked on every poll: a grant
 * removed mid-wait ends it with NotFound (audited as a denied `comment.wait`). An allowed wait
 * is audited only when it returns feedback; a timeout writes nothing.
 */
export async function waitForFeedback(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  const timeoutSeconds = opts.timeoutSeconds ?? WAIT_TIMEOUT_SECONDS.default;
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < WAIT_TIMEOUT_SECONDS.min ||
    timeoutSeconds > WAIT_TIMEOUT_SECONDS.max
  ) {
    throw new InvalidError(
      `timeout_seconds must be an integer from ${WAIT_TIMEOUT_SECONDS.min} to ${WAIT_TIMEOUT_SECONDS.max}`,
    );
  }
  const since =
    opts.since === undefined || opts.since === null ? null : decodeCommentCursor(itemId, opts.since);
  const pollIntervalMs = opts.pollIntervalMs ?? WAIT_POLL_INTERVAL_MS;
  if (!(pollIntervalMs > 0)) throw new InvalidError("pollIntervalMs must be positive");
  const budget = {
    comments: opts.maxComments ?? WAIT_MAX_COMMENTS,
    chars: opts.maxTextChars ?? WAIT_MAX_TEXT_CHARS,
  };
  if (!Number.isSafeInteger(budget.comments) || budget.comments < 1) {
    throw new InvalidError("maxComments must be a positive integer");
  }
  if (!Number.isSafeInteger(budget.chars) || budget.chars < 1) {
    throw new InvalidError("maxTextChars must be a positive integer");
  }
  const clock = opts.clock ?? realWaitClock;
  const actor = await resolveActor(deps.db, principal);
  const deadline = clock.now() + timeoutSeconds * 1000;
  for (;;) {
    const r = await pollFeedback(deps, actor, itemId, since, budget);
    const waitCursor = encodeCommentCursor(itemId, r.cursor);
    if (r.feedback) {
      return { feedback: r.feedback, omittedThreads: r.omittedThreads, timedOut: false, waitCursor };
    }
    const remaining = deadline - clock.now();
    if (opts.signal?.aborted || remaining <= 0)
      return { feedback: [], omittedThreads: 0, timedOut: true, waitCursor };
    await clock.sleep(Math.min(pollIntervalMs, remaining), opts.signal);
    if (opts.signal?.aborted) return { feedback: [], omittedThreads: 0, timedOut: true, waitCursor };
  }
}

// ---- Inbound Slack thread replies ----

export interface IngestSlackReplyInput {
  orgId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  authorEmail: string;
  slackTeamId?: string;
  slackUserId: string;
  /**
   * When true (required on OIDC deployments), the sender MUST have an explicit verified
   * `(org_id, slack_team_id, slack_user_id)` binding in `slack_user_bindings`; email fallback
   * is refused so a recycled email address can never inherit a departed user's identity/grants.
   */
  requireSlackBinding?: boolean;
  /** When set (in `AUTH_MODE=oidc`), requires the bound Hub user's `oidcIssuer` to match exactly. */
  expectedOidcIssuer?: string | null;
  /** Optional domain policy enforced against the resolved Hub user's current email inside the tx. */
  isEmailAllowed?: (email: string) => boolean;
  /**
   * Optional Slack binding snapshot captured when the reply was accepted into `slack_inbound_queue`.
   * Prevents a reply accepted while bound to User A (or while unbound) from being attributed to
   * User B if an administrator reassigns the Slack member ID or the user changes email before replay.
   * `legacy_unverified` quarantines rows migrated from pre-0045 queues with unknown original attribution.
   */
  acceptedBindingMode?: "bound" | "unbound" | "legacy_unverified" | null;
  expectedBoundUserId?: string | null;
  /**
   * When set on a deferred unbound email-fallback reply (queued during a `users.info` outage after
   * verifying `user.updated < floor(messageTs)`), requires the resolved Hub user to have existed
   * at or before `deferredFallbackCreatedAt` AND to be authorized by `deferredAuthUserIds`.
   */
  deferredFallbackCreatedAt?: Date | null;
  /**
   * Admission-time commenter authorization snapshot (`['*']` for org-wide commenter+ access, or
   * exact unbound non-OIDC commenter user IDs). Required whenever `deferredFallbackCreatedAt` is
   * set so a later role promotion cannot authorize an older deferred reply.
   */
  deferredAuthUserIds?: readonly string[] | null;
  body: string;
  /** Optional inbound queue lease ownership verified inside the terminal transaction. */
  queueLease?: { id: string; leaseId: string; now?: Date };
}

export type IngestSlackReplyResult =
  | {
      status: "created";
      itemId: string;
      threadId: string;
      commentId: string;
      commentNumber: number;
      newThread: boolean;
      reopened: boolean;
    }
  | {
      status: "ignored";
      reason:
        | "empty_body"
        | "no_post"
        | "duplicate"
        | "lease_lost"
        | "outbound_echo"
        | "unknown_user"
        | "unverified_user"
        | "unbound_slack_user"
        | "slack_binding_changed"
        | "slack_attribution_unverified"
        | "domain_not_allowed"
        | "oidc_unverified"
        | "user_revoked"
        | "item_deleted"
        | "data_class";
    }
  | {
      status: "denied";
      itemId: string;
      reason: "no_access" | "insufficient_role" | "comment_limit";
    };

function trimSlackReplyBody(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const cps = Array.from(trimmed);
  if (cps.length <= MAX_COMMENT_BODY_CHARS) return trimmed;
  return `${cps.slice(0, MAX_COMMENT_BODY_CHARS - 1).join("")}…`;
}

/**
 * Turns a verified human Slack thread reply on a tracked Artifact Hub post into a real Hub
 * comment in one atomic transaction.
 *
 * Security & loop invariants:
 * - Only replies on a tracked `slack_posts` row (`org_id`, `channel_id`, `message_ts = threadTs`)
 *   whose item is live and `working` are ingested.
 * - The Slack author must map to an existing Hub user with `commenter` rank or above on the item
 *   (evaluated under the item row lock ). Refusals write a `slack.ingest` denied audit
 *   row with Slack ids only (never the reply body).
 * - Deduplicates against both `slack_inbound_messages` (idempotent across Slack retries and
 *   multi-machine delivery) and `slack_comment_messages` (belt-and-suspenders guard against any
 *   echo of an outbound bot reply).
 * - Records the `slack_inbound_messages` row in the same transaction as the `comments` row, so
 *   `SlackPosts` never sees the comment without also knowing it originated from that post.
 * - Groups replies from the same Slack post into one Hub thread (reopening it if resolved, or
 *   starting a fresh thread if none exists or the thread reached `MAX_COMMENTS_PER_THREAD`).
 */
export async function ingestSlackThreadReply(
  db: Db,
  input: IngestSlackReplyInput,
): Promise<IngestSlackReplyResult> {
  const body = trimSlackReplyBody(input.body);
  if (body === null) return { status: "ignored", reason: "empty_body" };

  const [post] = await db
    .select({
      id: slackPosts.id,
      orgId: slackPosts.orgId,
      itemId: slackPosts.itemId,
      channelId: slackPosts.channelId,
      messageTs: slackPosts.messageTs,
    })
    .from(slackPosts)
    .where(
      and(
        eq(slackPosts.orgId, input.orgId),
        eq(slackPosts.channelId, input.channelId),
        eq(slackPosts.messageTs, input.threadTs),
      ),
    );
  if (!post) return { status: "ignored", reason: "no_post" };

  return db.transaction(async (tx) => {
    // Serialize Slack identity resolution and comment creation against both OIDC sign-in/revocation
    // and concurrent Slack bind/unbind mutations using the canonical lock order
    // (`oidc-signin:<org>` then `slack-bind:<org>:<team>`).
    if (input.slackTeamId) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`slack-bind:${input.orgId}:${input.slackTeamId}`}::text, 0))`,
      );
    }
    // Serialize terminal denial receipts and comment ingestion per `(org, channel, message_ts)`
    // so concurrent deliveries produce at most one receipt/comment and one audit event.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`slack-msg:${input.orgId}:${input.channelId}:${input.messageTs}`}::text, 0))`,
    );

    // Lock the item row BEFORE locking `slack_inbound_queue FOR UPDATE` to match `deleteItem`,
    // `runRetentionPurge`, and `enqueueSlackInboundReply` (`items` -> `slack_inbound_queue`) so
    // concurrent manual deletion or retention purge can never deadlock with a leased worker.
    const [lockedItem] = await tx
      .select({ id: items.id, deletedAt: items.deletedAt })
      .from(items)
      .where(and(eq(items.orgId, input.orgId), eq(items.id, post.itemId)))
      .for("update");
    if (!lockedItem || lockedItem.deletedAt !== null) {
      return { status: "ignored", reason: "item_deleted" };
    }

    if (input.queueLease) {
      const leaseNow = input.queueLease.now ?? new Date();
      const [owned] = await tx
        .select({ id: slackInboundQueue.id })
        .from(slackInboundQueue)
        .where(
          and(
            eq(slackInboundQueue.id, input.queueLease.id),
            eq(slackInboundQueue.leaseId, input.queueLease.leaseId),
            gt(slackInboundQueue.leaseUntil, leaseNow),
          ),
        )
        .for("update");
      if (!owned) {
        return { status: "ignored", reason: "lease_lost" };
      }
    }

    const baseDetail = {
      slack_channel: input.channelId,
      slack_ts: input.messageTs,
      slack_user: input.slackUserId,
    };

    // Consult durable terminal denial receipts and already-ingested messages atomically before
    // resolving identity so redelivery to another replica can never overturn a prior attribution
    // decision or emit a second denial audit.
    const [existingReceipt] = await tx
      .select({ reason: slackInboundReceipts.reason })
      .from(slackInboundReceipts)
      .where(
        and(
          eq(slackInboundReceipts.orgId, input.orgId),
          eq(slackInboundReceipts.channelId, input.channelId),
          eq(slackInboundReceipts.messageTs, input.messageTs),
        ),
      );
    if (existingReceipt && existingReceipt.reason !== "pending_unbound") {
      return { status: "ignored", reason: "duplicate" };
    }

    const [alreadyIngested] = await tx
      .select({ id: slackInboundMessages.id })
      .from(slackInboundMessages)
      .where(
        and(
          eq(slackInboundMessages.orgId, input.orgId),
          eq(slackInboundMessages.channelId, input.channelId),
          eq(slackInboundMessages.messageTs, input.messageTs),
        ),
      );
    if (alreadyIngested) return { status: "ignored", reason: "duplicate" };

    const deleteQueuedRow = async (): Promise<void> => {
      await tx
        .delete(slackInboundQueue)
        .where(
          input.queueLease
            ? and(
                eq(slackInboundQueue.id, input.queueLease.id),
                eq(slackInboundQueue.leaseId, input.queueLease.leaseId),
              )
            : and(
                eq(slackInboundQueue.orgId, input.orgId),
                eq(slackInboundQueue.channelId, input.channelId),
                eq(slackInboundQueue.messageTs, input.messageTs),
              ),
        );
    };

    const recordTerminalReceipt = async (reason: string): Promise<boolean> => {
      const inserted = await tx
        .insert(slackInboundReceipts)
        .values({
          orgId: input.orgId,
          channelId: input.channelId,
          messageTs: input.messageTs,
          reason,
          deferredAuthUserIds: null,
        })
        .onConflictDoUpdate({
          target: [
            slackInboundReceipts.orgId,
            slackInboundReceipts.channelId,
            slackInboundReceipts.messageTs,
          ],
          set: { reason, deferredAuthUserIds: null, createdAt: sql`now()` },
          setWhere: eq(slackInboundReceipts.reason, "pending_unbound"),
        })
        .returning({ messageTs: slackInboundReceipts.messageTs });
      await deleteQueuedRow();
      return inserted.length > 0;
    };

    if (input.acceptedBindingMode === "legacy_unverified") {
      if (await recordTerminalReceipt("slack_attribution_unverified")) {
        await writeAudit(tx, {
          orgId: input.orgId,
          actorUserId: null,
          action: "slack.ingest",
          itemId: post.itemId,
          outcome: "denied",
          reason: "slack_attribution_unverified",
          detail: baseDetail,
        });
      }
      return { status: "ignored", reason: "slack_attribution_unverified" };
    }

    let user: { id: string; orgId: string } | undefined;
    if (input.slackTeamId) {
      const [bound] = await tx
        .select({
          id: users.id,
          orgId: users.orgId,
          email: users.email,
          oidcIssuer: users.oidcIssuer,
          oidcSub: users.oidcSub,
          signedInAt: users.signedInAt,
        })
        .from(slackUserBindings)
        .innerJoin(
          users,
          and(eq(users.orgId, slackUserBindings.orgId), eq(users.id, slackUserBindings.userId)),
        )
        .where(
          and(
            eq(slackUserBindings.orgId, input.orgId),
            eq(slackUserBindings.slackTeamId, input.slackTeamId),
            eq(slackUserBindings.slackUserId, input.slackUserId),
          ),
        );
      if (
        (input.acceptedBindingMode === "bound" && (!bound || bound.id !== input.expectedBoundUserId)) ||
        (input.acceptedBindingMode === "unbound" && bound !== undefined)
      ) {
        if (await recordTerminalReceipt("slack_binding_changed")) {
          await writeAudit(tx, {
            orgId: input.orgId,
            actorUserId: input.expectedBoundUserId ?? null,
            action: "slack.ingest",
            itemId: post.itemId,
            outcome: "denied",
            reason: "slack_binding_changed",
            detail: {
              ...baseDetail,
              ...(bound ? { observed_user_id: bound.id } : {}),
            },
          });
        }
        return { status: "ignored", reason: "slack_binding_changed" };
      }
      if (bound) {
        const requiredIssuer =
          typeof input.expectedOidcIssuer === "string" && input.expectedOidcIssuer.length > 0
            ? input.expectedOidcIssuer
            : null;
        if (
          (input.requireSlackBinding || requiredIssuer !== null) &&
          (bound.oidcIssuer === null ||
            bound.oidcSub === null ||
            (requiredIssuer !== null && bound.oidcIssuer !== requiredIssuer))
        ) {
          if (await recordTerminalReceipt("oidc_unverified")) {
            await writeAudit(tx, {
              orgId: input.orgId,
              actorUserId: bound.id,
              action: "slack.ingest",
              itemId: post.itemId,
              outcome: "denied",
              reason: "oidc_unverified",
              detail: baseDetail,
            });
          }
          return { status: "ignored", reason: "oidc_unverified" };
        }
        if (
          (bound.oidcIssuer !== null || input.requireSlackBinding || requiredIssuer !== null) &&
          bound.signedInAt === null
        ) {
          if (await recordTerminalReceipt("user_revoked")) {
            await writeAudit(tx, {
              orgId: input.orgId,
              actorUserId: bound.id,
              action: "slack.ingest",
              itemId: post.itemId,
              outcome: "denied",
              reason: "user_revoked",
              detail: baseDetail,
            });
          }
          return { status: "ignored", reason: "user_revoked" };
        }
        if (input.isEmailAllowed && !input.isEmailAllowed(bound.email)) {
          if (await recordTerminalReceipt("domain_not_allowed")) {
            await writeAudit(tx, {
              orgId: input.orgId,
              actorUserId: bound.id,
              action: "slack.ingest",
              itemId: post.itemId,
              outcome: "denied",
              reason: "domain_not_allowed",
              detail: baseDetail,
            });
          }
          return { status: "ignored", reason: "domain_not_allowed" };
        }
        user = { id: bound.id, orgId: bound.orgId };
      } else if (input.requireSlackBinding) {
        if (await recordTerminalReceipt("unbound_slack_user")) {
          await writeAudit(tx, {
            orgId: input.orgId,
            action: "slack.ingest",
            itemId: post.itemId,
            outcome: "denied",
            reason: "unbound_slack_user",
            detail: baseDetail,
          });
        }
        return { status: "ignored", reason: "unbound_slack_user" };
      }
    } else if (input.requireSlackBinding) {
      if (await recordTerminalReceipt("unbound_slack_user")) {
        await writeAudit(tx, {
          orgId: input.orgId,
          action: "slack.ingest",
          itemId: post.itemId,
          outcome: "denied",
          reason: "unbound_slack_user",
          detail: baseDetail,
        });
      }
      return { status: "ignored", reason: "unbound_slack_user" };
    }

    if (!user) {
      if (input.slackTeamId) {
        // A Slack member ID previously bound and then unbound/replaced can NEVER fall back to
        // email matching for another Hub account until explicitly re-enrolled.
        const [revoked] = await tx
          .select({ slackUserId: slackRevokedIdentities.slackUserId })
          .from(slackRevokedIdentities)
          .where(
            and(
              eq(slackRevokedIdentities.orgId, input.orgId),
              eq(slackRevokedIdentities.slackTeamId, input.slackTeamId),
              eq(slackRevokedIdentities.slackUserId, input.slackUserId),
            ),
          );
        if (revoked) {
          if (await recordTerminalReceipt("unbound_slack_user")) {
            await writeAudit(tx, {
              orgId: input.orgId,
              action: "slack.ingest",
              itemId: post.itemId,
              outcome: "denied",
              reason: "unbound_slack_user",
              detail: baseDetail,
            });
          }
          return { status: "ignored", reason: "unbound_slack_user" };
        }
      }
      const email = input.authorEmail.trim().toLowerCase();
      if (input.isEmailAllowed && !input.isEmailAllowed(email)) {
        if (await recordTerminalReceipt("domain_not_allowed")) {
          await writeAudit(tx, {
            orgId: input.orgId,
            action: "slack.ingest",
            itemId: post.itemId,
            outcome: "denied",
            reason: "domain_not_allowed",
            detail: baseDetail,
          });
        }
        return { status: "ignored", reason: "domain_not_allowed" };
      }
      const [byEmail] = await tx
        .select({
          id: users.id,
          orgId: users.orgId,
          oidcIssuer: users.oidcIssuer,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(and(eq(users.orgId, input.orgId), eq(users.email, email)));
      if (byEmail) {
        // Defense in depth: never resolve an OIDC-bound Hub account or ANY Hub account with a
        // Slack binding record (active or unbound/offboarded tombstone) via mutable email lookup.
        let conflict = byEmail.oidcIssuer !== null;
        if (!conflict && input.slackTeamId) {
          const [existingBinding] = await tx
            .select({ slackTeamId: slackUserBindings.slackTeamId })
            .from(slackUserBindings)
            .where(
              and(
                eq(slackUserBindings.orgId, input.orgId),
                eq(slackUserBindings.userId, byEmail.id),
                eq(slackUserBindings.slackTeamId, input.slackTeamId),
              ),
            );
          if (existingBinding) {
            conflict = true;
          }
        }
        if (conflict) {
          if (await recordTerminalReceipt("unbound_slack_user")) {
            await writeAudit(tx, {
              orgId: input.orgId,
              action: "slack.ingest",
              itemId: post.itemId,
              outcome: "denied",
              reason: "unbound_slack_user",
              detail: baseDetail,
            });
          }
          return { status: "ignored", reason: "unbound_slack_user" };
        }
        if (input.acceptedBindingMode === "unbound" && input.expectedBoundUserId !== undefined) {
          const isVerifiedDeferredFallback =
            input.expectedBoundUserId === null && input.deferredFallbackCreatedAt instanceof Date;
          if (isVerifiedDeferredFallback) {
            if (byEmail.createdAt.getTime() > (input.deferredFallbackCreatedAt as Date).getTime()) {
              if (await recordTerminalReceipt("unverified_user")) {
                await writeAudit(tx, {
                  orgId: input.orgId,
                  action: "slack.ingest",
                  itemId: post.itemId,
                  outcome: "denied",
                  reason: "unverified_user",
                  detail: baseDetail,
                });
              }
              return { status: "ignored", reason: "unverified_user" };
            }
            const admissionAuth = input.deferredAuthUserIds;
            const hadCommenterAtAdmission =
              Array.isArray(admissionAuth) && admissionAuth.includes(byEmail.id);
            if (!hadCommenterAtAdmission) {
              if (await recordTerminalReceipt("insufficient_role")) {
                await writeAudit(tx, {
                  orgId: input.orgId,
                  actorUserId: byEmail.id,
                  action: "slack.ingest",
                  itemId: post.itemId,
                  outcome: "denied",
                  reason: "insufficient_role",
                  detail: {
                    ...baseDetail,
                    admission_deferred: true,
                    required: "commenter",
                  },
                });
              }
              return { status: "denied", itemId: post.itemId, reason: "insufficient_role" };
            }
          } else if (input.expectedBoundUserId === null || byEmail.id !== input.expectedBoundUserId) {
            if (await recordTerminalReceipt("slack_binding_changed")) {
              await writeAudit(tx, {
                orgId: input.orgId,
                actorUserId: input.expectedBoundUserId ?? null,
                action: "slack.ingest",
                itemId: post.itemId,
                outcome: "denied",
                reason: "slack_binding_changed",
                detail: {
                  ...baseDetail,
                  observed_user_id: byEmail.id,
                },
              });
            }
            return { status: "ignored", reason: "slack_binding_changed" };
          }
        }
        user = { id: byEmail.id, orgId: byEmail.orgId };
      } else if (input.acceptedBindingMode === "unbound" && input.expectedBoundUserId) {
        if (await recordTerminalReceipt("slack_binding_changed")) {
          await writeAudit(tx, {
            orgId: input.orgId,
            actorUserId: input.expectedBoundUserId,
            action: "slack.ingest",
            itemId: post.itemId,
            outcome: "denied",
            reason: "slack_binding_changed",
            detail: baseDetail,
          });
        }
        return { status: "ignored", reason: "slack_binding_changed" };
      }
    }
    if (!user) {
      if (await recordTerminalReceipt("unknown_user")) {
        await writeAudit(tx, {
          orgId: input.orgId,
          action: "slack.ingest",
          itemId: post.itemId,
          outcome: "denied",
          reason: "unknown_user",
          detail: baseDetail,
        });
      }
      return { status: "ignored", reason: "unknown_user" };
    }

    const actor = await resolveActor(tx, { kind: "user", userId: user.id });

    const loaded = await loadItemWithRank(tx, actor, post.itemId, { lock: true });
    if (!loaded) return { status: "ignored", reason: "item_deleted" };
    const { item, rank } = loaded;

    // Idempotency and outbound-echo checks under the item row lock (no race between concurrent deliveries).
    const [existingInbound] = await tx
      .select({ id: slackInboundMessages.id })
      .from(slackInboundMessages)
      .where(
        and(
          eq(slackInboundMessages.orgId, input.orgId),
          eq(slackInboundMessages.channelId, input.channelId),
          eq(slackInboundMessages.messageTs, input.messageTs),
        ),
      );
    if (existingInbound) return { status: "ignored", reason: "duplicate" };

    const [existingOutbound] = await tx
      .select({ id: slackCommentMessages.id })
      .from(slackCommentMessages)
      .where(
        and(eq(slackCommentMessages.postId, post.id), eq(slackCommentMessages.messageTs, input.messageTs)),
      );
    if (existingOutbound) return { status: "ignored", reason: "outbound_echo" };

    if (item.dataClass !== "working") {
      if (await recordTerminalReceipt("data_class")) {
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "slack.ingest",
          itemId: item.id,
          outcome: "denied",
          reason: "data_class",
          detail: baseDetail,
        });
      }
      return { status: "ignored", reason: "data_class" };
    }

    if (rank <= RANK.none) {
      if (await recordTerminalReceipt("no_access")) {
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "slack.ingest",
          itemId: item.id,
          outcome: "denied",
          reason: "no_access",
          detail: baseDetail,
        });
      }
      return { status: "denied", itemId: item.id, reason: "no_access" };
    }

    if (rank < RANK.commenter) {
      if (await recordTerminalReceipt("insufficient_role")) {
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "slack.ingest",
          itemId: item.id,
          outcome: "denied",
          reason: "insufficient_role",
          detail: { ...baseDetail, role: roleFromRank(rank), required: "commenter" },
        });
      }
      return { status: "denied", itemId: item.id, reason: "insufficient_role" };
    }

    const [itemCountRow] = await tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(comments)
      .where(eq(comments.itemId, item.id));
    if ((itemCountRow?.n ?? 0) >= MAX_COMMENTS_PER_ITEM) {
      if (await recordTerminalReceipt("comment_limit")) {
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "slack.ingest",
          itemId: item.id,
          outcome: "denied",
          reason: "comment_limit",
          detail: baseDetail,
        });
      }
      return { status: "denied", itemId: item.id, reason: "comment_limit" };
    }

    // Reuse the latest Hub thread already associated with this Slack post if it still has room.
    const [prev] = await tx
      .select({ threadId: commentThreads.id })
      .from(slackInboundMessages)
      .innerJoin(comments, eq(comments.id, slackInboundMessages.commentId))
      .innerJoin(commentThreads, eq(commentThreads.id, comments.threadId))
      .where(and(eq(slackInboundMessages.postId, post.id), eq(commentThreads.itemId, item.id)))
      .orderBy(desc(slackInboundMessages.commentNumber))
      .limit(1);

    let threadId: string | null = null;
    let versionId: string | null = null;
    let newThread = false;
    let reopened = false;

    if (prev) {
      const [lockedThread] = await tx
        .select()
        .from(commentThreads)
        .where(and(eq(commentThreads.itemId, item.id), eq(commentThreads.id, prev.threadId)))
        .for("update");
      if (lockedThread) {
        const [threadCountRow] = await tx
          .select({ n: sql<number>`count(*)`.mapWith(Number) })
          .from(comments)
          .where(eq(comments.threadId, lockedThread.id));
        if ((threadCountRow?.n ?? 0) < MAX_COMMENTS_PER_THREAD) {
          threadId = lockedThread.id;
          versionId = lockedThread.versionId;
          reopened = lockedThread.resolvedAt !== null;
        }
      }
    }

    if (threadId === null) {
      if (!item.currentVersionId) return { status: "ignored", reason: "item_deleted" };
      threadId = newId("commentThread");
      versionId = item.currentVersionId;
      newThread = true;
      await tx.insert(commentThreads).values({
        id: threadId,
        orgId: item.orgId,
        itemId: item.id,
        versionId,
        quote: null,
      });
    }

    const c = await insertComment(tx, actor, item, threadId, body, !newThread);
    if (reopened) {
      await tx
        .update(commentThreads)
        .set({ resolvedAt: null, resolvedByUserId: null, resolvedByAgentId: null })
        .where(eq(commentThreads.id, threadId));
    }

    await tx.insert(slackInboundMessages).values({
      id: newId("slackInboundMessage"),
      orgId: item.orgId,
      postId: post.id,
      channelId: input.channelId,
      messageTs: input.messageTs,
      commentId: c.id,
      commentNumber: c.number,
    });
    await deleteQueuedRow();

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "comment.create",
      outcome: "allowed",
      itemId: item.id,
      versionId,
      detail: {
        threadId,
        commentId: c.id,
        number: c.number,
        newThread,
        reopened,
        source: "slack",
        slackChannel: input.channelId,
        slackTs: input.messageTs,
      },
    });

    return {
      status: "created",
      itemId: item.id,
      threadId,
      commentId: c.id,
      commentNumber: c.number,
      newThread,
      reopened,
    };
  });
}
