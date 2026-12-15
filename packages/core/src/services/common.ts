import { and, eq, type SQL, sql } from "drizzle-orm";
import {
  type Actor,
  type EffectiveRole,
  RANK,
  roleFromRank,
  roleRankSql,
  type Scope,
  scopeCap,
  visibleItemWhere,
} from "../access.js";
import { type AuditAction, actorFields, Denial, deny, writeAudit } from "../audit.js";
import type { BlobStore } from "../blobstore/index.js";
import type { Db, Executor } from "../db/client.js";
import { items, users, versionBlobs, versions } from "../db/schema.js";
import { ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import type { ViewerDocumentStore, WorkingCopyStore } from "../viewerstore/types.js";

/** What every service needs: a database handle and a blob store. */
export interface CoreDeps {
  db: Db;
  blobs: BlobStore;
  /**
   * The external viewer store (DWS), when one is configured. deleteItem uses it to delete the
   * item's viewer copies after commit; without it they stay queued for the scheduled purge.
   */
  viewerStore?: ViewerDocumentStore | WorkingCopyStore;
  /**
   * The viewer's limits, for work done after commit that may upload (a working copy's re-key,
   * C71): DWS_MAX_DOCUMENTS and the session lifetime. Without them that work waits for the
   * scheduled maintenance, which is given its own. `rekeyWaitMs`: how long a sharing change
   * waits for its re-key (default WORKING_COPY_REKEY_REQUEST_WAIT_MS, 15 s).
   */
  viewerLimits?: { maxDocuments: number; sessionTtlMs: number; rekeyWaitMs?: number };
  /**
   * Explicit operator gate enabling the `customer` data class (ALLOW_CUSTOMER_DATA_CLASS=1).
   * Default false: `customer` publishes are refused until Security & Legal sign-off flips it.
   */
  allowCustomerDataClass?: boolean;
  /** Test seams. Never set in production code. */
  hooks?: CoreHooks;
}

export interface CoreHooks {
  /**
   * Runs as the last step inside a service's transaction, before COMMIT. Throwing here
   * rolls the transaction back; tests use it to prove what a failed commit leaves behind.
   * Currently called by: deleteItem ("item.delete"), publishItem ("item.publish"),
   * addVersion ("version.create") and a rendition build's record ("rendition.build"), for the
   * last three in their final transaction (phase 3), and a working copy's re-key, in the
   * transaction that records the move ("working_copy.rekey").
   */
  beforeCommit?(operation: string): void | Promise<void>;
  /**
   * Runs after every upload of a publishItem ("item.publish"), addVersion ("version.create")
   * or rendition build ("rendition.build") has finished and before the transaction that records them starts: the reservations are
   * committed, no transaction is open. Throwing here fails the operation as an upload failure
   * would; tests use it to hold an operation between its uploads and its final transaction.
   */
  afterUpload?(operation: string): void | Promise<void>;
  /**
   * Replaces the statement timeout of a bridge method's transaction (runBridgeMethod sets it,
   * like the lock timeout, to the time left), so a test can show the lock timeout alone.
   */
  bridgeStatementTimeoutMs?: number;
  /** As bridgeStatementTimeoutMs, for the lock timeout: a test can hold a statement past the deadline. */
  bridgeLockTimeoutMs?: number;
}

export type ItemRow = typeof items.$inferSelect;

export interface CollectionRef {
  id: string;
  name: string;
}

export interface ItemReviewSummary {
  pendingApprovalForMe: boolean;
  pendingApprovals: number;
  approvedApprovals: number;
  changesRequestedApprovals: number;
  waitingThreadsForMe: number;
}

export interface ItemView {
  id: string;
  orgId: string;
  kind: ItemRow["kind"];
  title: string;
  ownerUserId: string;
  /** The owner's email and display name. */
  owner: { email: string; name: string };
  dataClass: ItemRow["dataClass"];
  linkMode: ItemRow["linkMode"];
  linkRole: ItemRow["linkRole"];
  /** The owner's per-item interactive opt-in; meaningful for html only. */
  htmlInteractive: boolean;
  currentVersionId: string | null;
  /** The current version's number, or null while the item has no version. */
  currentVersionNumber: number | null;
  createdAt: Date;
  /** When the current version was created (the item's last content change). */
  updatedAt: Date | null;
  /** The calling principal's effective role. */
  role: EffectiveRole;
  /**
   * The item's comment thread counts, derived from the tables in the same read. Present only
   * where the caller asked for them (`getItem(..., { commentCounts: true })` or opt-in
   * `searchItemsPage(..., { includeSummary: true })`); never on default lists.
   */
  commentCounts?: { threads: number; openThreads: number };
  /** Opt-in review/approval indicators populated on Library & Dashboard summary reads. */
  reviewSummary?: ItemReviewSummary;
  /** Flat collections the item belongs to (populated on library lists, search, and item reads). */
  collections?: CollectionRef[];
  /**
   * True when the item's current version has a ready `cover` PNG rendition stored in the hub
   * (populated in a single batched query on list/search/dashboard reads).
   */
  hasCover?: boolean;
  /**
   * Set when `getItem(..., { singleReadIfNoCapabilityBlob: true })` runs: `true` if the item is
   * an HTML item whose current version has a stored `capabilities` blob (caller must read storage
   * outside a transaction and perform the final audited `getItem`), `false` when the
   * single transaction already fetched all metadata and wrote the allowed `item.get` audit row.
   */
  needsCapabilitiesRead?: boolean;
  /** Capability approvals loaded inside the single-read fast path for HTML items with no declaration blob. */
  capabilityApprovals?: string[];
}

/** Columns joined onto an `items` row for its view: owner, current version. Join with `itemOwnerJoin` and `itemCurrentVersionJoin`. */
export const itemMetaColumns = {
  ownerEmail: users.email,
  ownerName: users.displayName,
  currentVersionNumber: versions.number,
  currentVersionCreatedAt: versions.createdAt,
};

export interface ItemMeta {
  ownerEmail: string | null;
  ownerName: string | null;
  currentVersionNumber: number | null;
  currentVersionCreatedAt: Date | null;
}

/** Join conditions for `itemMetaColumns` (same organisation; the item's own current version). */
export const itemOwnerJoin = and(eq(users.orgId, items.orgId), eq(users.id, items.ownerUserId)) as SQL;
export const itemCurrentVersionJoin = and(
  eq(versions.itemId, items.id),
  eq(versions.id, items.currentVersionId),
) as SQL;

export function toItemView(row: ItemRow, rank: number, meta: ItemMeta): ItemView {
  return {
    id: row.id,
    orgId: row.orgId,
    kind: row.kind,
    title: row.title,
    ownerUserId: row.ownerUserId,
    owner: { email: meta.ownerEmail ?? "", name: meta.ownerName ?? "" },
    dataClass: row.dataClass,
    linkMode: row.linkMode,
    linkRole: row.linkRole,
    htmlInteractive: row.htmlInteractive,
    currentVersionId: row.currentVersionId,
    currentVersionNumber: meta.currentVersionNumber,
    createdAt: row.createdAt,
    updatedAt: meta.currentVersionCreatedAt,
    role: roleFromRank(rank),
  };
}

/**
 * Loads a live item in the actor's organisation together with the actor's rank on it.
 *
 * With `lock: true` the item row is locked (FOR UPDATE) in a statement of its own, and the item,
 * the rank and the rest are read by a second statement once the lock is held.
 * A statement that waits for a row lock keeps the snapshot it started with for everything but
 * the locked row: read in the locking statement, the rank came from grants as they were before
 * a sharing change that held the lock removed one, so a write waiting behind that change went
 * ahead with access it had just lost. In Read Committed the second statement takes a new
 * snapshot, which includes whatever the lock holder committed. One more statement per locked
 * write; the lock order is unchanged (the item row first, as before).
 */
export async function loadItemWithRank(
  tx: Executor,
  actor: Actor,
  itemId: string,
  opts: { lock: boolean; checkCapabilityBlob?: boolean },
): Promise<{ item: ItemRow; rank: number; meta: ItemMeta; hasCapabilityBlob: boolean } | null> {
  const live = and(eq(items.id, itemId), visibleItemWhere(actor));
  if (opts.lock) {
    const [locked] = await tx.select({ id: items.id }).from(items).where(live).for("update");
    if (!locked) return null;
  }
  if (opts.checkCapabilityBlob) {
    const [row] = await tx
      .select({
        item: items,
        rank: roleRankSql(actor, { includeLink: true }),
        ...itemMetaColumns,
        capBlobSha256: versionBlobs.blobSha256,
      })
      .from(items)
      .leftJoin(users, itemOwnerJoin)
      .leftJoin(versions, itemCurrentVersionJoin)
      .leftJoin(
        versionBlobs,
        and(
          eq(versionBlobs.orgId, items.orgId),
          eq(versionBlobs.versionId, versions.id),
          eq(versionBlobs.role, "capabilities"),
        ),
      )
      .where(live);
    if (!row) return null;
    const { item, rank, capBlobSha256, ...meta } = row;
    return { item, rank, meta, hasCapabilityBlob: capBlobSha256 !== null };
  }
  const [row] = await tx
    .select({ item: items, rank: roleRankSql(actor, { includeLink: true }), ...itemMetaColumns })
    .from(items)
    .leftJoin(users, itemOwnerJoin)
    .leftJoin(versions, itemCurrentVersionJoin)
    .where(live);
  if (!row) return null;
  const { item, rank, ...meta } = row;
  return { item, rank, meta, hasCapabilityBlob: false };
}

/**
 * Loads the item and enforces a minimum rank. A principal with no access at all gets
 * NotFound (existence is not leaked); one that can see the item but lacks the rank gets
 * Forbidden. Both are audited by the caller's `runAudited`.
 */
export async function requireItem(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  minRank: number,
  opts: {
    lock: boolean;
    checkCapabilityBlob?: boolean;
    recheckTokenExpiry?: boolean;
    afterItemLock?: (tx: Executor) => Promise<void>;
  },
): Promise<{ item: ItemRow; rank: number; meta: ItemMeta; hasCapabilityBlob: boolean }> {
  const row = await loadItemWithRank(tx, actor, itemId, opts);
  await opts.afterItemLock?.(tx);
  if (opts.recheckTokenExpiry) {
    // The token row is locked FOR SHARE, so it cannot be revoked, but it can expire while
    // waiting on the item lock; judge expiry before returning any item-specific role denial.
    await requireTokenUnexpiredNow(tx, actor, action, itemId);
  }
  if (!row || row.rank <= RANK.none) {
    throw deny(actor, action, new NotFoundError("item"), row ? "no_access" : "not_found", { itemId });
  }
  if (row.rank < minRank) {
    const capped = actor.agentKind !== null && scopeCap(actor.scopes ?? []) < minRank;
    throw deny(
      actor,
      action,
      new ForbiddenError(`requires ${roleFromRank(minRank)}`),
      capped ? "token_scope" : "insufficient_role",
      { itemId, detail: { role: roleFromRank(row.rank), required: roleFromRank(minRank) } },
    );
  }
  return row;
}

/**
 * The actor as its token stands now. Time passed since the request was authenticated: a token
 * revoked or expired meanwhile is refused as a denied `action` (reason `token_revoked` or
 * `token_expired`, the standard not-found error), and the token's current scopes replace the
 * ones it was authenticated with. A person, or an agent principal built without a token id, is
 * returned unchanged. Throws a Denial (the caller writes its audit row).
 */
export async function currentActor(
  deps: CoreDeps,
  actor: Actor,
  action: AuditAction,
  itemId: string,
): Promise<Actor> {
  return tokenAsItStands(deps.db, actor, action, itemId, { lock: false });
}

/**
 * The token's row read now (`lock`: FOR SHARE, so a revocation waits for the reader's
 * transaction to end); a revoked or expired token is a Denial, its current scopes replace the
 * authenticated ones. A person, or an agent built without a token id, is returned unchanged.
 */
export async function tokenAsItStands(
  ex: Executor,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  opts: { lock: boolean },
): Promise<Actor> {
  if (!actor.tokenId) return actor;
  const [row] = (await ex.execute(sql`
    SELECT scopes, revoked_at IS NOT NULL AS revoked,
           (expires_at IS NOT NULL AND expires_at <= now()) AS expired
    FROM agent_tokens WHERE id = ${actor.tokenId}${opts.lock ? sql` FOR SHARE` : sql``}`)) as unknown as {
    scopes: string[];
    revoked: boolean;
    expired: boolean;
  }[];
  const reason = !row || row.revoked ? "token_revoked" : row.expired ? "token_expired" : null;
  if (reason) {
    throw new Denial(
      { ...actorFields(actor), action, outcome: "denied", reason, itemId },
      new NotFoundError("item"),
    );
  }
  return { ...actor, scopes: (row as { scopes: string[] }).scopes as Scope[] };
}

/**
 * Access decided now and held until `tx` ends: the token's row read FOR SHARE (a revocation
 * waits), then the item's rule at `minRank` with the item row locked (a sharing change waits;
 * the rank is read after the lock, loadItemWithRank). Whatever the caller writes in `tx` after
 * this (an allowed audit row, say) is then true of access as it stands when it commits. Lock
 * order: the token row, then the item row; nothing takes them the other way round (a revocation
 * and the last-used update touch only the token row, a sharing change only the item and its
 * grants). Throws a Denial (runAudited writes its row).
 */
export async function requireCurrentAccess(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  minRank: number = RANK.viewer,
  opts: { afterItemLock?: (tx: Executor) => Promise<void> } = {},
): Promise<{ item: ItemRow; rank: number; meta: ItemMeta }> {
  const now = await tokenAsItStands(tx, actor, action, itemId, { lock: true });
  return requireItem(tx, now, action, itemId, minRank, {
    lock: true,
    recheckTokenExpiry: true,
    ...(opts.afterItemLock ? { afterItemLock: opts.afterItemLock } : {}),
  });
}

/**
 * Refuses an agent token that has expired by the clock now (`clock_timestamp()`, not the
 * transaction's start): a Denial `token_expired` with the standard not-found. A row lock on the
 * token holds a revocation off, not its expiry, so a transaction that decided access with
 * requireCurrentAccess and then waited (for a lock, for its writes) calls this again as its last
 * statement. A person, or an agent without a token id, passes.
 */
export async function requireTokenUnexpiredNow(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  itemId: string,
): Promise<void> {
  if (!actor.tokenId) return;
  const [t] = (await tx.execute(sql`
    SELECT (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS expired
    FROM agent_tokens WHERE id = ${actor.tokenId}`)) as unknown as { expired: boolean }[];
  if (t?.expired) {
    throw new Denial(
      { ...actorFields(actor), action, outcome: "denied", reason: "token_expired", itemId },
      new NotFoundError("item"),
    );
  }
}

/**
 * Access read again after time has passed (a build, a provider read): the token as it stands now
 * (currentActor) and the item's rule at `minRank` (requireItem), as at the opening check. Returns
 * the refusal, with its audited reason and public error, after writing the denied `action` row;
 * null when access stands.
 */
export async function itemAccessRefusal(
  deps: CoreDeps,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  minRank: number = RANK.viewer,
): Promise<{ reason: string | null; error: Error } | null> {
  try {
    await requireItem(deps.db, await currentActor(deps, actor, action, itemId), action, itemId, minRank, {
      lock: false,
    });
    return null;
  } catch (err) {
    if (err instanceof Denial) {
      await writeAudit(deps.db, err.audit);
      return { reason: err.audit.reason ?? null, error: err.publicError };
    }
    throw err;
  }
}

/** As itemAccessRefusal, but throws the standard public error (after the denied row). */
export async function recheckItemAccess(
  deps: CoreDeps,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  minRank: number = RANK.viewer,
): Promise<void> {
  const refused = await itemAccessRefusal(deps, actor, action, itemId, minRank);
  if (refused) throw refused.error;
}

/** The advisory-lock key for a storage key. Shared by xact locks (writers) and session locks (purge). */
export function storageKeyLockSql(storageKey: string) {
  return sql`hashtextextended(${storageKey}::text, 0)`;
}

export async function lockStorageKey(tx: Executor, storageKey: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${storageKeyLockSql(storageKey)})`);
}

export function assertBytes(bytes: unknown, field = "bytes"): asserts bytes is Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new InvalidError(`${field} must be a Uint8Array`);
}

export function assertMediaType(mediaType: unknown): asserts mediaType is string {
  if (typeof mediaType !== "string" || !/^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/.test(mediaType)) {
    throw new InvalidError("mediaType must look like type/subtype");
  }
}

export const BLOB_ROLE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
