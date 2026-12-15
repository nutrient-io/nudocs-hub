// Storing new bytes for publishItem and addVersion without holding a transaction across
// object storage (the rule at the top of purge.ts). Upload reservations, three phases:
//
// 1. A short transaction (inside runAudited, so refusals are audited as before) runs every
//    check of the operation, then for each distinct storage key, in sorted order, takes the
//    key's transaction advisory lock, checks that no pending purge holds an unexpired delete
//    lease on the key, and inserts a blob_uploads row. Nothing else is written. The lock
//    serialises the reservation with a purge's first step (purge.ts): that step either ran
//    before the reservation exists, and then left a lease if it went on to delete the bytes,
//    or it sees the reservation and defers. If a lease is found, the transaction rolls back
//    (nothing reserved, nothing uploaded) and phase 1 is retried with a short backoff for up
//    to PURGE_WAIT_MS, then fails with StorageBusyError; a delete normally takes milliseconds.
// 2. No transaction, no connection: BlobStore.put for each key. Before each put and after the
//    last one, the operation must still be within UPLOAD_DEADLINE_MS of the start of phase 1;
//    past it, the publish fails with UploadExpiredError and its reservations are released.
//    That deadline plus the slowest single S3 put is shorter than the purge's staleness
//    threshold, so a live upload ends (and releases) before a general purge could take its
//    reservation for a dead one.
// 3. The operation's transaction (inside runAudited): the same checks again (the item may be
//    gone or the role revoked by now), then for each key in sorted order the key lock, the
//    reservation deleted (it must still be there: only a purge that judged it stale removes
//    it, and that purge may have deleted the bytes, so a missing one is UploadExpiredError)
//    and the blob row inserted. Then the operation's own writes. While this transaction holds
//    the key lock no purge can look at the key; once it commits, the blob row protects it. No
//    lease can exist here: a purge defers while the reservation exists, and only deletes the
//    bytes of a reservation it expired, which this phase then finds missing.
//
// On any failure after phase 1 committed, releaseUploads removes the reservations and queues
// a purge for every key no blob row uses, so a failed publish leaves no orphaned bytes. A
// process that dies in phase 2 leaves a reservation; purgePendingBlobs expires it after its
// staleness threshold and purges the bytes if nothing references them. An operation with a
// signal that aborts while a put runs (a PDF markup save whose request ended) does not wait for
// the store, which takes no signal: it stops at once, and its reservations are released only
// once that put has settled, so the purge never runs before bytes still being written land.
//
// Lock order: an operation that locks an item row (addVersion) does so before any key lock,
// and key locks are always taken in sorted order (as deleteItem does). A purge's first step
// holds one key's transaction lock at a time and touches only blob_purges, blob_uploads and
// blob rows of that key. No lock and no transaction outlives a transaction, so all of this
// works through a pooler in transaction mode.

import { and, eq, isNull, sql } from "drizzle-orm";
import { runAudited } from "../audit.js";
import { blobKey, type StoredBlob, sha256Hex } from "../blobstore/index.js";
import type { Executor } from "../db/client.js";
import { blobPurges, blobs, blobUploads } from "../db/schema.js";
import { StorageBusyError, UploadExpiredError } from "../errors.js";
import { newId } from "../ids.js";
import { type CoreDeps, lockStorageKey } from "./common.js";
import { purgePendingBlobs } from "./purge.js";

/** How long phase 1 keeps retrying while a purge holds a delete lease on one of its keys. */
export const PURGE_WAIT_MS = 5_000;

/**
 * Most blobs one publish or new version stores: the original and one extra (`capabilities`
 * for HTML, `instant_json` for a PDF working copy's save). items.ts refuses more.
 */
export const MAX_BLOBS_PER_OPERATION = 2;

/**
 * Phase 2 must be done within this, counted from the start of phase 1 (so never later than
 * the reservation's created_at). 20 minutes: at least MAX_BLOBS_PER_OPERATION slowest S3 puts
 * (s3WorstCasePutMs, about 8.6 minutes each), and with one more slowest put still under the
 * purge's DEFAULT_STALE_UPLOAD_MS (30 minutes). test/uploads.test.ts checks both.
 */
export const UPLOAD_DEADLINE_MS = 20 * 60 * 1000;

/** Phase 1 found a purge deleting one of its keys; rolled back and retried by withUploads. */
class KeyBeingPurged extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sleepOrAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** One blob of a version, after validation. */
export interface BlobInput {
  role: string;
  bytes: Uint8Array;
  mediaType: string;
}

export interface BlobBinding {
  role: string;
  sha256: string;
}

interface PlannedUpload {
  orgId: string;
  sha256: string;
  key: string;
  bytes: Uint8Array;
  mediaType: string;
}

interface Reservation {
  id: string;
  upload: PlannedUpload;
}

/**
 * Digests computed before phase 1, so hashing (up to 100 MiB) does not hold its transaction
 * open. Values that are not byte arrays are skipped; the checks refuse them.
 */
export function digestsOf(values: readonly unknown[]): Map<Uint8Array, string> {
  const out = new Map<Uint8Array, string>();
  for (const v of values) if (v instanceof Uint8Array && !out.has(v)) out.set(v, sha256Hex(v));
  return out;
}

function planUploads(
  orgId: string,
  inputs: readonly BlobInput[],
  digests: Map<Uint8Array, string>,
): { bindings: BlobBinding[]; uploads: PlannedUpload[] } {
  const bindings: BlobBinding[] = [];
  const byKey = new Map<string, PlannedUpload>();
  for (const b of inputs) {
    const sha256 = digests.get(b.bytes) ?? sha256Hex(b.bytes);
    bindings.push({ role: b.role, sha256 });
    const key = blobKey({ namespace: orgId, sha256 });
    // Two roles with identical bytes share one key: one reservation, one upload, and the
    // media type of the first role (as the blob row's ON CONFLICT DO NOTHING always kept).
    if (!byKey.has(key)) byKey.set(key, { orgId, sha256, key, bytes: b.bytes, mediaType: b.mediaType });
  }
  const uploads = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { bindings, uploads };
}

export interface UploadingOperation<C, T> {
  /** The audit action, also passed to the test hooks. */
  operation: "item.publish" | "version.create" | "rendition.build" | "docx_edit.draft" | "artifact_file.add";
  /** From `digestsOf` over the raw input, before any transaction. */
  digests: Map<Uint8Array, string>;
  /**
   * Every authorisation and validation check of the operation. Runs in phase 1 (`phase = 1`)
   * and again in phase 3 (`phase = 3`). Throw a Denial to refuse (audited by runAudited) or a
   * CoreError for a malformed request. Must not write.
   *
   * `extraKeysToLock` (used in phase 3 only, ignored in phase 1) lets an operation declare
   * additional storage keys (such as a replaced DOCX draft blob) so phase 3 acquires all
   * `lockStorageKey` locks in one strictly ascending pass before claiming uploads or running
   * `commit`.
   */
  check(
    tx: Executor,
    phase: 1 | 3,
  ): Promise<{
    ctx: C;
    orgId: string;
    blobs: BlobInput[];
    extraKeysToLock?: readonly string[];
  }>;
  /** Optional final-statement check run at the end of phase 1 after storage-key locks and reservations. */
  afterReserve?: (tx: Executor) => Promise<void>;
  /** Phase 3, after the blob rows exist: the operation's writes and its result. */
  commit(tx: Executor, ctx: C, bindings: BlobBinding[]): Promise<T>;
  /**
   * Optional: called before each blob upload, after the last one (before the upload deadline is
   * checked) and as the very last step before COMMIT. Throwing stops the operation there;
   * nothing is recorded (a PDF markup save whose caller went away).
   */
  stop?(): void;
  /**
   * Optional: called once when the operation ends without recording, after phase 3's
   * transaction rolled back and before the reservations are released (which may delete bytes).
   */
  abandoned?(): Promise<void>;
  /**
   * Optional: when this aborts while a blob upload runs, the operation does not wait for the
   * store (an S3 put may retry for minutes): stop() gives the error at once, abandoned() runs at
   * once, and the reservations stay until that upload has settled, then are released as for any
   * failed operation (the bytes it wrote are purged). When it has aborted and the operation
   * fails with no upload running, the release (which deletes the bytes) runs in the background
   * too: the caller does not wait for storage.
   */
  signal?: AbortSignal;
}

/** A put the operation stopped waiting for: rejected with this, never seen by a caller. */
const STOPPED_DURING_PUT = Symbol("stopped during put");

/** The put's result, or STOPPED_DURING_PUT as soon as `signal` aborts. */
function putOrStop(put: Promise<StoredBlob>, signal: AbortSignal | undefined): Promise<StoredBlob> {
  if (!signal) return put;
  return new Promise<StoredBlob>((resolve, reject) => {
    const onAbort = () => reject(STOPPED_DURING_PUT);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    put.then(
      (ref) => {
        signal.removeEventListener("abort", onAbort);
        resolve(ref);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Releases waiting for a put that an operation stopped waiting for (see waitForSettlingUploads). */
const settlingReleases = new Set<Promise<void>>();

/**
 * Adds work that must settle before shutdown closes the pool, to the same registry: a rendition
 * store that its cancelled build left behind, with its release and its `lost` row. The
 * caller adds it before it stops tracking the work itself. Never rejects.
 */
export function settleBeforeShutdown(work: Promise<unknown>): void {
  const settled = work.then(
    () => {},
    () => {},
  );
  settlingReleases.add(settled);
  void settled.finally(() => settlingReleases.delete(settled));
}

/** Resolves once every release waiting for a stopped operation's put has run (shutdown, tests). */
export async function waitForSettlingUploads(): Promise<void> {
  while (settlingReleases.size > 0) await Promise.all([...settlingReleases]);
}

/** Runs an operation that stores new bytes, in the three phases described at the top of this file. */
export async function withUploads<C, T>(deps: CoreDeps, op: UploadingOperation<C, T>): Promise<T> {
  if (!op.signal) return runUploads(deps, op);
  // A stoppable operation (a PDF markup save) is in the settling registry before anything is
  // awaited, until it has recorded, or failed and registered its release: a shutdown that
  // reads the registry while one of its transactions still runs waits for it, instead of closing
  // the pool under it and leaving its uploads reserved until the purge expires them.
  let done = () => {};
  settleBeforeShutdown(
    new Promise<void>((resolve) => {
      done = resolve;
    }),
  );
  try {
    return await runUploads(deps, op);
  } finally {
    done();
  }
}

async function runUploads<C, T>(deps: CoreDeps, op: UploadingOperation<C, T>): Promise<T> {
  const deadline = Date.now() + UPLOAD_DEADLINE_MS;
  // Phase 1: checks and reservations, committed before any byte is sent.
  const { bindings, reservations } = await reserveUploads(deps, op);
  /** A put still running when the operation stopped waiting for it. */
  let unsettled = null as Promise<StoredBlob> | null;

  try {
    // Phase 2: object storage, with no transaction and no connection held.
    for (const { upload } of reservations) {
      op.stop?.();
      if (Date.now() > deadline) throw new UploadExpiredError();
      const put = deps.blobs.put(upload.orgId, upload.bytes, upload.mediaType);
      // Handled from the start: if the operation stops waiting for it (even before putOrStop
      // looks at it), its rejection is never unhandled while the cleanup is still to come.
      put.catch(() => {});
      const ref = await putOrStop(put, op.signal).catch((err) => {
        if (err !== STOPPED_DURING_PUT) throw err;
        unsettled = put;
        op.stop?.();
        throw op.signal?.reason ?? new Error("stopped during a blob upload");
      });
      if (ref.sha256 !== upload.sha256 || ref.size !== upload.bytes.byteLength || ref.key !== upload.key) {
        throw new Error("blob store returned a different address than computed");
      }
    }
    // The operation's own stop first, as before each put: one that stopped while the last put
    // ran says so, whether or not the upload deadline has also passed.
    op.stop?.();
    if (Date.now() > deadline) throw new UploadExpiredError();
    await deps.hooks?.afterUpload?.(op.operation);

    // Phase 3: the checks again, the reservations turned into blob rows, the operation's writes.
    return await runAudited(deps.db, async (tx) => {
      const checked = await op.check(tx, 3);
      const allKeys = [
        ...new Set([...reservations.map((r) => r.upload.key), ...(checked.extraKeysToLock ?? [])]),
      ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const key of allKeys) await lockStorageKey(tx, key);
      for (const { id, upload } of reservations) {
        const claimed = await tx
          .delete(blobUploads)
          .where(eq(blobUploads.id, id))
          .returning({ id: blobUploads.id });
        if (claimed.length === 0) throw new UploadExpiredError();
        await tx
          .insert(blobs)
          .values({
            orgId: upload.orgId,
            sha256: upload.sha256,
            size: upload.bytes.byteLength,
            mediaType: upload.mediaType,
            storageKey: upload.key,
          })
          .onConflictDoNothing();
      }
      const result = await op.commit(tx, checked.ctx, bindings);
      await deps.hooks?.beforeCommit?.(op.operation);
      op.stop?.();
      return result;
    });
  } catch (err) {
    const abandon = (op.abandoned?.() ?? Promise.resolve()).catch(() => {});
    const running = unsettled;
    if (running || op.signal?.aborted) {
      // The put may still write its bytes: the reservations keep the purge away until it has
      // settled (and until abandoned() is done, as always). Registered before anything is
      // awaited, so a shutdown that starts meanwhile waits for it. A process that dies
      // meanwhile leaves the reservations to expire into purges. An operation stopped by its
      // signal with every put settled takes the same route: its caller
      // (a stopped save) is told at once, without waiting for storage to delete the bytes.
      const settled = (running ?? Promise.resolve()).then(
        () => {},
        () => {},
      );
      const release = Promise.all([abandon, settled]).then(() => releaseUploads(deps, reservations));
      settlingReleases.add(release);
      void release.finally(() => settlingReleases.delete(release));
      await abandon;
    } else {
      await abandon;
      await releaseUploads(deps, reservations);
    }
    throw err;
  }
}

/** Phase 1, retried while a purge holds a delete lease on one of the keys. */
async function reserveUploads<C, T>(
  deps: CoreDeps,
  op: UploadingOperation<C, T>,
): Promise<{ bindings: BlobBinding[]; reservations: Reservation[] }> {
  const deadline = Date.now() + PURGE_WAIT_MS;
  const checkStopped = () => {
    op.stop?.();
    if (op.signal?.aborted) throw op.signal.reason ?? new Error("stopped while reserving blob uploads");
  };
  for (let attempt = 0; ; attempt++) {
    checkStopped();
    try {
      return await runAudited(deps.db, async (tx) => {
        checkStopped();
        const checked = await op.check(tx, 1);
        const plan = planUploads(checked.orgId, checked.blobs, op.digests);
        const reserved: Reservation[] = [];
        for (const upload of plan.uploads) {
          await lockStorageKey(tx, upload.key);
          const [leased] = await tx
            .select({ one: sql<number>`1` })
            .from(blobPurges)
            .where(
              and(
                eq(blobPurges.storageKey, upload.key),
                isNull(blobPurges.completedAt),
                sql`${blobPurges.deleteLeaseUntil} > now()`,
              ),
            )
            .limit(1);
          if (leased) throw new KeyBeingPurged();
          const id = newId("blobUpload");
          await tx
            .insert(blobUploads)
            .values({ id, orgId: upload.orgId, sha256: upload.sha256, storageKey: upload.key });
          reserved.push({ id, upload });
        }
        await op.afterReserve?.(tx);
        checkStopped();
        return { bindings: plan.bindings, reservations: reserved };
      });
    } catch (err) {
      if (!(err instanceof KeyBeingPurged)) throw err;
      checkStopped();
      if (Date.now() >= deadline) throw new StorageBusyError();
      await sleepOrAbort(Math.min(25 * 2 ** attempt, 250), op.signal);
      checkStopped();
    }
  }
}

/**
 * After a failed operation: removes its reservations and queues a purge for every key that
 * no blob row uses (unless one is already pending, which is then run instead), then runs
 * those purges. Best effort and never throws, so the caller's error is the one reported. If
 * it fails, the reservations stay and expire into purges on a later general purge run.
 *
 * A purge is queued even when the reservation was already gone: that only happens when a
 * purge expired it, and the upload may have written the bytes again after that purge ran.
 * Queuing a purge is always safe; the purge re-checks blob rows and reservations under the
 * key's lock.
 */
async function releaseUploads(deps: CoreDeps, reservations: readonly Reservation[]): Promise<void> {
  let purgeIds: string[];
  try {
    purgeIds = await deps.db.transaction(async (tx) => {
      const ids: string[] = [];
      for (const { id, upload } of reservations) {
        await lockStorageKey(tx, upload.key);
        await tx.delete(blobUploads).where(eq(blobUploads.id, id));
        const [inUse] = await tx
          .select({ one: sql<number>`1` })
          .from(blobs)
          .where(eq(blobs.storageKey, upload.key))
          .limit(1);
        if (inUse) continue;
        const [pending] = await tx
          .select({ id: blobPurges.id })
          .from(blobPurges)
          .where(and(eq(blobPurges.storageKey, upload.key), isNull(blobPurges.completedAt)))
          .limit(1);
        if (pending) {
          ids.push(pending.id);
          continue;
        }
        const purgeId = newId("blobPurge");
        await tx
          .insert(blobPurges)
          .values({ id: purgeId, orgId: upload.orgId, sha256: upload.sha256, storageKey: upload.key });
        ids.push(purgeId);
      }
      return ids;
    });
  } catch {
    return;
  }
  if (purgeIds.length === 0) return;
  try {
    await purgePendingBlobs(deps, { ids: purgeIds, limit: purgeIds.length });
  } catch {
    // Left pending; a later purgePendingBlobs run completes it.
  }
}
