// Deleting bytes from object storage, outside any database transaction.
//
// Rule (shared with the Document Storage draft): no leaked bytes, no live bytes deleted,
// no transaction held across object storage. deleteItem only records purge requests in
// blob_purges inside its transaction; this module deletes the bytes after commit. Writers
// upload with no transaction open, under an upload reservation (services/uploads.ts).
//
// Nothing here depends on session state, so it works through a pooler in transaction mode
// (PgBouncer, as Fly Managed Postgres runs it), where consecutive statements of one client
// may run on different server connections. Every lock is transaction-scoped, and the claim
// that spans the storage call is a row, not a lock: a delete lease on the blob_purges row.
//
// Each purge row is handled in three steps:
// 1. A short transaction takes the key's transaction advisory lock (the same lock writers
//    take: deleteItem, and publishItem/addVersion when they reserve a key, claim the
//    reservation and insert the blob row, or release it after a failure). Under it:
//    - skip if the row is completed, or another purge holds an unexpired lease on it;
//    - delete reservations for the key older than `staleUploadMs` (an upload that has taken
//      that long is treated as dead; its phase 3 will fail with UploadExpiredError);
//    - if a blob row uses the key (re-published meanwhile): complete without deleting;
//    - else if a reservation remains: defer (row left pending, untouched), because an upload
//      to the key is in flight and its bytes are about to be referenced;
//    - else set a delete lease (a random id and an expiry PURGE_DELETE_LEASE_MS ahead) and
//      commit. From this commit until the lease is cleared or expires, a writer that takes
//      the key's lock sees the lease and does not reserve the key, so no upload can start.
// 2. No transaction, no connection: BlobStore.delete.
// 3. One statement, conditioned on the lease still being this purge's: mark the row
//    completed and write the audit event (or, if the store failed, count the attempt and
//    record the error); either way the lease is cleared and writers may reserve the key.
//
// The lease replaces the session advisory lock held on a reserved connection until
// 2026-11-21. Through a transaction-mode pooler that lock was taken by a server connection,
// not by the purge: other clients handed that connection were granted the same key's
// transaction lock at once (a lock already held by the session), and the unlock could land
// on another connection, leaving the lock held for good.
//
// The lease must outlast any delete the store can still be running: a delete that has not
// returned after PURGE_DELETE_LEASE_MS is treated as dead, as an upload is after
// `staleUploadMs`. The S3 driver gives up on a DELETE after 3 attempts of at most 15 s each.
//
// A general run (no `ids`) first turns stale reservations into pending purges, so bytes
// left by a process that died mid-upload are purged once nothing references them.
//
// A run can be stopped with `signal` (the hub aborts it on shutdown). The check is made only
// between rows (each stale key, each pending purge), never inside one: a row whose step 1
// set a delete lease still runs steps 2 and 3, so an abort never leaves a lease behind. An
// aborted run returns what it did so far, without throwing.
//
// The same file holds `purgeDeletedItemComments` and `purgeDeletedItemPageData`, the
// database-only sweeps the scheduled run also makes (rows that outlived their item; see the
// sections at the end).

import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, notInArray, type SQL, sql } from "drizzle-orm";
import { writeAudit } from "../audit.js";
import { type BlobAddress, blobKey } from "../blobstore/index.js";
import type { Executor } from "../db/client.js";
import {
  artifactFileRevisions,
  artifactFiles,
  artifactState,
  artifactStateRevisions,
  blobPurges,
  blobs,
  blobUploads,
  capabilityGrants,
  comments,
  commentThreads,
  items,
  renditions,
  versionBlobs,
} from "../db/schema.js";
import { newId } from "../ids.js";
import { type CoreDeps, lockStorageKey } from "./common.js";

/** Default age after which an upload reservation is treated as abandoned. */
export const DEFAULT_STALE_UPLOAD_MS = 30 * 60 * 1000;

/**
 * How long a purge's delete lease lasts. Writers do not reserve a key while a pending purge
 * holds an unexpired lease on it, and a lease left by a process that died mid-delete expires
 * after this long. Must exceed the longest BlobStore.delete (S3 driver: under a minute).
 */
export const PURGE_DELETE_LEASE_MS = 5 * 60 * 1000;

export interface PurgeOptions {
  /** Maximum number of pending purges to process (default 100); also caps stale keys expired. */
  limit?: number;
  /** Only process these purge ids (deleteItem passes the ones it just queued). */
  ids?: readonly string[];
  /**
   * Upload reservations older than this many milliseconds are deleted, as left by a process
   * that died mid-upload (default DEFAULT_STALE_UPLOAD_MS, 30 minutes). Must exceed the
   * longest upload, or a slow publish fails with UploadExpiredError: UPLOAD_DEADLINE_MS plus
   * one slowest S3 put (services/uploads.ts), which the default does. Tests pass 0.
   */
  staleUploadMs?: number;
  /**
   * Stops the run between rows once aborted: no further stale key is expired and no further
   * pending purge is looked at. A row already started is finished (its lease is never left
   * set). The run then returns its partial result; it does not throw.
   */
  signal?: AbortSignal;
}

export interface PurgeResult {
  /** Pending rows looked at. */
  attempted: number;
  /** Rows marked completed by this call (bytes deleted, already absent, or still referenced). */
  completed: number;
  /** Objects actually removed from the store. */
  bytesDeleted: number;
  /** Rows completed WITHOUT deleting because a blob row uses the key again (re-published). */
  stillReferenced: number;
  /** Rows left pending because the store failed; attempts and last_error were updated. */
  failed: number;
  /**
   * Rows left pending, untouched (attempts not incremented), because an upload to the key is
   * in flight (a reservation younger than `staleUploadMs`) and no blob row uses it yet.
   */
  deferred: number;
}

const MAX_ERROR_LENGTH = 1000;

/** What step 1 decided for one purge row. */
type Step1 =
  | { kind: "skip" }
  | { kind: "deferred" }
  | { kind: "failed" }
  | { kind: "completed"; done: boolean }
  | { kind: "delete"; address: BlobAddress; leaseId: string };

const staleUploadSql = (staleMs: number): SQL =>
  sql`${blobUploads.createdAt} <= now() - ${staleMs}::double precision * interval '1 millisecond'`;

/**
 * Only the purge holding this lease may record an outcome. Without a lease id (step 1, under
 * the key's lock, after checking that no unexpired lease exists) any expired lease is cleared.
 */
const holdsLease = (leaseId: string | undefined): SQL =>
  leaseId === undefined ? sql`TRUE` : sql`delete_lease_id = ${leaseId}`;

/**
 * Marks a purge row completed, clears its lease and audits it, in one statement, so all of
 * it happens or none does. Returns false if the row was already completed (or the lease is
 * no longer this purge's).
 */
async function completePurge(
  db: Executor,
  id: string,
  outcome: { deleted: boolean; stillReferenced: boolean },
  leaseId?: string,
): Promise<boolean> {
  const done = await db.execute(sql`
    WITH u AS (
      UPDATE blob_purges SET completed_at = now(), attempts = attempts + 1, last_error = NULL,
                             delete_lease_id = NULL, delete_lease_until = NULL
      WHERE id = ${id} AND completed_at IS NULL AND ${holdsLease(leaseId)}
      RETURNING org_id, sha256
    )
    INSERT INTO audit_events (id, org_id, action, outcome, detail)
    SELECT ${newId("audit")}::uuid, u.org_id, 'blob.purge', 'allowed',
           jsonb_build_object('purgeId', ${id}::text, 'sha256', u.sha256,
                              'bytesDeleted', ${outcome.deleted}::boolean,
                              'stillReferenced', ${outcome.stillReferenced}::boolean)
    FROM u
    RETURNING id`);
  return done.length > 0;
}

/** Counts a failed attempt, records the error and clears the lease, unless the lease is no longer this purge's. */
async function recordFailure(db: Executor, id: string, err: unknown, leaseId?: string): Promise<void> {
  const message = String((err as Error)?.message ?? err).slice(0, MAX_ERROR_LENGTH);
  await db.execute(sql`
    UPDATE blob_purges SET attempts = attempts + 1, last_error = ${message},
                           delete_lease_id = NULL, delete_lease_until = NULL
    WHERE id = ${id} AND completed_at IS NULL AND ${holdsLease(leaseId)}`);
}

/** Step 1 for one purge row: a short transaction under the key's lock (see the top of this file). */
function decide(deps: CoreDeps, id: string, storageKey: string, staleMs: number): Promise<Step1> {
  return deps.db.transaction(async (tx): Promise<Step1> => {
    await lockStorageKey(tx, storageKey);
    const [row] = (await tx.execute(sql`
      SELECT org_id, sha256, completed_at IS NOT NULL AS completed,
             delete_lease_until IS NOT NULL AND delete_lease_until > now() AS leased
      FROM blob_purges WHERE id = ${id}`)) as unknown as {
      org_id: string;
      sha256: string;
      completed: boolean;
      leased: boolean;
    }[];
    if (!row || row.completed) return { kind: "skip" }; // another worker finished it
    if (row.leased) return { kind: "skip" }; // another worker is deleting the bytes now

    // An upload in flight for this long is treated as dead (its phase 3 will refuse).
    await tx.delete(blobUploads).where(and(eq(blobUploads.storageKey, storageKey), staleUploadSql(staleMs)));
    const [inUse] = await tx
      .select({ one: sql<number>`1` })
      .from(blobs)
      .where(eq(blobs.storageKey, storageKey))
      .limit(1);
    if (inUse) {
      // Re-published meanwhile: complete without deleting.
      return {
        kind: "completed",
        done: await completePurge(tx, id, { deleted: false, stillReferenced: true }),
      };
    }
    // An upload to this key is in flight: its bytes are about to be referenced.
    const [reserved] = await tx
      .select({ one: sql<number>`1` })
      .from(blobUploads)
      .where(eq(blobUploads.storageKey, storageKey))
      .limit(1);
    if (reserved) return { kind: "deferred" };

    const address = { namespace: row.org_id, sha256: row.sha256 };
    if (blobKey(address) !== storageKey) {
      await recordFailure(tx, id, new Error("storage key does not match org and digest"));
      return { kind: "failed" };
    }
    const leaseId = randomUUID();
    await tx.execute(sql`
      UPDATE blob_purges SET delete_lease_id = ${leaseId},
             delete_lease_until = now() + ${PURGE_DELETE_LEASE_MS}::double precision * interval '1 millisecond'
      WHERE id = ${id}`);
    return { kind: "delete", address, leaseId };
  });
}

/**
 * Deletes the bytes for pending blob_purges rows. Idempotent and safe to run concurrently
 * with itself and with any service, on a direct connection or through a transaction-mode
 * pooler. A storage error leaves the row pending (bytes leaked, retried on the next call);
 * it never fails the whole batch. Without `ids`, first queues a purge for every key whose
 * only claim was a stale upload reservation. With `signal`, stops between rows once it is
 * aborted and returns the counts so far (see PurgeOptions.signal).
 */
export async function purgePendingBlobs(deps: CoreDeps, opts: PurgeOptions = {}): Promise<PurgeResult> {
  const result: PurgeResult = {
    attempted: 0,
    completed: 0,
    bytesDeleted: 0,
    stillReferenced: 0,
    failed: 0,
    deferred: 0,
  };
  if (opts.ids && opts.ids.length === 0) return result;
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 10_000));
  const staleMs =
    typeof opts.staleUploadMs === "number" && Number.isFinite(opts.staleUploadMs)
      ? Math.max(0, opts.staleUploadMs)
      : DEFAULT_STALE_UPLOAD_MS;
  const { signal } = opts;
  if (!opts.ids) await expireStaleUploads(deps, staleMs, limit, signal);
  if (signal?.aborted) return result;
  // Fewest attempts first, so rows that keep failing cannot starve newer purges, except that a
  // general run keeps a tenth of its slots (at least one when it has two) for rows already
  // tried, so a flood of new rows cannot postpone a retry either. Among retries, fewest
  // attempts first again, so failing rows take turns. Reserved slots that no retry takes go
  // back to the remaining rows in the first order, so a run takes up to `limit` rows whenever
  // that many are pending. No backoff (that would need a column).
  const retrySlots = opts.ids || limit < 2 ? 0 : Math.max(1, Math.floor(limit / 10));
  const pendingQuery = (where: SQL, n: number) =>
    deps.db
      .select({ id: blobPurges.id, storageKey: blobPurges.storageKey })
      .from(blobPurges)
      .where(where)
      .orderBy(blobPurges.attempts, blobPurges.requestedAt, blobPurges.id)
      .limit(n);
  const pending = await pendingQuery(
    opts.ids
      ? sql`${blobPurges.completedAt} IS NULL AND ${inArray(blobPurges.id, [...opts.ids])}`
      : sql`${blobPurges.completedAt} IS NULL`,
    limit - retrySlots,
  );
  if (retrySlots > 0) {
    const taken = pending.map((p) => p.id);
    pending.push(
      ...(await pendingQuery(
        taken.length > 0
          ? sql`${blobPurges.completedAt} IS NULL AND ${blobPurges.attempts} > 0 AND ${notInArray(blobPurges.id, taken)}`
          : sql`${blobPurges.completedAt} IS NULL AND ${blobPurges.attempts} > 0`,
        retrySlots,
      )),
    );
    if (pending.length < limit) {
      const takenNow = pending.map((p) => p.id);
      pending.push(
        ...(await pendingQuery(
          takenNow.length > 0
            ? sql`${blobPurges.completedAt} IS NULL AND ${notInArray(blobPurges.id, takenNow)}`
            : sql`${blobPurges.completedAt} IS NULL`,
          limit - pending.length,
        )),
      );
    }
  }

  for (const { id, storageKey } of pending) {
    // Between rows only: once a row is started it is finished, so no lease is left set.
    if (signal?.aborted) break;
    result.attempted++;
    const step = await decide(deps, id, storageKey, staleMs);
    if (step.kind === "skip") continue;
    if (step.kind === "deferred") {
      result.deferred++;
      continue;
    }
    if (step.kind === "failed") {
      result.failed++;
      continue;
    }
    if (step.kind === "completed") {
      if (step.done) {
        result.completed++;
        result.stillReferenced++;
      }
      continue;
    }

    // Step 2: the store, with no transaction open. The lease keeps writers off the key.
    let deleted: boolean;
    try {
      deleted = await deps.blobs.delete(step.address);
    } catch (err) {
      await recordFailure(deps.db, id, err, step.leaseId);
      result.failed++;
      continue;
    }
    // Step 3: record the outcome and clear the lease, in one statement.
    if (await completePurge(deps.db, id, { deleted, stillReferenced: false }, step.leaseId)) {
      result.completed++;
      if (deleted) result.bytesDeleted++;
    }
  }
  return result;
}

/**
 * Deletes upload reservations older than `staleMs` (a process that died between reserving
 * and recording its upload) and queues a purge for each key that no blob row uses and that
 * has no pending purge. One short transaction per key, under the key's transaction lock, so
 * this never races a writer claiming or releasing the same reservation. Stops before the next
 * key once `signal` is aborted.
 */
async function expireStaleUploads(
  deps: CoreDeps,
  staleMs: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const stale = staleUploadSql(staleMs);
  const keys = await deps.db
    .selectDistinct({ storageKey: blobUploads.storageKey })
    .from(blobUploads)
    .where(stale)
    .orderBy(blobUploads.storageKey)
    .limit(limit);
  for (const { storageKey } of keys) {
    if (signal?.aborted) return;
    await deps.db.transaction(async (tx) => {
      await lockStorageKey(tx, storageKey);
      const expired = await tx
        .delete(blobUploads)
        .where(and(eq(blobUploads.storageKey, storageKey), stale))
        .returning({ orgId: blobUploads.orgId, sha256: blobUploads.sha256 });
      const first = expired[0];
      if (!first) return; // claimed or released meanwhile
      const [inUse] = await tx
        .select({ one: sql<number>`1` })
        .from(blobs)
        .where(eq(blobs.storageKey, storageKey))
        .limit(1);
      if (inUse) return;
      const [pending] = await tx
        .select({ id: blobPurges.id })
        .from(blobPurges)
        .where(and(eq(blobPurges.storageKey, storageKey), isNull(blobPurges.completedAt)))
        .limit(1);
      if (pending) return;
      await tx
        .insert(blobPurges)
        .values({ id: newId("blobPurge"), orgId: first.orgId, sha256: first.sha256, storageKey });
    });
  }
}

// ---- Comments of deleted items ----
//
// deleteItem deletes an item's comments and threads in the transaction that tombstones it.
// Code from before Milestone 2 (release v5 and earlier) did not know those tables, so an item
// deleted by a process still running that code keeps them. They are unreachable (every read
// goes through requireItem, which does not see a deleted item), but comment text and quotes
// are content and go with the item. This sweep removes them; it needs no change to old code.
//
// - Candidates: items with `deleted_at` set that still have a thread. Every comment has a
//   thread (comments_thread_fk), so this finds every leftover comment too.
// - One short transaction per item: lock the item row FOR UPDATE and re-check that it is
//   deleted under the lock, then delete its comments, then its threads (comments reference
//   threads), and write one `comment.purge` audit row with the counts (no actor, like
//   `blob.purge`; never a body or a quote). Nothing is held between items.
// - Lock order: comment writes (startThread, replyToThread, setThreadResolved, deleteComment)
//   take the same item row lock first and refuse an item that is deleted under it, and
//   deleteItem takes it before deleting the comments; the sweep takes only that lock, then
//   rows of that one item. So a write that committed before the tombstone is swept with the
//   rest, a write that comes after it is refused, two sweeps (two processes) serialise on the
//   row and the second finds nothing, and a live item is never touched (the re-check).
// - `limit` caps the items per run (default 100); `signal` stops the run between items, and
//   the counts so far are returned without throwing.

export interface DeletedItemCommentPurgeOptions {
  /** Maximum number of deleted items to sweep per call (default 100). */
  limit?: number;
  /** Stops the sweep between items once aborted; the counts so far are returned. */
  signal?: AbortSignal;
}

export interface DeletedItemCommentPurgeResult {
  /** Deleted items whose comment rows this call removed. */
  items: number;
  threadsDeleted: number;
  commentsDeleted: number;
}

/** The one condition that keeps the sweep off live items, used for the candidates and under the lock. */
const itemIsDeleted = sql`${items.deletedAt} IS NOT NULL`;

/**
 * Deletes the comments, then the threads, of items that are deleted (deleted_at set) but still
 * have them, one short transaction per item, auditing each item as `comment.purge`. Safe to
 * run concurrently with itself, with deleteItem and with comment writes, on a direct
 * connection or through a transaction-mode pooler. See the section comment above.
 */
export async function purgeDeletedItemComments(
  deps: CoreDeps,
  opts: DeletedItemCommentPurgeOptions = {},
): Promise<DeletedItemCommentPurgeResult> {
  const result: DeletedItemCommentPurgeResult = { items: 0, threadsDeleted: 0, commentsDeleted: 0 };
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 10_000));
  const { signal } = opts;
  if (signal?.aborted) return result;
  const candidates = await deps.db
    .selectDistinct({ itemId: commentThreads.itemId })
    .from(commentThreads)
    .innerJoin(items, and(eq(items.id, commentThreads.itemId), eq(items.orgId, commentThreads.orgId)))
    .where(itemIsDeleted)
    .orderBy(commentThreads.itemId)
    .limit(limit);

  for (const { itemId } of candidates) {
    // Between items only: an item started is finished.
    if (signal?.aborted) break;
    const swept = await deps.db.transaction(async (tx) => {
      const [item] = await tx
        .select({ id: items.id, orgId: items.orgId })
        .from(items)
        .where(and(eq(items.id, itemId), itemIsDeleted))
        .for("update");
      if (!item) return null; // not deleted: never touch a live item's rows
      const removedComments = await tx
        .delete(comments)
        .where(eq(comments.itemId, item.id))
        .returning({ id: comments.id });
      const removedThreads = await tx
        .delete(commentThreads)
        .where(eq(commentThreads.itemId, item.id))
        .returning({ id: commentThreads.id });
      if (removedThreads.length === 0 && removedComments.length === 0) return null; // another sweep got here first
      const counts = { threadsDeleted: removedThreads.length, commentsDeleted: removedComments.length };
      await writeAudit(tx, {
        orgId: item.orgId,
        action: "comment.purge",
        outcome: "allowed",
        itemId: item.id,
        detail: counts,
      });
      return counts;
    });
    if (!swept) continue;
    result.items++;
    result.threadsDeleted += swept.threadsDeleted;
    result.commentsDeleted += swept.commentsDeleted;
  }
  return result;
}

// ---- Rows of a page's capabilities that outlived their item ----
//
// deleteItem deletes an item's capability approvals, its shared state and its state revision in
// its transaction. A release from before those tables deletes items without them, so the
// scheduled run sweeps what is left, as purgeDeletedItemComments does for comments: items
// whose deleted_at is set and that still have rows in one of the three tables, at most `limit` a
// run, one short transaction per item under the item row lock, audited as `artifact.purge` with
// the counts (only the tables it removed rows from).

export interface DeletedItemPageDataPurgeOptions {
  /** Maximum number of deleted items to sweep per call (default 100). */
  limit?: number;
  /** Stops the sweep between items once aborted; the counts so far are returned. */
  signal?: AbortSignal;
}

export interface DeletedItemPageDataPurgeResult {
  /** Deleted items whose rows this call removed. */
  items: number;
  capabilityGrantsDeleted: number;
  /** Keys of `artifact_state`. */
  stateKeysDeleted: number;
  /** Rows of `artifact_state_revisions` (one per item). */
  stateRevisionsDeleted: number;
  /** Rows of `artifact_files`. */
  filesDeleted: number;
  /** Rows of `artifact_file_revisions` (one per item). */
  fileRevisionsDeleted: number;
  /** Unreferenced `blobs` rows removed and queued in `blob_purges` when sweeping leftover files. */
  blobsPurged: number;
}

/**
 * Deletes the capability approvals, the state, the state revision, the stored files and the file
 * revision of items that are deleted but still have them, one short transaction per item,
 * auditing each item as `artifact.purge` (no actor). When leftover `artifact_files` rows are
 * swept, acquires sorted storage-key advisory locks, deletes any now-unreferenced `blobs` rows
 * (checking `version_blobs`, `renditions`, and `artifact_files`), and queues `blob_purges` rows
 * for `purgePendingBlobs`. Safe to run concurrently with itself and with deleteItem; it never
 * touches a live item's rows.
 */
export async function purgeDeletedItemPageData(
  deps: CoreDeps,
  opts: DeletedItemPageDataPurgeOptions = {},
): Promise<DeletedItemPageDataPurgeResult> {
  const result: DeletedItemPageDataPurgeResult = {
    items: 0,
    capabilityGrantsDeleted: 0,
    stateKeysDeleted: 0,
    stateRevisionsDeleted: 0,
    filesDeleted: 0,
    fileRevisionsDeleted: 0,
    blobsPurged: 0,
  };
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 10_000));
  const { signal } = opts;
  if (signal?.aborted) return result;
  const left = (
    table:
      | typeof capabilityGrants
      | typeof artifactState
      | typeof artifactStateRevisions
      | typeof artifactFiles
      | typeof artifactFileRevisions,
  ) =>
    deps.db
      .selectDistinct({ itemId: table.itemId })
      .from(table)
      .innerJoin(items, and(eq(items.id, table.itemId), eq(items.orgId, table.orgId)))
      .where(itemIsDeleted);
  const candidates = await left(capabilityGrants)
    .union(left(artifactState))
    .union(left(artifactStateRevisions))
    .union(left(artifactFiles))
    .union(left(artifactFileRevisions))
    .orderBy(sql`1`)
    .limit(limit);

  for (const { itemId } of candidates) {
    // Between items only: an item started is finished.
    if (signal?.aborted) break;
    const swept = await deps.db.transaction(async (tx) => {
      const [item] = await tx
        .select({ id: items.id, orgId: items.orgId })
        .from(items)
        .where(and(eq(items.id, itemId), itemIsDeleted))
        .for("update");
      if (!item) return null; // not deleted: never touch a live item's rows

      // Collect candidate blob digests from leftover artifact_files BEFORE locking storage keys
      // in sorted order (same global lock order as deleteItem: item row first, then sorted keys).
      const fileDigests = [
        ...new Set(
          (
            await tx
              .select({ sha: artifactFiles.blobSha256 })
              .from(artifactFiles)
              .where(eq(artifactFiles.itemId, item.id))
          ).map((r) => r.sha),
        ),
      ].sort();
      const keys = fileDigests.map((sha) => blobKey({ namespace: item.orgId, sha256: sha })).sort();
      for (const key of keys) await lockStorageKey(tx, key);

      const grantsGone = await tx
        .delete(capabilityGrants)
        .where(eq(capabilityGrants.itemId, item.id))
        .returning({ capability: capabilityGrants.capability });
      const keysGone = await tx
        .delete(artifactState)
        .where(eq(artifactState.itemId, item.id))
        .returning({ key: artifactState.key });
      const revisionsGone = await tx
        .delete(artifactStateRevisions)
        .where(eq(artifactStateRevisions.itemId, item.id))
        .returning({ itemId: artifactStateRevisions.itemId });
      const filesGone = await tx
        .delete(artifactFiles)
        .where(eq(artifactFiles.itemId, item.id))
        .returning({ id: artifactFiles.id });
      const fileRevisionsGone = await tx
        .delete(artifactFileRevisions)
        .where(eq(artifactFileRevisions.itemId, item.id))
        .returning({ itemId: artifactFileRevisions.itemId });

      let purgedBlobs: { sha256: string; storageKey: string }[] = [];
      if (fileDigests.length > 0) {
        purgedBlobs = await tx
          .delete(blobs)
          .where(
            and(
              eq(blobs.orgId, item.orgId),
              inArray(blobs.sha256, fileDigests),
              sql`NOT EXISTS (SELECT 1 FROM ${versionBlobs} WHERE ${versionBlobs.orgId} = ${blobs.orgId} AND ${versionBlobs.blobSha256} = ${blobs.sha256})`,
              sql`NOT EXISTS (SELECT 1 FROM ${renditions} WHERE ${renditions.orgId} = ${blobs.orgId} AND ${renditions.blobSha256} = ${blobs.sha256})`,
              sql`NOT EXISTS (SELECT 1 FROM ${artifactFiles} WHERE ${artifactFiles.orgId} = ${blobs.orgId} AND ${artifactFiles.blobSha256} = ${blobs.sha256})`,
            ),
          )
          .returning({ sha256: blobs.sha256, storageKey: blobs.storageKey });
        if (purgedBlobs.length > 0) {
          await tx.insert(blobPurges).values(
            purgedBlobs.map((p) => ({
              id: newId("blobPurge"),
              orgId: item.orgId,
              sha256: p.sha256,
              storageKey: p.storageKey,
            })),
          );
        }
      }

      const removed = {
        capabilityGrants: grantsGone.length,
        stateKeys: keysGone.length,
        stateRevisions: revisionsGone.length,
        files: filesGone.length,
        fileRevisions: fileRevisionsGone.length,
        blobsPurged: purgedBlobs.length,
      };
      if (
        removed.capabilityGrants +
          removed.stateKeys +
          removed.stateRevisions +
          removed.files +
          removed.fileRevisions ===
        0
      ) {
        return null; // another sweep got here first
      }
      const counts = Object.fromEntries(Object.entries(removed).filter(([, n]) => n > 0));
      await writeAudit(tx, {
        orgId: item.orgId,
        action: "artifact.purge",
        outcome: "allowed",
        itemId: item.id,
        detail: { counts },
      });
      return removed;
    });
    if (!swept) continue;
    result.items++;
    result.capabilityGrantsDeleted += swept.capabilityGrants;
    result.stateKeysDeleted += swept.stateKeys;
    result.stateRevisionsDeleted += swept.stateRevisions;
    result.filesDeleted += swept.files;
    result.fileRevisionsDeleted += swept.fileRevisions;
    result.blobsPurged += swept.blobsPurged;
  }
  return result;
}
