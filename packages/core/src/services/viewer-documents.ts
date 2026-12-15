// Copies of version bytes held by an external viewer service (DWS Viewer API for PDFs), as a
// cache. One provider document per item version, uploaded on first open; version bytes are
// immutable and every session the hub issues on these copies is read-only, so a copy holds
// nothing the hub does not have and can be deleted and uploaded again at any time.
//
// Rules: no transaction and no connection is held across a provider call, and
// nothing depends on session state, so this works across hub processes and through a pooler in
// transaction mode. Claims that span a provider call are rows with a lease, as for blob uploads:
//
// - Reserve: one statement inserts an `uploading` row with a lease (lease_id, lease_until),
//   guarded by the partial unique index on (version_id, provider) for live rows. The insert
//   reads the item row FOR SHARE, so it waits for a concurrent deleteItem (which holds the row
//   FOR UPDATE) and then sees the item gone. The process whose insert wins uploads; everyone
//   else waits for the row to become `ready`. A lease that expires (the uploader died) is taken
//   over by the next opener, so a crashed upload never blocks the version.
// - Upload: no transaction. First make room under the document cap (evict the least recently
//   opened copy that no session may still be using, or refuse), then read the bytes from the
//   blob store, re-check admission under `lockCap`, and upload them while renewing the lease.
// - Record: a short transaction under `lockCap` (`lockCap` -> `items FOR SHARE` -> row `FOR UPDATE`)
//   sets `ready` and the provider's id while this process still owns the row. If the lease ran out
//   during the upload and another upload/create/re-key filled the cap, the row is marked
//   `orphaned_upload` (never promoted live) and purged after commit; if the row was lost (item
//   deleted, delete requested, or lease taken over), the uploaded copy is recorded as an orphan
//   to delete and deleted at once; the purge retries it if that fails.
// - Delete (eviction, item deletion, orphans): the row is marked delete-requested (deleteItem
//   does it in its own transaction), then purgeViewerDocuments claims it with a lease, asks the
//   provider to delete the copy with no transaction open, and marks it `deleted`. A failure is
//   recorded on the row and retried by the scheduled purge (C9 pattern: record, then act).
//
// Only the provider saying "this document does not exist" counts as missing.

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { type Actor, type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, Denial, deny, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { CoreError, NotFoundError, ViewerNotAllowedError } from "../errors.js";
import { newId } from "../ids.js";
import {
  type ProviderDocument,
  type ProviderListing,
  type ViewerDocumentStore,
  ViewerProviderError,
} from "../viewerstore/types.js";
import { type CoreDeps, type ItemView, requireItem } from "./common.js";
import { type DataClass, locateVersionBlob } from "./items.js";
import { type ShareActorVerification, verifyActorCredentialTx } from "./sharing.js";

/** How long an upload or a delete may hold its row before another process may take it over. */
export const VIEWER_DOCUMENT_LEASE_MS = 3 * 60 * 1000;
/** How long an opener waits for another process's upload of the same version. */
export const VIEWER_DOCUMENT_WAIT_MS = 90 * 1000;
/** Default DWS_MAX_DOCUMENTS: two below the Free plan's 10 stored documents. */
export const DEFAULT_MAX_VIEWER_DOCUMENTS = 8;
/**
 * Added to `protectOpenedWithinMs`: a copy stays protected this much longer than a session
 * lasts. It covers clock skew between the database and the provider, the time between touching
 * the row and the provider issuing the session, and the viewer's renewal when a session runs out
 * (the Web SDK waits up to 30 seconds for a new token, and the renewal opens the same copy again).
 */
export const VIEWER_SESSION_PROTECT_MARGIN_MS = 2 * 60 * 1000;
/**
 * How long a version whose bytes the provider refused (an upload failing as `rejected`) is not
 * uploaded again. Version bytes are immutable, so the answer is unlikely to change, but the
 * provider might start accepting the file; each attempt may cost a metered upload.
 */
export const VIEWER_UPLOAD_REJECTED_RETRY_MS = 24 * 60 * 60 * 1000;

export interface ViewerDocumentOptions {
  store: ViewerDocumentStore;
  /** At most this many copies are stored at the provider (counting uploads in flight). */
  maxDocuments: number;
  /**
   * A `ready` copy opened within this many ms (plus VIEWER_SESSION_PROTECT_MARGIN_MS) is never
   * evicted: a session issued on it may still be in use, and deleting the copy under an open
   * viewer breaks it (DWS answers "Document not found" within a second). The hub passes its
   * session lifetime. When only such copies could make room, the upload is refused (`quota`)
   * instead. 0 turns the protection off (a provider whose copies outlive no session; tests).
   */
  protectOpenedWithinMs: number;
  leaseMs?: number;
  waitMs?: number;
  /** Poll interval while waiting for another upload. Default 250 ms. */
  pollMs?: number;
  /** One line per upload and per eviction. Default console.log. */
  log?: (line: string) => void;
  /** Default VIEWER_UPLOAD_REJECTED_RETRY_MS. */
  rejectedRetryMs?: number;
}

export interface OpenViewerDocumentOptions<T> extends ViewerDocumentOptions {
  /** Runs after the access check, before anything else. Throw to refuse (nothing is audited). */
  accept?: (item: ItemView) => void;
  /**
   * Runs once the item's data class is allowed, before anything is reserved or sent. Throw to
   * refuse (nothing is audited): for a provider-wide refusal that must not hide a class denial.
   */
  allowed?: (item: ItemView) => void;
  /**
   * The data classes whose bytes this provider may receive. Checked after the access check and
   * `accept`, before anything is reserved or uploaded: an item of another class is refused with
   * ViewerNotAllowedError and a denied `item.open` (reason `viewer_data_class`), and the
   * provider is never called. Required, so that no caller copies a class to a provider by
   * leaving it out. A function chooses the list from the access-checked item (its kind).
   */
  dataClasses: readonly DataClass[] | ((item: ItemView) => readonly DataClass[]);
  /** Creates what the browser receives for the provider's document (a session). */
  session: (externalId: string, item: ItemView) => Promise<T>;
  /**
   * The media type the provider is told, from the access-checked item (its kind). Default: the
   * canonical media type for the item's kind (from `locateVersionBlob`, never the shared blob row).
   */
  uploadMediaType?: (item: ItemView) => string;
  /** Extra audit detail describing what was delivered. Must not contain a token. */
  auditDetail?: (result: T) => Record<string, unknown>;
  /**
   * The browser could not load the copy last time: before the session, ask the provider whether
   * the copy still exists (one listing, every page of it). Only when the provider's complete listing does not
   * have it is the row marked missing and the version uploaded again; when it has it, the session
   * is made as usual; a listing error or a partial listing is an error, never "missing". Runs
   * after the access check and `accept`, and the open is audited as usual. Skipped when this call
   * has just uploaded the copy.
   */
  recheck?: boolean;
  /** Optional live browser session / OIDC verification enforced before and after provider session creation. */
  actorVerification?: ShareActorVerification;
}

export interface OpenedViewerDocument<T> {
  item: ItemView;
  versionId: string;
  /** The viewer_documents row id (not the provider's id). */
  viewerDocumentId: string;
  /** True when this call uploaded the bytes. */
  uploaded: boolean;
  /** With `recheck`: what the provider's listing said about the copy (null: no check was made). */
  recheck: "present" | "missing" | null;
  result: T;
}

interface Located {
  item: ItemView;
  orgId: string;
  versionId: string;
  sha256: string;
  size: number;
  mediaType: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msInterval = (ms: number) => sql`${ms}::double precision * interval '1 millisecond'`;
const uploadsByStore = new WeakMap<ViewerDocumentStore, number>();

/**
 * Opens a version in an external viewer: requires viewer or higher (refusals audited as
 * `item.open`, the standard 404 for no access), then `accept`, then the item's data class
 * against `dataClasses` (a refusal is a denied `item.open`), then makes sure the provider
 * holds a copy of the version (uploading it on first open), then checks access again
 * (accessRefusal), then `session`, then access once more. Only when the
 * session exists is the allowed `item.open` row written, with the provider in its detail.
 * If the provider says its copy no longer exists, the row is marked deleted and the version is
 * uploaded again, once.
 */
export async function openViewerDocument<T>(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  opts: OpenViewerDocumentOptions<T>,
): Promise<OpenedViewerDocument<T>> {
  const actor = await resolveActor(deps.db, principal);
  const found = await runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "item.open", [], opts.actorVerification, { itemId });
    const f = await locateVersionBlob(tx, actor, "item.open", itemId, versionId, "original");
    opts.accept?.(f.item);
    const allowed = typeof opts.dataClasses === "function" ? opts.dataClasses(f.item) : opts.dataClasses;
    if (!allowed.includes(f.item.dataClass)) {
      // Nothing was delivered: a denied open, as 's cannot_render_static.
      throw deny(
        actor,
        "item.open",
        new ViewerNotAllowedError(opts.store.provider, f.item.dataClass),
        "viewer_data_class",
        {
          itemId: f.item.id,
          versionId: f.versionId,
          detail: {
            role: "original",
            sha256: f.sha256,
            viewer: opts.store.provider,
            dataClass: f.item.dataClass,
          },
        },
      );
    }
    opts.allowed?.(f.item);
    return f;
  });
  const located: Located = {
    ...found,
    orgId: found.item.orgId,
    mediaType: opts.uploadMediaType?.(found.item) ?? found.mediaType,
  };
  let recheck: "present" | "missing" | null = null;
  for (let attempt = 0; ; attempt++) {
    const doc = await ensureViewerDocument(deps, opts, located, actor);
    if (opts.recheck && recheck === null && !doc.uploaded) {
      recheck = (await providerLacks(deps.db, opts.store, doc.id, doc.externalId)) ? "missing" : "present";
      (opts.log ?? console.log)(
        `hub: viewer recheck: provider=${opts.store.provider} version=${located.versionId} document ${recheck}`,
      );
      if (recheck === "missing") continue; // the row is marked missing: the next pass uploads again
    }
    const refused = await accessRefusal(deps, actor, located.item.id, opts.actorVerification);
    if (refused) {
      // This call uploaded the copy, and its caller has lost access since (by a path that did not
      // revoke the item's copies, or a sharing change would have queued it already): the copy was
      // made for nobody who may open it, so it goes like a revoked one. Only on a refusal: a
      // failed query (thrown by accessRefusal) leaves the shared copy alone.
      if (doc.uploaded) await revokeUploadedCopy(deps, opts, doc.id);
      throw refused.auditError ?? refused.error;
    }
    let result: T;
    try {
      result = await opts.session(doc.externalId, located.item);
    } catch (err) {
      if (attempt === 0 && err instanceof ViewerProviderError && err.kind === "missing") {
        await markMissing(deps.db, doc.id, doc.externalId);
        continue;
      }
      throw err;
    }
    // Once more after the provider's session call, which takes time: a removal that
    // committed meanwhile gets no token and no allowed row, the same refusal as above, and a copy
    // this open uploaded goes like a revoked one. A removal after this check is C58's best effort:
    // its revoke deletes the copy, and the token with it.
    const late = await accessRefusal(deps, actor, located.item.id, opts.actorVerification);
    if (late) {
      if (doc.uploaded) await revokeUploadedCopy(deps, opts, doc.id);
      throw late.auditError ?? late.error;
    }
    await writeAudit(deps.db, {
      ...actorFields(actor),
      action: "item.open",
      outcome: "allowed",
      itemId: located.item.id,
      versionId: located.versionId,
      detail: {
        role: "original",
        sha256: located.sha256,
        viewer: opts.store.provider,
        uploaded: doc.uploaded,
        ...(recheck ? { recheck } : {}),
        ...(opts.auditDetail?.(result) ?? {}),
      },
    });
    return {
      item: located.item,
      versionId: located.versionId,
      viewerDocumentId: doc.id,
      uploaded: doc.uploaded,
      recheck,
      result,
    };
  }
}

/**
 * The opening check ran before the copy existed, perhaps a whole upload ago. A sharing change
 * that removed the person's access in between revoked only the copies that existed when it
 * committed (grants-tx.ts revokeViewerCopies), so a copy uploaded after it would get a session
 * token that works for its whole lifetime. Checked again here, after the copy is ready and before
 * the session: a removal that commits before this check is refused here, one that commits after
 * it finds this copy and deletes it, so the token dies within seconds either way.
 *
 * The same rule and the same refusal as the opening check (requireItem: viewer or higher; no
 * access is the standard 404, audited as a denied `item.open` with the same reason), so the
 * outcome is the one the person would have had if the removal had come first. An allowed check
 * writes nothing. Its cost is one SELECT of the item row by primary key with the access rule
 * (the opening check's query), on the pool with no transaction; a refusal adds the audit insert.
 *
 * A refusal (audited) is returned as its public error, not thrown; any other error (a failed
 * query) is thrown, so a caller can tell the two apart: only a refusal deletes a copy.
 */
async function accessRefusal(
  deps: CoreDeps,
  actor: Actor,
  itemId: string,
  actorVerification?: ShareActorVerification,
): Promise<{ error: Error; auditError: unknown } | null> {
  let denial: Denial;
  try {
    if (actorVerification) {
      await deps.db.transaction(async (tx) => {
        await verifyActorCredentialTx(tx, actor, "item.open", [], actorVerification, { itemId });
        await requireItem(tx, actor, "item.open", itemId, RANK.viewer, { lock: false });
      });
    } else {
      await requireItem(deps.db, actor, "item.open", itemId, RANK.viewer, { lock: false });
    }
    return null;
  } catch (err) {
    if (!(err instanceof Denial)) throw err;
    denial = err;
  }
  // What runAudited does with a refusal, without opening a transaction for one statement. The
  // refusal is confirmed whether or not its audit row could be written: the caller acts on it
  // (deleting a copy) and then reports the audit failure.
  try {
    await writeAudit(deps.db, denial.audit);
    return { error: denial.publicError, auditError: null };
  } catch (auditError) {
    return { error: denial.publicError, auditError };
  }
}

/** Queues one copy for deletion as access_revoked and deletes it at the provider, best effort. */
async function revokeUploadedCopy(deps: CoreDeps, opts: ViewerDocumentOptions, rowId: string): Promise<void> {
  await deps.db.execute(sql`
    UPDATE viewer_documents SET delete_requested_at = now(), delete_reason = 'access_revoked'
    WHERE id = ${rowId} AND delete_requested_at IS NULL`);
  await purgeViewerDocuments(deps, opts.store, { ids: [rowId] }).catch(() => {});
}

/**
 * The caller's access, checked again inside `tx` with the item row read FOR SHARE first. A
 * sharing change holds that row FOR UPDATE while it queues the item's copies for deletion
 * (grants-tx.ts revokeViewerCopies), so this waits for it and then sees its grants: a caller who
 * lost access is refused (the standard refusal, a denied `item.open`) before anything is
 * reserved. Lock order as the path has always used: the item row, then viewer_documents.
 */
async function requireAccessLocked(tx: Executor, actor: Actor, itemId: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM items WHERE id = ${itemId} FOR SHARE`);
  await requireItem(tx, actor, "item.open", itemId, RANK.viewer, { lock: false });
}

type Row = { id: string; state: string; external_id: string | null; leased: boolean };

/** The live row for the version and provider, as a copy the caller may use, uploading if needed. */
async function ensureViewerDocument(
  deps: CoreDeps,
  opts: ViewerDocumentOptions,
  v: Located,
  actor: Actor,
): Promise<{ id: string; externalId: string; uploaded: boolean }> {
  const { db } = deps;
  const provider = opts.store.provider;
  const leaseMs = opts.leaseMs ?? VIEWER_DOCUMENT_LEASE_MS;
  const deadline = Date.now() + (opts.waitMs ?? VIEWER_DOCUMENT_WAIT_MS);
  for (;;) {
    const [row] = (await db.execute(sql`
      SELECT id, state, external_id, lease_until IS NOT NULL AND lease_until > now() AS leased
      FROM viewer_documents
      WHERE version_id = ${v.versionId} AND provider = ${provider} AND delete_requested_at IS NULL`)) as unknown as Row[];

    if (row?.state === "ready") {
      const [touched] = (await db.execute(sql`
        UPDATE viewer_documents SET last_opened_at = now()
        WHERE id = ${row.id} AND state = 'ready' AND delete_requested_at IS NULL
        RETURNING external_id`)) as unknown as { external_id: string }[];
      if (touched) return { id: row.id, externalId: touched.external_id, uploaded: false };
      continue; // evicted or deleted between the two statements
    }

    const leaseId = randomUUID();
    let claimed: string | null = null;
    if (!row) {
      await refuseRecentlyRejected(db, opts, v);
      const id = newId("viewerDocument");
      // The reservation and the caller's access in one transaction, under the item row lock: a
      // sharing change that removed the caller's access before this is seen here, and nothing is
      // reserved or uploaded for them.
      const inserted = await runAudited(db, async (tx) => {
        await requireAccessLocked(tx, actor, v.item.id);
        return (await tx.execute(sql`
          INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, state, lease_id, lease_until)
          SELECT ${id}::uuid, items.org_id, items.id, ${v.versionId}::uuid, ${provider}, 'uploading', ${leaseId},
                 now() + ${msInterval(leaseMs)}
          FROM items WHERE items.id = ${v.item.id} AND items.deleted_at IS NULL
          FOR SHARE
          ON CONFLICT (version_id, provider) WHERE delete_requested_at IS NULL DO NOTHING
          RETURNING id`)) as unknown as { id: string }[];
      });
      if (inserted.length > 0) claimed = id;
      else if (!(await itemIsLive(db, v.item.id))) throw new NotFoundError("item");
    } else if (row.state === "uploading" && !row.leased) {
      // The uploader died or gave up: take its row over, for a caller who still has access.
      const taken = await runAudited(db, async (tx) => {
        await requireAccessLocked(tx, actor, v.item.id);
        return (await tx.execute(sql`
          UPDATE viewer_documents SET lease_id = ${leaseId}, lease_until = now() + ${msInterval(leaseMs)}
          WHERE id = ${row.id} AND state = 'uploading' AND delete_requested_at IS NULL
            AND (lease_until IS NULL OR lease_until <= now())
          RETURNING id`)) as unknown as { id: string }[];
      });
      if (taken.length > 0) claimed = row.id;
    }

    if (claimed) {
      const done = await uploadInto(deps, opts, v, claimed, leaseId, actor);
      if (done) return { id: claimed, externalId: done, uploaded: true };
      // Lost the reservation (nothing sent): look again, within the same wait bound.
      if (Date.now() > deadline) {
        throw new ViewerProviderError(
          provider,
          "upload",
          "unavailable",
          null,
          "the upload's reservation was lost and the wait ran out",
        );
      }
      continue;
    }
    if (Date.now() > deadline) {
      throw new ViewerProviderError(
        provider,
        "upload",
        "unavailable",
        null,
        "another hub process is still uploading this version",
      );
    }
    await sleep(opts.pollMs ?? 250);
  }
}

/**
 * Before a new upload of a version: if the provider refused this version's bytes within
 * `rejectedRetryMs` (a row given up as `upload_rejected`), refuse again with the same kind
 * without uploading, so that opening a file the provider cannot take does not spend an upload
 * each time. Other upload failures (`upload_failed`) are retried on the next open, as before.
 */
async function refuseRecentlyRejected(db: Executor, opts: ViewerDocumentOptions, v: Located): Promise<void> {
  const provider = opts.store.provider;
  const windowMs = Math.max(0, opts.rejectedRetryMs ?? VIEWER_UPLOAD_REJECTED_RETRY_MS);
  const [refused] = (await db.execute(sql`
    SELECT deleted_at::text AS at FROM viewer_documents
    WHERE item_id = ${v.item.id} AND version_id = ${v.versionId} AND provider = ${provider}
      AND delete_reason = 'upload_rejected' AND deleted_at > now() - ${msInterval(windowMs)}
    ORDER BY deleted_at DESC
    LIMIT 1`)) as unknown as { at: string }[];
  if (!refused) return;
  throw new ViewerProviderError(
    provider,
    "upload",
    "rejected",
    null,
    `${provider} refused this version's bytes at ${refused.at}; not uploading them again within ${Math.round(windowMs / 60_000)} minutes of that`,
  );
}

async function itemIsLive(db: Executor, itemId: string): Promise<boolean> {
  const rows = (await db.execute(
    sql`SELECT 1 FROM items WHERE id = ${itemId} AND deleted_at IS NULL`,
  )) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * Marks an uploaded document's `viewer_unknown_documents` entry as gone once a hub row names it,
 * so it does not count again once that row ends or is deleted. Stamped with `clock_timestamp()`,
 * as late in the transaction as it can be: a reconciliation reopens an entry gone before its
 * listing started, so the stamp must not be the transaction's start, which can be long before
 * its commit.
 */
export async function knownNow(tx: Executor, provider: string, externalId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE viewer_unknown_documents SET gone_at = clock_timestamp()
    WHERE provider = ${provider} AND external_id = ${externalId} AND gone_at IS NULL`);
}

/**
 * Renews an upload's lease every third of its length while `store.upload` runs, only while that
 * lease is still live and not delete-requested: a lease that ran out (a stalled uploader) is
 * never brought back outside `lockCap`, so the post-upload transaction re-admits it under the
 * cap. `stop()` ends the renewals and waits for one in flight.
 */
function keepUploadLease(db: Executor, id: string, leaseId: string, leaseMs: number) {
  let pending: Promise<void> = Promise.resolve();
  const timer = setInterval(
    () => {
      pending = pending.then(async () => {
        try {
          // Lock the row first, then evaluate the deadline on a fresh clock: an UPDATE waiting
          // on a row lock whose holder rolls back would otherwise evaluate clock_timestamp()
          // before waiting and revive an expired lease.
          await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT 1 FROM viewer_documents WHERE id = ${id} FOR UPDATE`);
            await tx.execute(sql`
              UPDATE viewer_documents SET lease_until = clock_timestamp() + ${msInterval(leaseMs)}
              WHERE id = ${id} AND lease_id = ${leaseId} AND state = 'uploading'
                AND delete_requested_at IS NULL AND lease_until > clock_timestamp()`);
          });
        } catch {
          // Tried again at the next tick; the post-upload transaction checks the lease anyway.
        }
      });
    },
    Math.max(1, Math.floor(leaseMs / 3)),
  );
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}

/**
 * Uploads the version into the reserved row. Returns the provider's id once recorded, or null
 * when the row was lost meanwhile (the caller looks again). Throws when the upload fails.
 */
async function uploadInto(
  deps: CoreDeps,
  opts: ViewerDocumentOptions,
  v: Located,
  rowId: string,
  leaseId: string,
  actor: Actor,
): Promise<string | null> {
  const { db } = deps;
  const { store } = opts;
  const log = opts.log ?? console.log;
  const leaseMs = opts.leaseMs ?? VIEWER_DOCUMENT_LEASE_MS;
  let externalId: string;
  let accessLost = false;
  let rowDeleted = false;
  try {
    await makeRoom(deps, opts);
    const bytes = await deps.blobs.get({ namespace: v.orgId, sha256: v.sha256, size: v.size });
    // (clock_timestamp, not now(): the transaction may have waited for the cap or item lock, and
    // now() is its start.)
    // Right before the bytes are sent, in one short transaction under the unified provider cap
    // lock first, then the item row lock (preserving lock order: lockCap -> items -> viewer_documents):
    // the caller's access first (a refusal is audited and nothing is sent), then the reservation,
    // still this upload's, unexpired and not queued for deletion, renewed for the call, then final
    // admission under the cap: if a live re-key or concurrent upload/create filled the cap
    // since makeRoom, give up our row right inside this transaction (freeing the slot under lockCap)
    // and refuse as quota after commit without calling store.upload. A reservation lost for another
    // reason (another person's removal queued it, or its lease ran out) sends nothing either: the
    // open looks again.
    type PreSendOutcome =
      | { kind: "admitted" }
      | { kind: "lost" }
      | { kind: "quota"; liveRekey: number; over: number };
    let preSend: PreSendOutcome;
    try {
      preSend = await runAudited(db, async (tx): Promise<PreSendOutcome> => {
        await lockCap(tx, store.provider);
        await requireAccessLocked(tx, actor, v.item.id);
        const renewed = (await tx.execute(sql`
          UPDATE viewer_documents
          SET lease_until = clock_timestamp() + ${msInterval(leaseMs)}
          WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'uploading'
            AND delete_requested_at IS NULL AND lease_until > clock_timestamp()
          RETURNING id`)) as unknown as unknown[];
        if (renewed.length === 0) return { kind: "lost" };
        const state = await admissionState(tx, store.provider, opts.maxDocuments, 0);
        if (state.over > 0) {
          await tx.execute(sql`
            UPDATE viewer_documents
            SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
                delete_requested_at = COALESCE(delete_requested_at, now()),
                delete_reason = COALESCE(delete_reason, 'upload_failed')
            WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'uploading'`);
          return { kind: "quota", liveRekey: state.liveRekey, over: state.over };
        }
        return { kind: "admitted" };
      });
    } catch (err) {
      if (err instanceof CoreError) accessLost = true;
      throw err;
    }
    if (preSend.kind === "quota") {
      rowDeleted = true;
      throw documentCapQuotaError(store.provider, opts.maxDocuments, preSend);
    }
    if (preSend.kind === "lost") {
      // Nothing sent: our row, if it is still ours, is given up (a queued one is simply done).
      await db.execute(sql`
        UPDATE viewer_documents
        SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
            delete_requested_at = COALESCE(delete_requested_at, now()),
            delete_reason = COALESCE(delete_reason, 'reservation_lost')
        WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'uploading'`);
      return null;
    }
    const n = (uploadsByStore.get(store) ?? 0) + 1;
    uploadsByStore.set(store, n);
    // Counted before the call: a failed attempt may still be metered.
    log(
      `hub: viewer document upload: provider=${store.provider} version=${v.versionId} bytes=${bytes.byteLength} (uploads by this process: ${n})`,
    );
    const lease = keepUploadLease(db, rowId, leaseId, leaseMs);
    try {
      externalId = await store.upload(bytes, v.mediaType);
    } finally {
      await lease.stop();
    }
  } catch (err) {
    // Nothing recorded: give the row up, so the next open tries again; unless the provider
    // refused the bytes themselves, which is remembered for the version (refuseRecentlyRejected),
    // or preSend already transitioned the row to deleted before throwing quota.
    if (!rowDeleted) {
      const reason = accessLost
        ? "access_revoked"
        : err instanceof ViewerProviderError && err.operation === "upload" && err.kind === "rejected"
          ? "upload_rejected"
          : "upload_failed";
      await db.execute(sql`
        UPDATE viewer_documents
        SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
            delete_requested_at = COALESCE(delete_requested_at, now()),
            delete_reason = COALESCE(delete_reason, ${reason})
        WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'uploading'`);
    }
    throw err;
  }

  // Record under the unified cap lock (strict lock order: lockCap -> items FOR SHARE ->
  // viewer_documents FOR UPDATE -> viewer_unknown_documents). If the upload's lease ran out
  // during store.upload, another upload, create, or re-key may have claimed the slot: re-admit
  // under lockCap once the row is 'ready' with external_id (counted once, never double-counted
  // with viewer_unknown_documents), and if over cap, mark it orphaned_upload so it is never
  // promoted live and purge it after commit.
  const outcome = await db.transaction(async (tx): Promise<"recorded" | "over_cap" | "lost"> => {
    await lockCap(tx, store.provider);
    const [liveItem] = (await tx.execute(sql`
      SELECT 1 FROM items WHERE id = ${v.item.id} AND deleted_at IS NULL FOR SHARE`)) as unknown as unknown[];
    if (!liveItem) return "lost";
    const [mine] = (await tx.execute(sql`
      SELECT lease_until > clock_timestamp() AS current FROM viewer_documents
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'uploading' AND delete_requested_at IS NULL
      FOR UPDATE`)) as unknown as { current: boolean }[];
    if (!mine) return "lost";
    await tx.execute(sql`
      UPDATE viewer_documents
      SET state = 'ready', external_id = ${externalId}, uploaded_at = now(), last_opened_at = now(),
          lease_id = NULL, lease_until = NULL
      WHERE id = ${rowId}`);
    if (!mine.current) {
      const state = await admissionState(tx, store.provider, opts.maxDocuments, 0);
      if (state.over > 0) {
        await tx.execute(sql`
          UPDATE viewer_documents
          SET delete_requested_at = now(), delete_reason = 'orphaned_upload'
          WHERE id = ${rowId}`);
        await knownNow(tx, store.provider, externalId);
        return "over_cap";
      }
    }
    await knownNow(tx, store.provider, externalId);
    return "recorded";
  });
  if (outcome === "recorded") return externalId;
  if (outcome === "over_cap") {
    log(
      `hub: viewer document upload abandoned: provider=${store.provider} version=${v.versionId} row=${rowId} finished after its lease ran out and the document cap (${opts.maxDocuments}) is full; its upload is deleted`,
    );
    await purgeViewerDocuments(deps, store, { ids: [rowId] }).catch(() => {});
    return null;
  }

  // Lost the row (item deleted meanwhile, delete requested, or the lease taken over): the copy is
  // an orphan. Record it and mark it known in one transaction (items FOR KEY SHARE ->
  // viewer_documents -> viewer_unknown_documents).
  const orphanId = newId("viewerDocument");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM items WHERE id = ${v.item.id} FOR KEY SHARE`);
    await tx.execute(sql`
      INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, external_id, state,
                                    uploaded_at, delete_requested_at, delete_reason)
      VALUES (${orphanId}, ${v.orgId}, ${v.item.id}, ${v.versionId}, ${store.provider}, ${externalId},
              'ready', now(), now(), 'orphaned_upload')`);
    // Our own reserved row, if a delete was requested for it: nothing of it exists at the provider.
    await tx.execute(sql`
      UPDATE viewer_documents
      SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
          delete_requested_at = COALESCE(delete_requested_at, now()),
          delete_reason = COALESCE(delete_reason, 'item_deleted')
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'uploading'
        AND (delete_requested_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM items WHERE id = ${v.item.id} AND deleted_at IS NOT NULL
        ))`);
    await knownNow(tx, store.provider, externalId);
  });
  await purgeViewerDocuments(deps, store, { ids: [orphanId] }).catch(() => {});
  return null;
}

/**
 * Takes the provider's unified document & working-copy cap lock for the rest of the transaction.
 * Always taken BEFORE any item or row lock (and AFTER `pdf_working_copies_move` in
 * `rekeyWorkingCopies`) so viewer cache uploads, working-copy creates, `makeRoom` evictions, and
 * re-key claims serialize cleanly without deadlocking.
 */
export async function lockCap(tx: Executor, provider: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`pdf_working_copies:${provider}`}, 0))`,
  );
}

/**
 * Shared hub-side quota refusal error when the document cap is full or held by a live re-key
 * (status: null distinguishes hub admission refusals from provider HTTP quota responses).
 */
export function documentCapQuotaError(
  provider: string,
  maxDocuments: number,
  state: { liveRekey: number; over: number },
): ViewerProviderError {
  return new ViewerProviderError(
    provider,
    "upload",
    "quota",
    null,
    state.liveRekey > 0
      ? `the document cap (${maxDocuments}) at ${provider} is held for a PDF working copy being moved; try again in a moment`
      : `the document cap (${maxDocuments}) at ${provider} is full (${state.over} over cap); try again in a moment`,
  );
}

/**
 * Keeps the provider at or under `maxDocuments` copies: first retries pending deletes, then
 * evicts the least recently opened `ready` copies that no session may still be using (opened
 * longer ago than `protectOpenedWithinMs` plus the margin). All admission counts, hold checks,
 * and eviction markings run inside short transactions under `lockCap` (always released before
 * any `purgeViewerDocuments` provider call, C36, C38), and the post-eviction check under
 * `lockCap` refuses as `quota` if the provider is still over cap. `uncounted`: uploads
 * the caller will make that no counted row stands for yet, default 0. `ignoreRekeyHold`: true
 * when called by `rekeyWorkingCopies` itself, so it does not blame its own live re-key lease
 * when protected cached copies fill the cap.
 */
export async function makeRoom(
  deps: CoreDeps,
  opts: Pick<ViewerDocumentOptions, "store" | "maxDocuments" | "protectOpenedWithinMs" | "log"> & {
    uncounted?: number;
    ignoreRekeyHold?: boolean;
  },
): Promise<void> {
  const { store } = opts;
  const log = opts.log ?? console.log;
  const extra = opts.uncounted ?? 0;
  const ignoreRekeyHold = opts.ignoreRekeyHold === true;
  const unknownFullError = (unknown: number) =>
    new ViewerProviderError(
      store.provider,
      "upload",
      "quota",
      null,
      `${unknown} documents stored at ${store.provider} are unknown to the hub and fill the document cap (${opts.maxDocuments}); no upload until they are deleted or the cap is raised`,
    );

  // Short transaction 1 under lockCap: check whether unknown documents alone fill the cap or
  // whether there is already room before doing any provider deletes.
  const initial = await deps.db.transaction(async (tx) => {
    await lockCap(tx, store.provider);
    return admissionState(tx, store.provider, opts.maxDocuments, extra);
  });
  // Documents the hub does not know of fill the cap by themselves (counting this upload):
  // refuse, rather than evict the hub's own copies to make room that is not there.
  if (initial.unknown + 1 > opts.maxDocuments) throw unknownFullError(initial.unknown);
  if (initial.over <= 0) return;

  // Pending deletes only: abandoned uploads do not count here, the scheduled purge retires them.
  // Runs outside any DB transaction.
  await purgeViewerDocuments(deps, store, { limit: initial.over, retire: false }).catch(() => {});

  // A copy opened within a session's lifetime may be on someone's screen: not evictable.
  const protectMs =
    opts.protectOpenedWithinMs > 0 ? opts.protectOpenedWithinMs + VIEWER_SESSION_PROTECT_MARGIN_MS : 0;
  const openedRecently =
    protectMs > 0
      ? sql`COALESCE(last_opened_at > statement_timestamp() - ${msInterval(protectMs)}, false)`
      : sql`false`;

  // Short transaction 2 under lockCap: re-check admission state, apply live-rekey and protected
  // copy checks, and mark least-recently-opened candidates for eviction.
  type EvictPlan =
    | { kind: "room" }
    | { kind: "refuse"; error: ViewerProviderError; logLine?: string }
    | { kind: "evicted"; ids: string[]; unknown: number };

  const plan = await deps.db.transaction(async (tx): Promise<EvictPlan> => {
    await lockCap(tx, store.provider);
    const state = await admissionState(tx, store.provider, opts.maxDocuments, extra);
    if (state.unknown + 1 > opts.maxDocuments) {
      return { kind: "refuse", error: unknownFullError(state.unknown) };
    }
    const excess = state.over;
    if (excess <= 0) return { kind: "room" };
    // Working copies are stored documents too, and never evicted: they count in
    // admissionState, and only cached copies below are candidates for eviction.
    const [n] = (await tx.execute(sql`
      SELECT count(*) FILTER (WHERE NOT ${openedRecently})::int AS evictable,
             count(*) FILTER (WHERE ${openedRecently})::int AS protected
      FROM viewer_documents
      WHERE provider = ${store.provider} AND state = 'ready' AND delete_requested_at IS NULL`)) as unknown as {
      evictable: number;
      protected: number;
    }[];
    const evictable = n?.evictable ?? 0;
    const recent = n?.protected ?? 0;
    // A working copy being moved has counted on the place this upload would take: its move loses
    // the copy's unsaved markup if the provider refuses it (wave-1 review). Refused
    // here, the same way, unless evictions make room. (The move's own makeRoom call passes
    // ignoreRekeyHold so it reports protected copies accurately instead of blaming itself.)
    if (!ignoreRekeyHold && state.liveRekey > 0 && evictable < excess) {
      return { kind: "refuse", error: documentCapQuotaError(store.provider, opts.maxDocuments, state) };
    }
    if (recent > 0 && evictable < excess) {
      // Evicting the few that may go would not make room: delete nothing, upload nothing.
      const minutes = Math.ceil(protectMs / 60_000);
      return {
        kind: "refuse",
        logLine: `hub: viewer document upload refused: provider=${store.provider} cap=${opts.maxDocuments} over=${excess} evictable=${evictable} opened within ${minutes} min=${recent} unknown=${state.unknown}`,
        error: new ViewerProviderError(
          store.provider,
          "upload",
          "quota",
          null,
          `the document cap (${opts.maxDocuments}) at ${store.provider} is full of copies opened in the last ${minutes} minutes, whose sessions may still be in use; no upload until one of them has gone unopened that long, or the cap is raised`,
        ),
      };
    }
    if (evictable < excess) {
      // Not enough evictable cached copies exist to make room (e.g., working copies, pending
      // deletes, or unknown documents fill the cap): delete nothing and refuse.
      return {
        kind: "refuse",
        error: new ViewerProviderError(
          store.provider,
          "upload",
          "quota",
          null,
          `the document cap (${opts.maxDocuments}) at ${store.provider} is full (${excess} over cap, ${evictable} evictable); no upload until stored documents are deleted or the cap is raised`,
        ),
      };
    }
    const evicted = (await tx.execute(sql`
      UPDATE viewer_documents SET delete_requested_at = now(), delete_reason = 'evicted'
      WHERE id IN (
        SELECT id FROM viewer_documents
        WHERE provider = ${store.provider} AND state = 'ready' AND delete_requested_at IS NULL
          AND NOT ${openedRecently}
        ORDER BY last_opened_at ASC NULLS FIRST, created_at ASC
        LIMIT ${excess}
        FOR UPDATE SKIP LOCKED)
      RETURNING id`)) as unknown as { id: string }[];
    return { kind: "evicted", ids: evicted.map((e) => e.id), unknown: state.unknown };
  });

  if (plan.kind === "room") return;
  if (plan.kind === "refuse") {
    if (plan.logLine) log(plan.logLine);
    throw plan.error;
  }

  if (plan.ids.length > 0) {
    log(
      `hub: viewer document eviction: provider=${store.provider} evicting ${plan.ids.length} least recently opened (cap ${opts.maxDocuments}, unknown documents ${plan.unknown})`,
    );
    await purgeViewerDocuments(deps, store, { ids: plan.ids }).catch(() => {});
  }

  // R23: never return silently when evicted.length === 0, fewer rows than needed were evicted
  // (e.g., a concurrent open protected a copy or another worker locked it), or purge failed to
  // delete an evicted copy at the provider. Re-check admissionState under lockCap and refuse as
  // quota if still over cap.
  const after = await deps.db.transaction(async (tx) => {
    await lockCap(tx, store.provider);
    return admissionState(tx, store.provider, opts.maxDocuments, extra);
  });
  if (after.over > 0) {
    if (!ignoreRekeyHold && after.liveRekey > 0) {
      throw documentCapQuotaError(store.provider, opts.maxDocuments, after);
    }
    throw new ViewerProviderError(
      store.provider,
      "upload",
      "quota",
      null,
      `could not make room under the document cap (${opts.maxDocuments}) at ${store.provider} (${after.over} over cap after eviction); try again in a moment`,
    );
  }
}

/** Shared filter for unknown documents still listed and not known to any hub row. */
function unknownDocumentsWhereSql(provider: string) {
  return sql`u.provider = ${provider} AND u.gone_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM viewer_documents v
                    WHERE v.provider = u.provider AND v.external_id = u.external_id AND v.deleted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM pdf_working_copies w
                    WHERE w.provider = u.provider AND w.external_id = u.external_id AND w.ended_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM pdf_working_copies w
                    WHERE w.provider = u.provider
                      AND (w.rekey_upload_external_id = u.external_id
                           OR w.rekey_successor_external_id = u.external_id))`;
}

export interface AdmissionState {
  /** Total documents counted (known rows + live re-key leases + unknown documents + extra). */
  total: number;
  /** How many documents over `maxDocuments` (`total - maxDocuments`). Zero or less: there is room. */
  over: number;
  /** Unknown documents counted in the same snapshot. */
  unknown: number;
  /** Live re-key leases counted in the same snapshot (whether or not end_requested_at IS NULL). */
  liveRekey: number;
}

/**
 * Single-snapshot admission count for `provider`: computes known viewer cache rows, working
 * copies, live re-key leases (whether or not `end_requested_at IS NULL`), recorded
 * replacements/successors without double-counting, and unknown documents in ONE SQL statement,
 * using `statement_timestamp()` for all lease-expiry checks so transactions that waited
 * on a lock never count expired leases.
 */
export async function admissionState(
  db: Executor,
  provider: string,
  maxDocuments: number,
  extra = 0,
): Promise<AdmissionState> {
  const [r] = (await db.execute(sql`
    WITH unknown AS (
      SELECT count(*)::int AS n FROM viewer_unknown_documents u
      WHERE ${unknownDocumentsWhereSql(provider)}
    ),
    counts AS (
      SELECT
        (SELECT count(*) FROM viewer_documents
         WHERE provider = ${provider}
           AND (state = 'ready' OR (state = 'uploading' AND lease_until > statement_timestamp())))::int AS viewer_docs,
        (SELECT count(*) FROM pdf_working_copies
         WHERE provider = ${provider}
           AND (state = 'ready' OR (state = 'creating' AND lease_until > statement_timestamp())))::int AS working_copies,
        -- A working copy being moved (a live re-key lease) has its replacement upload stored or on
        -- the way, not yet a row: counted whether or not end_requested_at IS NULL (R34, R48).
        (SELECT count(*) FROM pdf_working_copies
         WHERE provider = ${provider} AND state = 'ready'
           AND lease_purpose = 'rekey' AND lease_until > statement_timestamp())::int AS live_rekey,
        -- A replacement recorded on a row without a live re-key lease (0016, O4, R34, R47): exact
        -- complement of live_rekey so rekey_upload_external_id is never double-counted.
        (SELECT count(*) FROM pdf_working_copies
         WHERE provider = ${provider} AND rekey_upload_external_id IS NOT NULL
           AND NOT COALESCE(state = 'ready' AND lease_purpose = 'rekey' AND lease_until > statement_timestamp(), false))::int AS recorded_rekey,
        -- A re-key retry's successor recorded durably before the swap (0021, R46): stored beside
        -- the earlier replacement until swapped or cleaned up.
        (SELECT count(*) FROM pdf_working_copies
         WHERE provider = ${provider} AND rekey_successor_external_id IS NOT NULL
           AND rekey_successor_external_id IS DISTINCT FROM rekey_upload_external_id)::int AS successor_rekey
    )
    SELECT
      (counts.viewer_docs + counts.working_copies + counts.live_rekey + counts.recorded_rekey + counts.successor_rekey + unknown.n)::int AS total,
      unknown.n AS unknown,
      counts.live_rekey AS live_rekey
    FROM counts, unknown`)) as unknown as {
    total: number;
    unknown: number;
    live_rekey: number;
  }[];
  const total = (r?.total ?? 0) + extra;
  const unknown = r?.unknown ?? 0;
  const liveRekey = r?.live_rekey ?? 0;
  return { total, over: total - maxDocuments, unknown, liveRekey };
}

/**
 * How many documents the provider would hold over `maxDocuments`: known rows, live re-key
 * leases, and unknown documents in one snapshot, plus `extra` (uploads not yet counted).
 * Zero or less: there is room.
 */
export async function documentsOverCap(
  db: Executor,
  provider: string,
  maxDocuments: number,
  extra = 0,
): Promise<number> {
  return (await admissionState(db, provider, maxDocuments, extra)).over;
}

/**
 * Pending deletes another worker holds right now (a live lease on a row asked to go, including
 * active `'delete'` leases on ended rows' remaining re-key replacements/successors): each frees
 * a stored document when its provider call returns. Uses `statement_timestamp()`.
 */
export async function deletesInFlight(db: Executor, provider: string): Promise<number> {
  const [r] = (await db.execute(sql`
    SELECT (SELECT count(*) FROM viewer_documents
            WHERE provider = ${provider} AND state = 'ready' AND delete_requested_at IS NOT NULL
              AND deleted_at IS NULL AND lease_until > statement_timestamp())::int
         + (SELECT count(*) FROM pdf_working_copies
            WHERE provider = ${provider} AND end_requested_at IS NOT NULL
              AND lease_purpose = 'delete' AND lease_until > statement_timestamp()
              AND ((state = 'ready' AND ended_at IS NULL)
                   OR rekey_upload_external_id IS NOT NULL
                   OR rekey_successor_external_id IS NOT NULL))::int AS n`)) as unknown as { n: number }[];
  return r?.n ?? 0;
}

/** Unknown documents (reconcileViewerDocuments) still listed and still not known to a live row. */
export async function countUnknownDocuments(db: Executor, provider: string): Promise<number> {
  const [r] = (await db.execute(sql`
    SELECT count(*)::int AS n FROM viewer_unknown_documents u
    WHERE ${unknownDocumentsWhereSql(provider)}`)) as unknown as {
    n: number;
  }[];
  return r?.n ?? 0;
}

/**
 * Asks the provider's complete listing whether it still stores the copy. Not listed: the row is
 * marked missing (only if it was recorded before the listing started) and true is returned.
 * Listed: false. A listing error, or a partial listing, throws: it is never "missing".
 */
async function providerLacks(
  db: Executor,
  store: ViewerDocumentStore,
  rowId: string,
  externalId: string,
): Promise<boolean> {
  const [clock] = (await db.execute(sql`SELECT now()::text AS now`)) as unknown as { now: string }[];
  const listing = await store.list();
  if (!listing.complete) {
    throw new ViewerProviderError(
      store.provider,
      "list",
      "unavailable",
      null,
      `cannot tell whether the document exists: ${listing.reason}`,
    );
  }
  if (listing.documents.some((d) => d.id === externalId)) return false;
  await db.execute(sql`
    UPDATE viewer_documents
    SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
        delete_requested_at = COALESCE(delete_requested_at, now()),
        delete_reason = COALESCE(delete_reason, 'missing_at_provider')
    WHERE id = ${rowId} AND state = 'ready' AND external_id = ${externalId}
      AND uploaded_at < ${clock?.now as string}::timestamptz`);
  return true;
}

async function markMissing(db: Executor, rowId: string, externalId: string): Promise<void> {
  await db.execute(sql`
    UPDATE viewer_documents
    SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
        delete_requested_at = COALESCE(delete_requested_at, now()),
        delete_reason = COALESCE(delete_reason, 'missing_at_provider')
    WHERE id = ${rowId} AND state = 'ready' AND external_id = ${externalId}`);
}

export interface ViewerPurgeOptions {
  /** Only these rows (the caller just queued them). */
  ids?: readonly string[];
  /** At most this many rows (default 100). */
  limit?: number;
  /** Stops between rows once aborted, and returns what it did. */
  signal?: AbortSignal;
  /** A general run retires abandoned uploads first unless this is false. */
  retire?: boolean;
  leaseMs?: number;
}

export interface ViewerPurgeResult {
  /** Rows looked at. */
  attempted: number;
  /** Copies the provider deleted. */
  deleted: number;
  /** Rows completed without a delete: the provider had no such document, or none was recorded. */
  alreadyGone: number;
  /** Left pending because the provider failed; attempts and last_error updated. */
  failed: number;
  /** Left alone: an upload or another delete holds the row's lease. */
  skipped: number;
  /** General runs only: `uploading` rows whose lease expired, retired (marked deleted, `upload_abandoned`). */
  retired: number;
}

/**
 * Retires `uploading` rows whose uploader is gone (lease expired, no delete requested): one
 * statement, so it cannot race an opener taking the same row over (whichever statement runs
 * first wins; the other matches nothing). They hold no provider id, so nothing is deleted at
 * the provider.
 */
export async function retireAbandonedUploads(db: Executor, provider: string): Promise<number> {
  const rows = (await db.execute(sql`
    UPDATE viewer_documents
    SET state = 'deleted', deleted_at = now(), delete_requested_at = now(), delete_reason = 'upload_abandoned',
        lease_id = NULL, lease_until = NULL
    WHERE provider = ${provider} AND state = 'uploading' AND delete_requested_at IS NULL
      AND (lease_until IS NULL OR lease_until <= now())
    RETURNING id`)) as unknown as unknown[];
  return rows.length;
}

/**
 * Deletes the provider's copies of every delete-requested row (eviction, item deletion,
 * orphaned uploads). A general run (no `ids`) first retires abandoned uploads. Safe to run
 * concurrently with itself and with openers: each row is claimed with a lease first. A provider
 * failure leaves the row pending for the next run.
 */
export async function purgeViewerDocuments(
  deps: CoreDeps,
  store: ViewerDocumentStore,
  opts: ViewerPurgeOptions = {},
): Promise<ViewerPurgeResult> {
  const result: ViewerPurgeResult = {
    attempted: 0,
    deleted: 0,
    alreadyGone: 0,
    failed: 0,
    skipped: 0,
    retired: 0,
  };
  if (opts.ids && opts.ids.length === 0) return result;
  const { db } = deps;
  if (!opts.ids && opts.retire !== false) result.retired = await retireAbandonedUploads(db, store.provider);
  const leaseMs = opts.leaseMs ?? VIEWER_DOCUMENT_LEASE_MS;
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 10_000));
  const idFilter = opts.ids
    ? sql`AND id IN (${sql.join(
        opts.ids.map((i) => sql`${i}`),
        sql`, `,
      )})`
    : sql``;
  const rows = (await db.execute(sql`
    SELECT id FROM viewer_documents
    WHERE provider = ${store.provider} AND delete_requested_at IS NOT NULL AND deleted_at IS NULL ${idFilter}
    ORDER BY delete_requested_at, id
    LIMIT ${limit}`)) as unknown as { id: string }[];
  for (const { id } of rows) {
    if (opts.signal?.aborted) break;
    result.attempted++;
    const leaseId = randomUUID();
    const [claimed] = (await db.execute(sql`
      UPDATE viewer_documents SET lease_id = ${leaseId}, lease_until = now() + ${msInterval(leaseMs)}
      WHERE id = ${id} AND deleted_at IS NULL AND delete_requested_at IS NOT NULL
        AND (lease_until IS NULL OR lease_until <= now())
      RETURNING external_id`)) as unknown as { external_id: string | null }[];
    if (!claimed) {
      result.skipped++;
      continue;
    }
    const complete = () =>
      db.execute(sql`
        UPDATE viewer_documents
        SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
            delete_attempts = delete_attempts + 1, last_error = NULL
        WHERE id = ${id} AND lease_id = ${leaseId}`);
    if (claimed.external_id === null) {
      // An upload that never recorded a document (its uploader is gone).
      await complete();
      result.alreadyGone++;
      continue;
    }
    try {
      const existed = await store.delete(claimed.external_id);
      await complete();
      if (existed) result.deleted++;
      else result.alreadyGone++;
    } catch (err) {
      const message = String((err as Error)?.message ?? err).slice(0, 500);
      await db.execute(sql`
        UPDATE viewer_documents
        SET delete_attempts = delete_attempts + 1, last_error = ${message}, lease_id = NULL, lease_until = NULL
        WHERE id = ${id} AND lease_id = ${leaseId}`);
      result.failed++;
    }
  }
  return result;
}

/**
 * Marks every live copy of the item's versions for deletion, `uploading` rows included (their
 * upload then loses the row and deletes its copy as an orphan). Runs inside the caller's
 * transaction, under the item's row lock: deleteItem (`item_deleted`), or a sharing change that
 * may have taken away someone's access (`access_revoked`, grants-tx.ts). The caller deletes the
 * returned rows' copies at the provider after commit (purgeViewerDocuments).
 */
export async function requestItemViewerDocumentDeletes(
  tx: Executor,
  itemId: string,
  reason: "item_deleted" | "access_revoked",
): Promise<string[]> {
  const rows = (await tx.execute(sql`
    UPDATE viewer_documents SET delete_requested_at = now(), delete_reason = ${reason}
    WHERE item_id = ${itemId} AND delete_requested_at IS NULL
    RETURNING id`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/** Default minimum age before an unknown document may be deleted: 30 minutes. */
export const DEFAULT_UNKNOWN_DOCUMENT_MIN_AGE_MS = 30 * 60 * 1000;

// When one listing would mark many copies missing at once, a second listing must agree first.
// A copy deleted outside the hub is rare and goes one or two at a time (someone tidying the DWS
// dashboard). A listing that lacks most of the hub's copies at once is more likely a provider
// fault or a key that now names another DWS application, and acting on it costs an upload per
// copy on the next opens (Free plan: 100 uploads a month). A second listing costs one call per
// page, which is not metered as far as seen.
/** More missing copies than this, in one listing, need a second listing to agree... */
export const RECONCILE_CONFIRM_MISSING_ABOVE = 2;
/** ...when they are also more than this share of the `ready` copies the listing was checked against. */
export const RECONCILE_CONFIRM_MISSING_SHARE = 0.5;

/** What the evidence said about working copies a first complete listing lacked. */
export interface WorkingCopyMissingEvidence {
  /** Two complete listings lack these, and a direct Instant JSON read answers `missing`. */
  missing: string[];
  /** Kept: a listing lists it or could not be read whole, or the direct read succeeded or failed another way. */
  held: { externalId: string; why: string }[];
}

/** The reasons confirmWorkingCopiesMissing keeps a document for which mean it was found stored. */
export const FOUND_BY_SECOND_LISTING = "a second listing lists it";
export const FOUND_BY_DIRECT_READ = "a direct read found it";

/**
 * The evidence a working copy needs before it is ended `missing_at_provider` (amended): it
 * holds markup nobody saved, so one listing is never enough. `externalIds` are documents a first
 * complete listing lacked; `listings` are the complete listings already taken (the first, and a
 * second if the caller took one). Takes a second listing when only one was given, then reads each
 * remaining document's Instant JSON directly. Only a document both listings lack and the read
 * answers `missing` for is missing; anything else keeps it. All are reads with the API key: the
 * listing is not metered as far as seen, and the read is the one the scheduled clean check
 * already makes.
 */
export async function confirmWorkingCopiesMissing(
  store: ViewerDocumentStore,
  externalIds: readonly string[],
  listings: readonly ProviderListing[],
): Promise<WorkingCopyMissingEvidence> {
  const result: WorkingCopyMissingEvidence = { missing: [], held: [] };
  if (externalIds.length === 0) return result;
  const taken = [...listings];
  if (taken.length < 2) {
    try {
      taken.push(await store.list());
    } catch (err) {
      const why = `a second listing failed (${
        err instanceof ViewerProviderError
          ? err.message.slice(0, 300)
          : `an error (${(err as Error)?.name ?? "unknown"})`
      })`;
      for (const externalId of externalIds) result.held.push({ externalId, why });
      return result;
    }
  }
  const partial = taken.find((l) => !l.complete);
  if (partial && !partial.complete) {
    for (const externalId of externalIds) {
      result.held.push({ externalId, why: `a listing was partial (${partial.reason})` });
    }
    return result;
  }
  const listed = new Set(taken.flatMap((l) => l.documents.map((d) => d.id)));
  const instantJson = (store as { instantJson?: (id: string) => Promise<Uint8Array> }).instantJson;
  for (const externalId of externalIds) {
    if (listed.has(externalId)) {
      result.held.push({ externalId, why: FOUND_BY_SECOND_LISTING });
      continue;
    }
    if (typeof instantJson !== "function") {
      result.held.push({ externalId, why: "the provider cannot read one document directly" });
      continue;
    }
    try {
      await instantJson.call(store, externalId);
      result.held.push({ externalId, why: FOUND_BY_DIRECT_READ });
    } catch (err) {
      if (err instanceof ViewerProviderError && err.kind === "missing") result.missing.push(externalId);
      else {
        result.held.push({
          externalId,
          why: `a direct read failed (${err instanceof ViewerProviderError ? err.kind : "error"})`,
        });
      }
    }
  }
  return result;
}

export interface ViewerReconcileOptions {
  /**
   * Delete unknown documents (only when the provider account is declared dedicated to this hub:
   * the hub's DWS_ACCOUNT_DEDICATED). Default false: unknown documents are only recorded,
   * logged and counted toward the cap.
   */
  deleteUnknown?: boolean;
  /** An unknown document younger than this is never deleted. Default 30 minutes. */
  unknownMinAgeMs?: number;
  signal?: AbortSignal;
  leaseMs?: number;
  /** Default console.log. */
  log?: (line: string) => void;
  /** For the line logged when two listings agree that many copies are gone. Default `log`, else console.warn. */
  warn?: (line: string) => void;
  /** For a working copy found lost (its unsaved markup is gone). Default console.error. */
  error?: (line: string) => void;
}

export interface ViewerReconcileResult {
  /**
   * False when the provider's listing was partial, or when a second listing was needed and
   * failed: nothing was concluded or changed.
   */
  complete: boolean;
  /** Documents the provider listed (both listings together, when a second one was taken). */
  listed: number;
  /** Listed documents that no live row knows. */
  unknownIds: string[];
  /** `ready` rows whose copy the provider no longer lists, marked missing (uploaded again on the next open). */
  missing: number;
  /** Unknown documents deleted at the provider by this run. */
  unknownDeleted: number;
  /** Unknown document deletes that failed (left for the next run). */
  unknownDeleteFailed: number;
  /**
   * Whether a second listing was taken because the first lacked many copies (see
   * RECONCILE_CONFIRM_MISSING_ABOVE): `agreed` (it lacks them all too: they are marked
   * missing), `disagreed` (it lists some: only those both lack are marked), `failed` (an error
   * or a partial listing: nothing concluded), or null (not needed).
   */
  secondListing: "agreed" | "disagreed" | "failed" | null;
  /** Copies the first listing lacked that were not marked missing because of the second. */
  missingHeld: number;
  /**
   * Working copies two listings lack and a direct read finds missing (amended): their
   * end is requested as `missing_at_provider` (the purge deletes the document, or finds it gone)
   * and their unsaved markup is gone.
   */
  workingCopiesLost: number;
  /** The ids of those working copies, whose documents the purge is to delete. */
  workingCopiesLostIds: string[];
}

/**
 * Compares the provider's list of stored documents with the hub's rows. `ready` rows whose copy
 * the provider no longer lists (deleted outside the hub) are marked missing, so the next open
 * uploads again. It also records documents
 * the provider lists that no live row knows ("unknown documents": an upload whose answer was
 * lost, or another tool's document on the same account) in viewer_unknown_documents, where they
 * count toward the document cap (makeRoom). Documents no longer listed, or known by now, stop
 * counting. Unknown documents are deleted only with `deleteUnknown` (the account is the hub's
 * alone) and only when older than `unknownMinAgeMs`, by the provider's creation time (or the
 * time the hub first saw them, kept in the table, when the listing gives none), so an upload in
 * flight or another tool's fresh document is never taken for an orphan.
 *
 * A listing that would mark more than RECONCILE_CONFIRM_MISSING_ABOVE copies missing, and more
 * than RECONCILE_CONFIRM_MISSING_SHARE of the `ready` copies it is checked against, is checked
 * by a second listing in the same run: only copies both lack are marked missing; if the second
 * listing fails or is partial, the run concludes nothing (no missing rows, no unknown-document
 * bookkeeping, no deletes), because the first listing is the one in doubt. When the two
 * listings disagree, unknown documents are recorded from both and none is deleted in that run.
 * A working copy the listing lacks is ended only on more evidence (confirmWorkingCopiesMissing).
 *
 * One listing (a provider call per page), sometimes two, and one call per deleted document,
 * none inside a transaction. A partial listing concludes nothing. Every statement is idempotent
 * or guarded by a lease, so two processes may run it at once, through a transaction-mode pooler
 * too.
 */
export async function reconcileViewerDocuments(
  deps: CoreDeps,
  store: ViewerDocumentStore,
  opts: ViewerReconcileOptions = {},
): Promise<ViewerReconcileResult> {
  const { db } = deps;
  const log = opts.log ?? console.log;
  const provider = store.provider;
  const result: ViewerReconcileResult = {
    complete: false,
    listed: 0,
    unknownIds: [],
    missing: 0,
    unknownDeleted: 0,
    unknownDeleteFailed: 0,
    secondListing: null,
    missingHeld: 0,
    workingCopiesLost: 0,
    workingCopiesLostIds: [],
  };
  const warn = opts.warn ?? opts.log ?? console.warn;
  // The database clock before the listing: anything recorded after this may be missing from it.
  // Kept as text (microseconds) and passed back with a cast: exact, and no Date parameter.
  const [clock] = (await db.execute(sql`SELECT now()::text AS now`)) as unknown as { now: string }[];
  const listStartedAt = sql`${clock?.now as string}::timestamptz`;
  const listing = await store.list();
  if (!listing.complete) {
    log(`hub: viewer reconciliation skipped: provider=${provider}: ${listing.reason}; nothing concluded`);
    return result;
  }

  // Copies the provider no longer lists (deleted outside the hub): marked missing, so the next
  // open uploads again. Only rows recorded before the listing started: a copy recorded after it
  // may simply not be in it (and a second listing starts later still).
  const listedSet = new Set(listing.documents.map((d) => d.id));
  // Cached copies and working copies alike: `kind` says which table the row is in.
  const recorded = (await db.execute(sql`
    SELECT 'cache' AS kind, id, external_id, NULL::int AS saves FROM viewer_documents
    WHERE provider = ${provider} AND state = 'ready' AND deleted_at IS NULL
      AND uploaded_at < ${listStartedAt}
    UNION ALL
    SELECT 'working' AS kind, id, external_id, saves FROM pdf_working_copies
    WHERE provider = ${provider} AND state = 'ready' AND end_requested_at IS NULL
      AND ready_at < ${listStartedAt}`)) as unknown as {
    kind: "cache" | "working";
    id: string;
    external_id: string;
    /** Working copies: how many saves it had when this run read it (null for cached copies). */
    saves: number | null;
  }[];
  let missing = recorded.filter((r) => !listedSet.has(r.external_id));
  let documents = listing.documents;
  const listings: ProviderListing[] = [listing];
  if (
    missing.length > RECONCILE_CONFIRM_MISSING_ABOVE &&
    missing.length > recorded.length * RECONCILE_CONFIRM_MISSING_SHARE
  ) {
    const lacked = missing.length;
    let second: ProviderListing | null = null;
    let failure = "";
    try {
      second = await store.list();
      if (!second.complete) failure = second.reason;
    } catch (err) {
      // A provider error's message is built redacted by its driver (no key, no token); of
      // anything else only the name is logged.
      failure =
        err instanceof ViewerProviderError
          ? err.message.slice(0, 300)
          : `an error (${(err as Error)?.name ?? "unknown"})`;
    }
    if (!second?.complete) {
      result.secondListing = "failed";
      result.missingHeld = lacked;
      log(
        `hub: viewer reconciliation held: provider=${provider} the listing lacks ${lacked} of ${recorded.length} ready copies and a second listing failed (${failure}); nothing concluded`,
      );
      return result;
    }
    listings.push(second);
    const secondSet = new Set(second.documents.map((d) => d.id));
    missing = missing.filter((r) => !secondSet.has(r.external_id));
    result.secondListing = missing.length === lacked ? "agreed" : "disagreed";
    result.missingHeld = lacked - missing.length;
    const both = new Map(documents.map((d) => [d.id, d]));
    for (const d of second.documents) if (!both.has(d.id)) both.set(d.id, d);
    documents = [...both.values()];
    if (result.secondListing === "agreed") {
      // It may be real: a key changed to another DWS application, whose next opens rightly upload again.
      warn(
        `hub: viewer reconciliation warning: provider=${provider} two listings both lack ${lacked} of ${recorded.length} ready copies; marking them missing, so each uploads again on its next open`,
      );
    } else {
      log(
        `hub: viewer reconciliation: provider=${provider} the listing lacked ${lacked} of ${recorded.length} ready copies, a second listing lacks ${missing.length} of them; only those are marked missing`,
      );
    }
  }
  // A working copy the listing lacks needs a second listing (amended). When the guard above
  // took none, it is taken here, before any row is marked: a cached copy it lists is kept too,
  // and its disagreeing with the first counts 's gate on unknown documents below. Its
  // failing or being partial holds the working copies only; cached copies below the guard need
  // one listing. Its documents do not feed the unknown-document bookkeeping.
  let workingSecondDisagreed = false;
  let secondListed = new Set<string>();
  if (listings.length < 2 && missing.some((m) => m.kind === "working")) {
    try {
      const second = await store.list();
      listings.push(second);
      if (second.complete) {
        secondListed = new Set(second.documents.map((d) => d.id));
        workingSecondDisagreed = missing.some((m) => secondListed.has(m.external_id));
      }
    } catch (err) {
      const why =
        err instanceof ViewerProviderError
          ? err.message.slice(0, 300)
          : `an error (${(err as Error)?.name ?? "unknown"})`;
      listings.push({ complete: false, reason: `a second listing failed: ${why}`, documents: [] });
    }
  }
  result.complete = true;
  result.listed = documents.length;
  const listedIds = documents.map((d) => d.id);
  const missingCache = missing.filter((m) => m.kind === "cache" && !secondListed.has(m.external_id));
  const missingWorking = missing.filter((m) => m.kind === "working");
  const cacheHeld = missing.filter((m) => m.kind === "cache").length - missingCache.length;
  if (cacheHeld > 0) {
    result.missingHeld += cacheHeld;
    log(
      `hub: viewer reconciliation: provider=${provider} the listing lacked ${cacheHeld} cached ${
        cacheHeld === 1 ? "copy" : "copies"
      } a second listing lists; kept`,
    );
  }
  if (missingCache.length > 0) {
    const marked = (await db.execute(sql`
      UPDATE viewer_documents
      SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
          delete_requested_at = COALESCE(delete_requested_at, now()),
          delete_reason = COALESCE(delete_reason, 'missing_at_provider')
      WHERE provider = ${provider} AND state = 'ready' AND uploaded_at < ${listStartedAt}
        AND id IN (${sql.join(
          missingCache.map((m) => sql`${m.id}`),
          sql`, `,
        )})
      RETURNING id`)) as unknown as unknown[];
    result.missing = marked.length;
  }
  // A working copy needs more than this listing: a second one and a direct read must agree
  // (amended), however few copies look missing.
  const evidence = await confirmWorkingCopiesMissing(
    store,
    missingWorking.map((m) => m.external_id),
    listings,
  );
  for (const h of evidence.held) {
    log(
      `hub: viewer reconciliation: provider=${provider} working copy document ${h.externalId} held: the listing lacks it but ${h.why}; kept`,
    );
  }
  const confirmedWorking = missingWorking.filter((m) => evidence.missing.includes(m.external_id));
  if (confirmedWorking.length > 0) {
    // Unsaved markup is gone with the document: said loudly, and audited per item. Ended
    // by request, so the purge deletes the document if it exists after all instead of leaving
    // it stored and known to no row. Not while a save or a re-key holds it, and not if it was
    // saved or moved after this run read it: the evidence is about an older state.
    // The ends and their `working_copy.end` rows commit together, every one or none:
    // an end that loses unsaved markup is never left without the record
    // that it did. If an audit insert fails, the whole end rolls back and the next run tries
    // again. The lines that say so are written after the commit.
    const ended = await db.transaction(async (tx) => {
      const rows = (await tx.execute(sql`
        UPDATE pdf_working_copies
        SET end_requested_at = now(), end_reason = 'missing_at_provider'
        WHERE provider = ${provider} AND state = 'ready' AND end_requested_at IS NULL
          AND ready_at < ${listStartedAt} AND (lease_until IS NULL OR lease_until <= now())
          AND (id, external_id, saves) IN (${sql.join(
            confirmedWorking.map((m) => sql`(${m.id}::uuid, ${m.external_id}, ${m.saves}::int)`),
            sql`, `,
          )})
        RETURNING id, org_id, item_id, external_id, base_version_id`)) as unknown as {
        id: string;
        org_id: string;
        item_id: string;
        external_id: string;
        base_version_id: string;
      }[];
      for (const w of rows) {
        await writeAudit(tx, {
          orgId: w.org_id,
          action: "working_copy.end",
          outcome: "allowed",
          itemId: w.item_id,
          versionId: w.base_version_id,
          detail: { workingCopyId: w.id, reason: "missing_at_provider", provider, unsavedMarkupLost: true },
        });
      }
      return rows;
    });
    for (const w of ended) {
      (opts.error ?? console.error)(
        `hub: pdf working copy lost: provider=${provider} item=${w.item_id} working copy ${w.id} (document ${w.external_id}) is no longer stored at the provider; its unsaved markup is gone`,
      );
    }
    const endedIds = new Set(ended.map((w) => w.id));
    for (const m of confirmedWorking) {
      if (endedIds.has(m.id)) continue;
      log(
        `hub: viewer reconciliation: provider=${provider} working copy document ${m.external_id} held: the evidence says missing, but a save or a re-key holds it, or it was saved, moved or ended since; kept`,
      );
    }
    result.workingCopiesLost = ended.length;
    result.workingCopiesLostIds = ended.map((w) => w.id);
  }
  // two listings that disagree within one run delete nothing on the first one's word,
  // whichever check took the second (the many-missing guard, or a working copy's).
  const listingsDisagreed = result.secondListing === "disagreed" || workingSecondDisagreed;

  const known = new Set<string>();
  if (listedIds.length > 0) {
    const rows = (await db.execute(sql`
      SELECT external_id FROM viewer_documents
      WHERE provider = ${provider} AND deleted_at IS NULL AND external_id IN (${sql.join(
        listedIds.map((i) => sql`${i}`),
        sql`, `,
      )})
      UNION
      SELECT external_id FROM pdf_working_copies
      WHERE provider = ${provider} AND ended_at IS NULL AND external_id IN (${sql.join(
        listedIds.map((i) => sql`${i}`),
        sql`, `,
      )})
      UNION
      -- A re-key's replacement, recorded before its cutover (0016, O4): known, not an unknown
      -- document to count a second time beside the move's lease.
      SELECT rekey_upload_external_id FROM pdf_working_copies
      WHERE provider = ${provider} AND rekey_upload_external_id IN (${sql.join(
        listedIds.map((i) => sql`${i}`),
        sql`, `,
      )})
      UNION
      -- A re-key retry's successor, recorded durably before the swap (0021, R46).
      SELECT rekey_successor_external_id FROM pdf_working_copies
      WHERE provider = ${provider} AND rekey_successor_external_id IN (${sql.join(
        listedIds.map((i) => sql`${i}`),
        sql`, `,
      )})`)) as unknown as { external_id: string }[];
    for (const r of rows) known.add(r.external_id);
  }
  const unknown: ProviderDocument[] = documents.filter((d) => !known.has(d.id));
  result.unknownIds = unknown.map((d) => d.id);
  for (const d of unknown) {
    // Not when a working copy's row names it by now: one recorded after the known set was read is
    // not unknown (live, its delete pending, or a re-key replacement/successor), and one whose
    // document was deleted since the listing started is gone: a late create recorded, then
    // abandoned and purged. Either way the entry would count a document that is counted,
    // or deleted, until the next run.
    await db.execute(sql`
      INSERT INTO viewer_unknown_documents (provider, external_id, provider_created_at, last_seen_at)
      SELECT ${provider}, ${d.id}, ${d.createdAt ? d.createdAt.toISOString() : null}::timestamptz, ${listStartedAt}
      WHERE NOT EXISTS (SELECT 1 FROM pdf_working_copies w
                        WHERE w.provider = ${provider}
                          AND ((w.external_id = ${d.id}
                                AND (w.ended_at IS NULL OR w.ended_at >= ${listStartedAt}))
                               OR w.rekey_upload_external_id = ${d.id}
                               OR w.rekey_successor_external_id = ${d.id}))
      ON CONFLICT (provider, external_id) DO UPDATE SET
        last_seen_at = GREATEST(viewer_unknown_documents.last_seen_at, EXCLUDED.last_seen_at),
        provider_created_at = COALESCE(viewer_unknown_documents.provider_created_at, EXCLUDED.provider_created_at),
        deleted_by_hub_at = CASE WHEN viewer_unknown_documents.gone_at < EXCLUDED.last_seen_at
                                 THEN NULL ELSE viewer_unknown_documents.deleted_by_hub_at END,
        gone_at = CASE WHEN viewer_unknown_documents.gone_at < EXCLUDED.last_seen_at
                       THEN NULL ELSE viewer_unknown_documents.gone_at END`);
  }
  // Not refreshed by this listing: no longer listed, or known to a row by now.
  await db.execute(sql`
    UPDATE viewer_unknown_documents SET gone_at = now()
    WHERE provider = ${provider} AND gone_at IS NULL AND last_seen_at < ${listStartedAt}`);
  log(
    `hub: viewer reconciliation: provider=${provider} listed=${result.listed} known=${known.size} missing=${result.missing}${
      result.workingCopiesLost > 0 ? ` workingCopiesLost=${result.workingCopiesLost}` : ""
    }${
      result.secondListing ? ` secondListing=${result.secondListing} missingHeld=${result.missingHeld}` : ""
    } unknown=${unknown.length}${unknown.length > 0 ? ` (${result.unknownIds.join(",")})` : ""}`,
  );

  if (opts.deleteUnknown && listingsDisagreed) {
    // The provider gave two different answers within one run: delete nothing on its word.
    log(
      `hub: viewer reconciliation: provider=${provider} unknown documents are not deleted in this run: its two listings disagreed`,
    );
  } else if (opts.deleteUnknown) {
    const minAgeMs = Math.max(0, opts.unknownMinAgeMs ?? DEFAULT_UNKNOWN_DOCUMENT_MIN_AGE_MS);
    const leaseMs = opts.leaseMs ?? VIEWER_DOCUMENT_LEASE_MS;
    const old = (await db.execute(sql`
      SELECT external_id FROM viewer_unknown_documents
      WHERE provider = ${provider} AND gone_at IS NULL
        AND COALESCE(provider_created_at, first_seen_at) <= now() - ${msInterval(minAgeMs)}
      ORDER BY external_id`)) as unknown as { external_id: string }[];
    for (const { external_id: id } of old) {
      if (opts.signal?.aborted) break;
      const leaseId = randomUUID();
      const [claimed] = (await db.execute(sql`
        UPDATE viewer_unknown_documents u SET lease_id = ${leaseId}, lease_until = clock_timestamp() + ${msInterval(leaseMs)}
        WHERE u.provider = ${provider} AND u.external_id = ${id} AND u.gone_at IS NULL
          AND (u.lease_until IS NULL OR u.lease_until <= clock_timestamp())
          AND NOT EXISTS (SELECT 1 FROM viewer_documents v
                          WHERE v.provider = u.provider AND v.external_id = u.external_id AND v.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM pdf_working_copies w
                          WHERE w.provider = u.provider AND w.external_id = u.external_id AND w.ended_at IS NULL)
          -- Nor a re-key's replacement or successor recorded since the known set was read (C151; R49, R46):
          -- the copy is moved onto it at the cutover.
          AND NOT EXISTS (SELECT 1 FROM pdf_working_copies w
                          WHERE w.provider = u.provider
                            AND (w.rekey_upload_external_id = u.external_id
                                 OR w.rekey_successor_external_id = u.external_id))
        RETURNING u.external_id`)) as unknown as { external_id: string }[];
      if (!claimed) continue;
      try {
        await store.delete(id);
        await db.execute(sql`
          UPDATE viewer_unknown_documents
          SET gone_at = clock_timestamp(), deleted_by_hub_at = clock_timestamp(),
              delete_attempts = delete_attempts + 1, last_error = NULL, lease_id = NULL, lease_until = NULL
          WHERE provider = ${provider} AND external_id = ${id} AND lease_id = ${leaseId}`);
        result.unknownDeleted++;
        log(`hub: viewer reconciliation: provider=${provider} deleted unknown document ${id}`);
      } catch (err) {
        const message = String((err as Error)?.message ?? err).slice(0, 500);
        await db.execute(sql`
          UPDATE viewer_unknown_documents
          SET delete_attempts = delete_attempts + 1, last_error = ${message}, lease_id = NULL, lease_until = NULL
          WHERE provider = ${provider} AND external_id = ${id} AND lease_id = ${leaseId}`);
        result.unknownDeleteFailed++;
      }
    }
  }
  return result;
}

/** One line for a scheduled purge run. */
export function formatViewerPurgeRun(r: ViewerPurgeResult, elapsedMs: number): string {
  return `hub: viewer document purge run: attempted=${r.attempted} deleted=${r.deleted} alreadyGone=${r.alreadyGone} failed=${r.failed} skipped=${r.skipped} retired=${r.retired} (${elapsedMs} ms)`;
}
