// Renditions of a version (Markdown or text for agents, a PDF snapshot, a cover image), built
// lazily on the first read by a RenditionProducer (renditions/types.ts) and stored as blobs.
// One `renditions` row per (version, kind, producer, producer version).
//
// Rules: no transaction and no connection is held across a producer call or
// object storage, and nothing depends on session state. Only one process builds a row at a time,
// by a lease on the row:
//
// - Claim: one statement. A missing row is inserted `pending` with a lease (lease_id,
//   lease_until), guarded by renditions_key_unique; the insert reads the item row FOR SHARE, so
//   it waits for a concurrent deleteItem (which holds it FOR UPDATE) and then sees the item gone.
//   An existing row that is not `ready`, whose lease is absent or expired and whose backoff
//   (retry_after) has passed, is taken by an UPDATE with the same conditions. The process whose
//   statement wins builds; everyone else waits for the row to change, up to `waitMs`.
// - Build: no transaction. Read the version's bytes from the blob store; then, before the bytes
//   go to the producer, check the reader's access again and renew the lease (only while it is
//   still this build's and the item is live). If either fails, the producer is not called. From
//   then until the build is recorded, the lease is renewed every third of its length (keepLease),
//   so a slow producer or a slow store never lets another reader build the same rendition.
// - Record: the output is stored with the upload reservations of services/uploads.ts, and the
//   final transaction marks the row `ready` with its blob and the producer's media type (the
//   blob row is shared by every use of the same bytes) only while the lease is still this
//   process's and the item is live (read FOR SHARE, so deleteItem either runs first and the
//   record fails, or waits and then sees the blob to purge). If the record fails, the stored
//   bytes are released and purged like a failed publish's.
// - Failure (the producer failed, or its answer could not be stored): one transaction, under
//   the same lease, sets `failed`, clears the lease, counts the attempt, keeps the error and
//   sets retry_after (exponential, longer for `rejected`), with the audit row. Until then
//   nobody calls the producer for that row; afterwards the next reader claims it again. A
//   failed row never blocks: it holds no lease. The error kept is the producer error's own
//   redacted message, or a local one; never the message of an arbitrary exception.
// - A process that dies while building leaves a lease that expires after `leaseMs`; the next
//   reader takes the row over.
//
// Deletion needs nothing new: deleteItem removes the item's rendition rows and purges their
// blobs (services/items.ts), and a rendition blob is never purged while a row references it.
//
// Audit: access is checked as the `item.get` read it is part of (a refusal is a denied
// `item.get`; an allowed read is the caller's to audit, C11). Each producer call is an allowed
// `rendition.build` with the result (its `producer` says whether the bytes left the hub: for an
// external producer a `dispatched` row comes first, before the call); an item whose data
// class may not go to the producer is a denied `rendition.build` and the producer is not called.

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { type Actor, type Principal, resolveActor } from "../access.js";
import { actorFields, Denial, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import {
  type RenditionKind,
  type RenditionOutput,
  type RenditionProducer,
  RenditionProducerError,
  type RenditionProducerErrorKind,
} from "../renditions/types.js";
import { ViewerProviderError } from "../viewerstore/types.js";
import { countThreads } from "./comments.js";
import {
  assertBytes,
  assertMediaType,
  type CoreDeps,
  currentActor,
  type ItemView,
  itemAccessRefusal,
  recheckItemAccess,
  requireCurrentAccess,
  requireTokenUnexpiredNow,
  toItemView,
} from "./common.js";
import { type GuestItemAccess, locateGuestOriginalBlob, resolveGuestAccess } from "./guests.js";
import { type DataClass, loadVersionViews, locateVersionBlob, type VersionView } from "./items.js";
import { digestsOf, settleBeforeShutdown, withUploads } from "./uploads.js";

/** How long a build may hold its row before another process may take it over. */
export const RENDITION_LEASE_MS = 3 * 60 * 1000;
/** How long a reader waits for another process's build of the same rendition. */
export const RENDITION_WAIT_MS = 30 * 1000;
/** The first backoff after a failed build; it doubles with each further failure. */
export const RENDITION_RETRY_BASE_MS = 60 * 1000;
/** The longest backoff after a failed build (other than `rejected`). */
export const RENDITION_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
/** The backoff after the producer refused the bytes: version bytes never change. */
export const RENDITION_REJECTED_RETRY_MS = 24 * 60 * 60 * 1000;

const MAX_ERROR_LENGTH = 1000;

export interface RenditionOptions {
  producer: RenditionProducer;
  /** Default `markdown`. */
  kind?: RenditionKind;
  /**
   * The data classes whose bytes this producer may receive. Required, so that no caller sends a
   * class off the hub by leaving it out (`customer` never goes to DWS). An item of
   * another class gets `not_allowed` and a denied `rendition.build`; the producer is not called.
   */
  dataClasses: readonly DataClass[];
  /** How long to wait for another process's build. 0: do not wait. Default RENDITION_WAIT_MS. */
  waitMs?: number;
  /** Poll interval while waiting. Default 250 ms. */
  pollMs?: number;
  /**
   * Default RENDITION_LEASE_MS. The lease is renewed every third of this while the producer runs
   * and the answer is stored, so it bounds how long a dead builder holds the row, not how long a
   * build may take.
   */
  leaseMs?: number;
  retry?: { baseMs?: number; maxMs?: number; rejectedMs?: number };
  /** One line per producer call. Default console.log. */
  log?: (line: string) => void;
  /**
   * When false, a ready cached rendition skips reading blob storage and returns empty bytes
   * alongside the stored metadata (used by `/g/:token` to check preview readiness without I/O).
   * Default true.
   */
  includeBytes?: boolean;
  /**
   * Cancels the build (the hub is stopping). Before the producer call nothing is sent and the
   * lease is given up; during it, the producer is passed the signal, and a call it cuts short is
   * recorded as a failed attempt (`stage: cancelled`), never left as a silent lease.
   */
  signal?: AbortSignal;
  /**
   * When true, HTML items must be in interactive render mode (`dataClass === "working"` or
   * `htmlInteractive === true`, C10) both at claim time and right before external producer
   * dispatch; static HTML items are refused without sending bytes to the producer.
   */
  requireInteractiveHtml?: boolean;
}

interface RenditionKey {
  itemId: string;
  versionId: string;
  kind: RenditionKind;
  producer: string;
  producerVersion: string;
}

export type RenditionResult = RenditionKey &
  (
    | {
        status: "ready";
        renditionId: string;
        sha256: string;
        size: number;
        mediaType: string;
        bytes: Uint8Array;
        /** True when this call ran the producer. */
        built: boolean;
        /** True when the producer cut its output (RenditionOutput.truncated), kept with the row. */
        truncated: boolean;
      }
    /** Another builder holds the lease, or the producer is busy. Ask again later. */
    | { status: "pending"; renditionId: string }
    /** The last build failed; nothing is built again before `retryAfter`. */
    | {
        status: "failed";
        renditionId: string;
        attempts: number;
        lastError: string | null;
        retryAfter: Date | null;
      }
    /** The item's data class may not be sent to this producer (audited as a denied build). */
    | { status: "not_allowed"; dataClass: DataClass }
    /** The producer does not make this kind from this item kind. */
    | { status: "unsupported" }
  );

/**
 * That the producer cut its output is kept on the row as a parameter of its media type
 * (`; x-hub-truncated=1`), so no migration is needed; readers get the media type without it and
 * the flag apart. (A column of its own is the cleaner home once a migration is due anyway.)
 */
const TRUNCATED_PARAM = "; x-hub-truncated=1";
const storedMediaType = (o: RenditionOutput) =>
  o.truncated === true ? `${o.mediaType}${TRUNCATED_PARAM}` : o.mediaType;
function splitStoredMediaType(stored: string): { mediaType: string; truncated: boolean } {
  return stored.endsWith(TRUNCATED_PARAM)
    ? { mediaType: stored.slice(0, -TRUNCATED_PARAM.length), truncated: true }
    : { mediaType: stored, truncated: false };
}

/** The record step lost its row: the lease was taken over, or the item was deleted. */
class LeaseLost extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msInterval = (ms: number) => sql`${ms}::double precision * interval '1 millisecond'`;
const buildsByProducer = new WeakMap<RenditionProducer, number>();

type Row = {
  id: string;
  status: "pending" | "ready" | "failed";
  blob_sha256: string | null;
  size: number | null;
  media_type: string | null;
  attempts: number;
  last_error: string | null;
  /** retry_after in ms since the epoch (raw queries return timestamps as text). */
  retry_after_ms: number | null;
  leased: boolean;
  backing_off: boolean;
};

export interface CachedRenditionOptions {
  /** Default `markdown`. */
  kind?: RenditionKind;
  /** Optional exact producer match; when omitted, reads any ready rendition for `(versionId, kind)`. */
  producer?: string;
  /** Optional exact producer version match (used when `producer` is set). */
  producerVersion?: string;
  /**
   * Preferred `(producer, producerVersion)` when `producer` is omitted (for example the hub's
   * active route), falling back to the most recent ready rendition for `(versionId, kind)`.
   */
  preferProducer?: { producer: string; producerVersion: string };
}

export type CachedRenditionResult =
  | Extract<RenditionResult, { status: "ready" }>
  | {
      status: "missing";
      itemId: string;
      versionId: string;
      kind: RenditionKind;
    };

/**
 * Reads an already-ready rendition from Postgres and blob storage without ever inserting or
 * claiming a rendition row or invoking any producer. Requires viewer access (refusals
 * are audited as denied `item.get` with the standard 404).
 */
export async function readCachedRendition(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  opts: CachedRenditionOptions = {},
): Promise<CachedRenditionResult> {
  const { db } = deps;
  const kind = opts.kind ?? "markdown";
  const actor = await resolveActor(db, principal);

  type ReadyRow = {
    id: string;
    producer: string;
    producer_version: string;
    blob_sha256: string;
    size: number;
    media_type: string;
  };

  const { source, row } = await runAudited(db, async (tx) => {
    const located = await locateVersionBlob(tx, actor, "item.get", itemId, versionId, "original");
    const producerFilter =
      opts.producer !== undefined
        ? opts.producerVersion !== undefined
          ? sql`AND r.producer = ${opts.producer} AND r.producer_version = ${opts.producerVersion}`
          : sql`AND r.producer = ${opts.producer}`
        : sql``;
    const orderBy =
      opts.producer === undefined && opts.preferProducer
        ? sql`ORDER BY (CASE WHEN r.producer = ${opts.preferProducer.producer} AND r.producer_version = ${opts.preferProducer.producerVersion} THEN 0 ELSE 1 END), r.created_at DESC, r.id DESC`
        : sql`ORDER BY r.created_at DESC, r.id DESC`;
    const [readyRow] = (await tx.execute(sql`
      SELECT r.id, r.producer, r.producer_version, r.blob_sha256, b.size::float8 AS size, r.media_type
      FROM renditions r
      INNER JOIN blobs b ON b.org_id = r.org_id AND b.sha256 = r.blob_sha256
      WHERE r.org_id = ${located.item.orgId}
        AND r.version_id = ${located.versionId}
        AND r.kind = ${kind}
        AND r.status = 'ready'
        AND r.blob_sha256 IS NOT NULL
        AND r.media_type IS NOT NULL
        ${producerFilter}
      ${orderBy}
      LIMIT 1`)) as unknown as ReadyRow[];
    return { source: located, row: readyRow };
  });

  if (!row) {
    return {
      status: "missing",
      itemId: source.item.id,
      versionId: source.versionId,
      kind,
    };
  }

  let bytes: Uint8Array;
  try {
    bytes = await deps.blobs.get({
      namespace: source.item.orgId,
      sha256: row.blob_sha256,
      size: row.size,
    });
  } catch (err) {
    // If the item was deleted (and its blob purged) concurrently, return the standard 404.
    await recheckAccess(deps, actor, source.item.id);
    throw err;
  }

  const stored = splitStoredMediaType(row.media_type);
  return {
    status: "ready",
    itemId: source.item.id,
    versionId: source.versionId,
    kind,
    producer: row.producer,
    producerVersion: row.producer_version,
    renditionId: row.id,
    sha256: row.blob_sha256,
    size: row.size,
    mediaType: stored.mediaType,
    bytes,
    built: false,
    truncated: stored.truncated,
  };
}

interface RenditionCaller {
  auditActor: { orgId: string; actorUserId?: string | null; actorAgentId?: string | null };
  auditDetail?: Record<string, unknown>;
  recheck: () => Promise<void>;
  accessRefusal: () => Promise<{ error: Error; reason?: string | null } | null>;
}

interface RenditionSource {
  item: {
    id: string;
    orgId: string;
    kind: "html" | "pdf" | "docx" | "xlsx";
    dataClass: DataClass;
    htmlInteractive?: boolean;
  };
  versionId: string;
  sha256: string;
  size: number;
  mediaType: string;
}

/**
 * The rendition of a version (`versionId` null: the current one), built on first read.
 * Requires viewer (a refusal is a denied `item.get`, the standard 404 for no access). Then: an
 * unsupported item kind is `unsupported`; a data class not in `dataClasses` is `not_allowed`
 * (audited). Otherwise returns the stored rendition, or builds it (one process at a time),
 * or reports `pending` (another process is building it) or `failed` (backing off).
 */
export async function getOrBuildRendition(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  opts: RenditionOptions,
): Promise<RenditionResult> {
  const { db } = deps;
  const actor = await resolveActor(db, principal);
  const source = await runAudited(db, (tx) =>
    locateVersionBlob(tx, actor, "item.get", itemId, versionId, "original"),
  );
  const caller: RenditionCaller = {
    auditActor: actorFields(actor),
    recheck: () => recheckAccess(deps, actor, source.item.id),
    accessRefusal: () => accessRefusal(deps, actor, source.item.id),
  };
  return runRenditionLoop(deps, caller, source, opts);
}

/**
 * Builds or reads a rendition for an external guest link. Reuses the exact same
 * lease, backoff, data-class allowlist, and upload-reservation machinery as `getOrBuildRendition`,
 * while scoping authorization strictly to the active guest token (zero internal actor or grants).
 */
export async function getOrBuildGuestRendition(
  deps: CoreDeps,
  rawToken: string,
  opts: RenditionOptions,
): Promise<{ access: GuestItemAccess; result: RenditionResult }> {
  const located = await locateGuestOriginalBlob(deps, rawToken);
  const { access } = located;
  const source: RenditionSource = {
    item: {
      id: access.item.id,
      orgId: access.orgId,
      kind: access.item.kind,
      dataClass: access.item.dataClass,
    },
    versionId: access.item.versionId,
    sha256: located.sha256,
    size: located.size,
    mediaType: located.mediaType,
  };
  const recheckGuest = async () => {
    const live = await resolveGuestAccess(deps, rawToken, { auditOpen: false });
    if (live.item.id !== access.item.id) throw new NotFoundError("guest link");
  };
  const caller: RenditionCaller = {
    auditActor: { orgId: access.orgId },
    auditDetail: { guestInviteId: access.inviteId },
    recheck: recheckGuest,
    accessRefusal: async () => {
      try {
        await recheckGuest();
        return null;
      } catch (err) {
        if (err instanceof NotFoundError) return { error: err, reason: "guest_access" };
        throw err;
      }
    },
  };
  const result = await runRenditionLoop(deps, caller, source, opts);
  return { access, result };
}

async function runRenditionLoop(
  deps: CoreDeps,
  caller: RenditionCaller,
  source: RenditionSource,
  opts: RenditionOptions,
): Promise<RenditionResult> {
  const { db } = deps;
  const { producer } = opts;
  const kind = opts.kind ?? "markdown";
  const key: RenditionKey = {
    itemId: source.item.id,
    versionId: source.versionId,
    kind,
    producer: producer.producer,
    producerVersion: producer.producerVersion,
  };
  if (!producer.supports(source.item.kind, kind)) return { ...key, status: "unsupported" };
  if (!opts.dataClasses.includes(source.item.dataClass)) {
    await writeAudit(db, {
      ...caller.auditActor,
      action: "rendition.build",
      outcome: "denied",
      reason: "rendition_data_class",
      itemId: key.itemId,
      versionId: key.versionId,
      detail: {
        kind,
        producer: key.producer,
        producerVersion: key.producerVersion,
        dataClass: source.item.dataClass,
        ...caller.auditDetail,
      },
    });
    return { ...key, status: "not_allowed", dataClass: source.item.dataClass };
  }
  if (
    opts.requireInteractiveHtml &&
    source.item.kind === "html" &&
    source.item.dataClass !== "working" &&
    !source.item.htmlInteractive
  ) {
    return { ...key, status: "not_allowed", dataClass: source.item.dataClass };
  }

  const leaseMs = opts.leaseMs ?? RENDITION_LEASE_MS;
  const deadline = Date.now() + Math.max(0, opts.waitMs ?? RENDITION_WAIT_MS);
  // True once time has passed since the opening check (a wait, or a build that lost its row):
  // whatever is returned from then on is returned only after access is checked again.
  let stale = false;
  for (;;) {
    const row = await readRow(db, key);
    if (row?.status === "ready" && row.blob_sha256 && row.size !== null && row.media_type) {
      if (stale) await caller.recheck();
      const bytes =
        opts.includeBytes === false
          ? new Uint8Array(0)
          : await deps.blobs.get({
              namespace: source.item.orgId,
              sha256: row.blob_sha256,
              size: row.size,
            });
      const stored = splitStoredMediaType(row.media_type);
      return {
        ...key,
        status: "ready",
        renditionId: row.id,
        sha256: row.blob_sha256,
        size: row.size,
        mediaType: stored.mediaType,
        bytes,
        built: false,
        truncated: stored.truncated,
      };
    }

    const leaseId = randomUUID();
    let claimed: string | null = null;
    if (!row) {
      const id = newId("rendition");
      const inserted = (await db.execute(sql`
        INSERT INTO renditions (id, org_id, version_id, kind, producer, producer_version, status, lease_id, lease_until)
        SELECT ${id}::uuid, v.org_id, v.id, ${kind}, ${key.producer}, ${key.producerVersion}, 'pending', ${leaseId},
               now() + ${msInterval(leaseMs)}
        FROM versions v JOIN items i ON i.org_id = v.org_id AND i.id = v.item_id
        WHERE v.id = ${key.versionId} AND i.id = ${key.itemId} AND i.deleted_at IS NULL
        FOR SHARE OF i
        ON CONFLICT ON CONSTRAINT renditions_key_unique DO NOTHING
        RETURNING id`)) as unknown as { id: string }[];
      if (inserted.length > 0) claimed = id;
      else if (!(await itemIsLive(db, key.itemId))) throw new NotFoundError("item");
    } else if (!row.leased && !row.backing_off) {
      // Never built, failed and due again, or left by a builder that died: take it.
      const taken = (await db.execute(sql`
        UPDATE renditions
        SET status = 'pending', lease_id = ${leaseId}, lease_until = now() + ${msInterval(leaseMs)}
        WHERE id = ${row.id} AND status <> 'ready'
          AND (lease_until IS NULL OR lease_until <= now())
          AND (retry_after IS NULL OR retry_after <= now())
        RETURNING id`)) as unknown as { id: string }[];
      if (taken.length > 0) claimed = row.id;
    } else if (!row.leased) {
      if (stale) await caller.recheck();
      return {
        ...key,
        status: "failed",
        renditionId: row.id,
        attempts: row.attempts,
        lastError: safeLastError(row.last_error),
        retryAfter: row.retry_after_ms === null ? null : new Date(row.retry_after_ms),
      };
    }

    if (claimed) {
      const done = await buildInto(deps, opts, caller, key, source, claimed, leaseId);
      if (done) {
        await caller.recheck();
        return done;
      }
      stale = true;
      continue; // lost the row meanwhile: look again
    }
    // Another insert won (row was absent a moment ago): read it before deciding anything.
    if (!row) continue;
    if (Date.now() >= deadline) {
      if (stale) await caller.recheck();
      return { ...key, status: "pending", renditionId: row.id };
    }
    stale = true;
    await sleep(opts.pollMs ?? 250);
  }
}

async function readRow(db: Executor, key: RenditionKey): Promise<Row | undefined> {
  const [row] = (await db.execute(sql`
    SELECT r.id, r.status, r.blob_sha256, b.size::float8 AS size, r.media_type, r.attempts, r.last_error,
           (extract(epoch FROM r.retry_after) * 1000)::float8 AS retry_after_ms,
           r.lease_until IS NOT NULL AND r.lease_until > now() AS leased,
           r.retry_after IS NOT NULL AND r.retry_after > now() AS backing_off
    FROM renditions r
    LEFT JOIN blobs b ON b.org_id = r.org_id AND b.sha256 = r.blob_sha256
    WHERE r.version_id = ${key.versionId} AND r.kind = ${key.kind}
      AND r.producer = ${key.producer} AND r.producer_version = ${key.producerVersion}`)) as unknown as Row[];
  return row;
}

async function itemIsLive(db: Executor, itemId: string): Promise<boolean> {
  const rows = (await db.execute(
    sql`SELECT 1 FROM items WHERE id = ${itemId} AND deleted_at IS NULL`,
  )) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * Time passed since the opening check (a build, or a wait for one): a sharing change may have
 * removed the person's access meanwhile. The same rule and refusal as the opening check, audited
 * as a denied `item.get` (common.ts recheckAccess).
 */
const recheckAccess = (deps: CoreDeps, actor: Actor, itemId: string) =>
  recheckItemAccess(deps, actor, "item.get", itemId);

/** As recheckAccess, but returns the refusal (its audited reason and public error) instead. */
const accessRefusal = (deps: CoreDeps, actor: Actor, itemId: string) =>
  itemAccessRefusal(deps, actor, "item.get", itemId);

/**
 * The final check of a response that waited for a rendition, whatever its status: the current
 * token and the item's grants, as at the opening check (a refusal is a denied item.get and the
 * standard not-found error).
 */
export async function assertCurrentAccess(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<void> {
  await recheckAccess(deps, await resolveActor(deps.db, principal), itemId);
}

/**
 * Refuses a principal whose token was revoked or has expired since the request was
 * authenticated (a denied item.get, the standard not-found error). For a surface's final
 * response check, whatever the rendition's status: `get` answers pending without the store's
 * own checks having run.
 */
export async function assertCurrentToken(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<void> {
  const actor = await resolveActor(deps.db, principal);
  try {
    await currentActor(deps, actor, "item.get", itemId);
  } catch (err) {
    if (err instanceof Denial) {
      await writeAudit(deps.db, err.audit);
      throw err.publicError;
    }
    throw err;
  }
}

/**
 * The kind and a message that may be kept in `last_error` and shown to anyone who may view the
 * item. A RenditionProducerError or ViewerProviderError message is built redacted by its driver
 * (no key, no token, no document text; renditions/types.ts). Of any other error only its name
 * is kept: its message may echo a provider's answer, the document or a credential.
 */
function classify(err: unknown): { kind: RenditionProducerErrorKind; message: string } {
  if (err instanceof RenditionProducerError) return fixedReason(err.kind, err.status);
  if (err instanceof ViewerProviderError) {
    return fixedReason(err.kind === "missing" ? "unavailable" : err.kind, err.status);
  }
  return { kind: "unavailable", message: `an error (${errorName(err)})` };
}

/**
 * A failed row's reason as it may be shown. Rows written before fixed reasons may hold a
 * provider's message; such a reason is replaced by its kind's fixed reason (attempts and the
 * retry time are kept as they are).
 */
function safeLastError(stored: string | null): string | null {
  if (stored === null) return null;
  const at = stored.indexOf(": ");
  const kind = stored.slice(0, at) as RenditionProducerErrorKind;
  const rest = stored.slice(at + 2);
  if (at < 0 || !Object.hasOwn(FIXED_REASON, kind)) return stored.startsWith("an error (") ? stored : null;
  const local = [FIXED_REASON[kind], ...LOCAL_REASONS];
  return local.some((r) => rest.startsWith(r)) ? stored : `${kind}: ${FIXED_REASON[kind]}`;
}

/** Reasons the store writes itself (not a producer's). */
const LOCAL_REASONS = [
  "the build was cancelled (the hub is stopping)",
  "the rendition could not be stored",
  "the producer's answer had no bytes or no valid media type",
  "an error (",
];

/** What is kept and shown for a producer failure of each kind: never the producer's own words. */
const FIXED_REASON: Record<RenditionProducerErrorKind, string> = {
  auth: "the producer refused the hub's credentials",
  quota: "the producer's plan or rate limit was reached",
  rejected: "the producer refused this file",
  config: "the producer is not set up correctly on this hub",
  unavailable: "the producer could not be reached or did not answer",
};

/**
 * The kind, a fixed reason and the status: a provider's message may quote the document or echo a
 * credential, and it would be kept in last_error and shown to every reader during the backoff. The
 * driver's own message goes to the log only (recordFailure).
 */
function fixedReason(kind: RenditionProducerErrorKind, status: number | null) {
  return { kind, message: `${FIXED_REASON[kind]}${status !== null ? ` (HTTP ${status})` : ""}` };
}

const errorName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

/**
 * Extends this build's lease by `leaseMs` from now, only while it is still this build's, still
 * live, and the item is not deleted. False: the row was lost, and nothing may be sent or stored.
 */
async function renewLease(db: Executor, rowId: string, leaseId: string, leaseMs: number): Promise<boolean> {
  const rows = (await db.execute(sql`
    UPDATE renditions r SET lease_until = now() + ${msInterval(leaseMs)}
    FROM versions v JOIN items i ON i.org_id = v.org_id AND i.id = v.item_id
    WHERE r.id = ${rowId} AND r.lease_id = ${leaseId} AND r.status = 'pending' AND r.lease_until > now()
      AND v.org_id = r.org_id AND v.id = r.version_id AND i.deleted_at IS NULL
    RETURNING r.id`)) as unknown as unknown[];
  return rows.length > 0;
}

type Audit = (detail: Record<string, unknown>, ex?: Executor) => Promise<string>;

/**
 * Renews the build's lease every third of `leaseMs` until stopped, so a slow producer or a slow
 * store never lets the lease lapse and another reader build the same rendition (single flight
 * for as long as the build runs). Each renewal is one short statement; no connection is held
 * between them. `lost` turns true once a renewal finds the row is no longer this build's; the
 * record step checks the lease itself in any case.
 */
function keepLease(db: Executor, rowId: string, leaseId: string, leaseMs: number) {
  const state = { lost: false };
  let running: Promise<void> = Promise.resolve();
  const timer = setInterval(
    () => {
      running = running.then(async () => {
        if (state.lost) return;
        try {
          if (!(await renewLease(db, rowId, leaseId, leaseMs))) state.lost = true;
        } catch {
          // A failed renewal is tried again at the next tick; the lease is still live until then.
        }
      });
    },
    Math.max(20, Math.floor(leaseMs / 3)),
  );
  timer.unref?.();
  return {
    state,
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

/** The read's bytes, or the signal's reason as soon as it aborts (the read itself runs on, unheard). */
function readOrStop(read: Promise<Uint8Array>, signal: AbortSignal | undefined): Promise<Uint8Array> {
  if (!signal) return read;
  read.catch(() => {});
  return new Promise<Uint8Array>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("cancelled"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    read.then(
      (bytes) => {
        signal.removeEventListener("abort", onAbort);
        resolve(bytes);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Builds into the claimed row. Returns the result once recorded (`ready` or `failed`), or null
 * when the row was lost meanwhile (the caller looks again). Throws when the version's bytes
 * could not be read, or the reader lost access before the producer was called; the lease is
 * given up first (nothing was sent), so the next reader builds again.
 */
async function buildInto(
  deps: CoreDeps,
  opts: RenditionOptions,
  caller: RenditionCaller,
  key: RenditionKey,
  source: {
    item: { orgId: string; kind: "html" | "pdf" | "docx" | "xlsx"; dataClass: DataClass };
    sha256: string;
    size: number;
    mediaType: string;
  },
  rowId: string,
  leaseId: string,
): Promise<RenditionResult | null> {
  const { db } = deps;
  const orgId = source.item.orgId;
  const leaseMs = opts.leaseMs ?? RENDITION_LEASE_MS;
  const audit: Audit = (detail, ex = db) =>
    writeAudit(ex, {
      ...caller.auditActor,
      action: "rendition.build",
      outcome: "allowed",
      itemId: key.itemId,
      versionId: key.versionId,
      detail: {
        kind: key.kind,
        producer: key.producer,
        producerVersion: key.producerVersion,
        ...caller.auditDetail,
        ...detail,
      },
    });
  const giveUp = () =>
    db.execute(sql`
      UPDATE renditions SET lease_id = NULL, lease_until = NULL
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND status = 'pending'`);
  // The producer ran, but nothing was recorded: still a copy that left the hub.
  const lost = async () => {
    await audit({ result: "lost", reason: "lease_lost_or_item_deleted" }).catch(() => {});
    return null;
  };

  let started = false;
  if (!opts.producer.withCapacity) return build(opts.producer.produce.bind(opts.producer));
  // Queue metadata only. Release a claim that never starts, including on cancellation.
  // The normal build path below rechecks access and lease ownership after any wait.
  let result: RenditionResult | null | undefined;
  try {
    result = await opts.producer.withCapacity(build, opts.signal);
  } catch (err) {
    if (!started) await giveUp().catch(() => {});
    throw err;
  }
  if (result === undefined) {
    await giveUp();
    return { ...key, status: "pending", renditionId: rowId };
  }
  return result;

  async function build(produce: RenditionProducer["produce"]) {
    started = true;
    // Nothing has left the hub yet: a failure here gives the lease up and costs no attempt.
    let input: Uint8Array;
    try {
      // The store takes no signal (an S3 read may retry for minutes): a build cancelled at shutdown
      // stops waiting for it and gives the lease up inside the drain.
      input = await readOrStop(
        deps.blobs.get({ namespace: orgId, sha256: source.sha256, size: source.size }),
        opts.signal,
      );
      // Time passed since the opening check (the claim, a wait, reading the bytes). Before the
      // bytes go to the producer: the reader still has access (a refusal is a denied item.get).
      await caller.recheck();
      // A build cancelled (the hub is stopping) before the call sends nothing and costs no attempt.
      opts.signal?.throwIfAborted();
    } catch (err) {
      await giveUp().catch(() => {});
      throw err;
    }
    // And the row is still this build's, and the item live; from here the lease is renewed on an
    // interval until the build is recorded (keepLease).
    if (!(await renewLease(db, rowId, leaseId, leaseMs))) return null;
    const keeper = keepLease(db, rowId, leaseId, leaseMs);
    try {
      return await produceAndStore(
        deps,
        opts,
        caller,
        key,
        source,
        rowId,
        leaseId,
        input,
        audit,
        lost,
        giveUp,
        keeper,
        produce,
      );
    } finally {
      await keeper.stop();
    }
  }
}

async function produceAndStore(
  deps: CoreDeps,
  opts: RenditionOptions,
  caller: RenditionCaller,
  key: RenditionKey,
  source: {
    item: { orgId: string; kind: "html" | "pdf" | "docx" | "xlsx"; dataClass: DataClass };
    mediaType: string;
  },
  rowId: string,
  leaseId: string,
  input: Uint8Array,
  audit: Audit,
  lost: () => Promise<null>,
  giveUp: () => Promise<unknown>,
  keeper: { state: { lost: boolean } },
  produce: RenditionProducer["produce"],
): Promise<RenditionResult | null> {
  const { db } = deps;
  const { producer } = opts;
  const orgId = source.item.orgId;
  const leaseMs = opts.leaseMs ?? RENDITION_LEASE_MS;
  const log = opts.log ?? console.log;

  const n = (buildsByProducer.get(producer) ?? 0) + 1;
  buildsByProducer.set(producer, n);
  // Counted before the call: a failed attempt may still be metered.
  log(
    `hub: rendition build: producer=${key.producer}@${key.producerVersion} kind=${key.kind} version=${key.versionId} bytes=${input.byteLength} (builds by this process: ${n})`,
  );
  // The bytes are about to leave the hub: the attempt is on record before the call, so a hub
  // that stops (or dies) mid-call still shows that they were sent. The outcome follows.
  if (producer.external) {
    try {
      await audit({ result: "dispatched", bytes: input.byteLength });
    } catch (err) {
      await giveUp().catch(() => {});
      throw err;
    }
    // The audit write may have waited: the last checks come after it, with nothing awaited
    // between them and the call. A refusal here sends nothing, and the trail says so.
    const abandon = async (reason: string) => {
      await giveUp().catch(() => {});
      await audit({ result: "abandoned", reason }).catch(() => {});
    };
    // The lease first, then authorization, then cancellation, checked synchronously: nothing is
    // awaited between the authorization and the call. Authorization is two statements
    // (itemAccessRefusal): the token's row (revoked, expired, its current scopes), then the item's
    // rule with the rank capped by those scopes. A token revoked, expired or narrowed in the one
    // round trip between them is not seen, and the bytes go to the producer once; so does any
    // change after the second. No lock is held into the call (a vendor call never runs inside a
    // transaction, C36), so this check narrows the window and cannot close it. Any error
    // here sends nothing and is recorded as abandoned.
    let refused: Awaited<ReturnType<RenditionCaller["accessRefusal"]>>;
    try {
      if (keeper.state.lost || !(await renewLease(db, rowId, leaseId, leaseMs))) {
        await audit({ result: "abandoned", reason: "lease_lost_or_item_deleted" }).catch(() => {});
        return null;
      }
      refused = await caller.accessRefusal();
    } catch (err) {
      await abandon("error");
      throw err;
    }
    if (refused) {
      await abandon(refused.reason ?? "access");
      throw refused.error;
    }
    if (opts.requireInteractiveHtml && source.item.kind === "html" && source.item.dataClass !== "working") {
      const [modeRow] = (await db.execute(sql`
        SELECT data_class, html_interactive FROM items
        WHERE org_id = ${orgId} AND id = ${key.itemId} AND deleted_at IS NULL`)) as unknown as {
        data_class: DataClass;
        html_interactive: boolean;
      }[];
      if (!modeRow || (modeRow.data_class !== "working" && !modeRow.html_interactive)) {
        await abandon("static_html");
        return { ...key, status: "not_allowed", dataClass: modeRow?.data_class ?? source.item.dataClass };
      }
    }
    if (opts.signal?.aborted) {
      await abandon("cancelled");
      throw opts.signal.reason ?? new Error("cancelled");
    }
  }
  let output: RenditionOutput;
  try {
    output = await produce({
      bytes: input,
      mediaType: source.mediaType,
      itemKind: source.item.kind,
      kind: key.kind,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    // The driver's message (redacted by it) is for the operator's log, not for last_error.
    // By kind and status only: a provider's message may quote the document, and logs are read
    // outside the item's access rule.
    if (err instanceof RenditionProducerError || err instanceof ViewerProviderError) {
      log(
        `hub: rendition build failed: producer=${key.producer}@${key.producerVersion} version=${key.versionId} kind=${err.kind} status=${err.status ?? "none"}`,
      );
    }
    if (opts.signal?.aborted) {
      return await recordFailure(
        deps,
        opts,
        key,
        rowId,
        leaseId,
        { kind: "unavailable", message: "the build was cancelled (the hub is stopping)" },
        audit,
        { stage: "cancelled" },
      );
    }
    return await recordFailure(deps, opts, key, rowId, leaseId, classify(err), audit);
  }
  try {
    assertBytes(output?.bytes, "rendition bytes");
    assertMediaType(output.mediaType);
  } catch {
    return await recordFailure(
      deps,
      opts,
      key,
      rowId,
      leaseId,
      { kind: "unavailable", message: "the producer's answer had no bytes or no valid media type" },
      audit,
    );
  }
  // Renewed once more now (the keeper also runs through the store); a row lost meanwhile is not
  // stored into.
  if (keeper.state.lost || !(await renewLease(db, rowId, leaseId, leaseMs))) return await lost();

  const cancelled = () =>
    recordFailure(
      deps,
      opts,
      key,
      rowId,
      leaseId,
      { kind: "unavailable", message: "the build was cancelled (the hub is stopping)" },
      audit,
      { stage: "cancelled" },
      // Only if the cancellation wins the row: a store that already committed keeps its outcome.
      { auditOnlyIfRecorded: true },
    );
  if (opts.signal?.aborted) return await cancelled();
  const readyResult = (sha: string): RenditionResult => ({
    ...key,
    status: "ready",
    renditionId: rowId,
    sha256: sha,
    size: output.bytes.byteLength,
    mediaType: output.mediaType,
    bytes: output.bytes,
    built: true,
    truncated: output.truncated === true,
  });
  let sha256: string;
  // Set once this build has decided what became of its store (below, in `finally`), and whether
  // it left the store behind, for the store's registry entry.
  let leftBehind = false;
  let endSection = () => {};
  const sectionDone = new Promise<void>((resolve) => {
    endSection = resolve;
  });
  try {
    const storing = withUploads(deps, {
      operation: "rendition.build",
      digests: digestsOf([output.bytes]),
      async check(tx) {
        // The item row FOR SHARE: deleteItem holds it FOR UPDATE, so it either ran first (and
        // removed this row) or waits for this transaction and then sees the blob to purge.
        const rows = (await tx.execute(sql`
          SELECT r.id FROM renditions r
          JOIN versions v ON v.org_id = r.org_id AND v.id = r.version_id
          JOIN items i ON i.org_id = v.org_id AND i.id = v.item_id
          WHERE r.id = ${rowId} AND r.lease_id = ${leaseId} AND r.status = 'pending' AND i.deleted_at IS NULL
          FOR SHARE OF i`)) as unknown as unknown[];
        if (rows.length === 0) throw new LeaseLost();
        return {
          ctx: null,
          orgId,
          blobs: [{ role: "rendition", bytes: output.bytes, mediaType: output.mediaType }],
        };
      },
      async commit(tx, _ctx, bindings) {
        const sha = bindings[0]?.sha256 as string;
        // The media type is the producer's, kept on the row: the blob row may be another
        // use's of the same bytes, with its media type.
        const done = (await tx.execute(sql`
          UPDATE renditions
          SET status = 'ready', blob_sha256 = ${sha}, media_type = ${storedMediaType(output)},
              lease_id = NULL, lease_until = NULL, last_error = NULL, retry_after = NULL
          WHERE id = ${rowId} AND lease_id = ${leaseId} AND status = 'pending'
          RETURNING id`)) as unknown as unknown[];
        if (done.length === 0) throw new LeaseLost();
        await audit(
          {
            result: "ready",
            sha256: sha,
            size: output.bytes.byteLength,
            ...(output.truncated === true ? { truncated: true } : {}),
          },
          tx,
        );
        return sha;
      },
    });
    // One entry in shutdown's settling registry, from here, before anything is awaited (R20 and
    // its review): it ends once the store has settled (its release included), this build has
    // decided what became of the store (the cancellation recorded or not), and, for a store left
    // behind that lost its row, the lost row is written. Nothing is added to the registry later.
    // Every part settles on its own (a put, a few statements); at shutdown the hub's 10 s force
    // timer bounds the wait in any case (apps/hub/src/server.ts).
    const storeSettled = storing.then(
      () => null,
      (err: unknown) => err,
    );
    settleBeforeShutdown(
      (async () => {
        const err = await storeSettled;
        await sectionDone;
        if (leftBehind && err instanceof LeaseLost) await lost();
      })(),
    );
    // A store that outlasts a cancellation (an S3 put may take minutes): the failed attempt is
    // recorded now, under the lease, so the row never stays pending; the late store then finds
    // the row is no longer its own (LeaseLost, audited as lost) and its upload is released.
    const signal = opts.signal;
    if (signal) {
      const stopped = new Promise<"cancelled">((resolve) => {
        if (signal.aborted) resolve("cancelled");
        else signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
      });
      const first = await Promise.race([
        storing.then(
          (v) => ({ v }),
          (e: unknown) => ({ e }),
        ),
        stopped,
      ]);
      if (first === "cancelled") {
        const recorded = await cancelled();
        if (recorded) {
          // Left behind: the registry entry above writes its lost row once it has settled.
          leftBehind = true;
          return recorded;
        }
        // The store won the row: its outcome stands (ready, or lost).
        try {
          sha256 = await storing;
        } catch (err) {
          if (err instanceof LeaseLost) return await lost();
          throw err;
        }
        return readyResult(sha256);
      }
      if ("e" in first) throw first.e;
      sha256 = first.v;
    } else {
      sha256 = await storing;
    }
  } catch (err) {
    if (err instanceof LeaseLost) return await lost();
    // The producer ran and its answer could not be stored: an attempt like a failed call,
    // backed off and audited, so the next reader does not call the producer again at once.
    log(
      `hub: rendition store failed: producer=${key.producer}@${key.producerVersion} kind=${key.kind} version=${key.versionId} (${errorName(err)})`,
    );
    try {
      return await recordFailure(
        deps,
        opts,
        key,
        rowId,
        leaseId,
        { kind: "unavailable", message: "the rendition could not be stored" },
        audit,
        { stage: "store" },
      );
    } catch {
      await giveUp().catch(() => {});
      await audit({ result: "failed", stage: "store" }).catch(() => {});
      throw err;
    }
  } finally {
    endSection();
  }
  return readyResult(sha256);
}

/**
 * Records a failed attempt (the producer was called): `failed`, the lease cleared, the attempt
 * counted, `retry_after` set, and the allowed `rendition.build` row, in one transaction. Null
 * when the row was lost meanwhile (the audit row is still written).
 */
async function recordFailure(
  deps: CoreDeps,
  opts: RenditionOptions,
  key: RenditionKey,
  rowId: string,
  leaseId: string,
  failure: { kind: RenditionProducerErrorKind; message: string },
  audit: Audit,
  detail: Record<string, unknown> = {},
  /** Write the audit row only when this failure was recorded on the row (it won the row). */
  only: { auditOnlyIfRecorded?: boolean } = {},
): Promise<RenditionResult | null> {
  const base = Math.max(0, opts.retry?.baseMs ?? RENDITION_RETRY_BASE_MS);
  const max = Math.max(base, opts.retry?.maxMs ?? RENDITION_RETRY_MAX_MS);
  const rejected = Math.max(0, opts.retry?.rejectedMs ?? RENDITION_REJECTED_RETRY_MS);
  // `attempts` on the right is the count before this failure: the first waits `base`.
  const delay =
    failure.kind === "rejected"
      ? msInterval(rejected)
      : sql`LEAST(${base}::double precision * power(2, attempts), ${max}::double precision) * interval '1 millisecond'`;
  // NUL out: Postgres refuses it in text, and the failure (and its audit row) must be recorded.
  const lastError = `${failure.kind}: ${failure.message}`.replaceAll("\u0000", "").slice(0, MAX_ERROR_LENGTH);
  const row = await deps.db.transaction(async (tx) => {
    const [updated] = (await tx.execute(sql`
      UPDATE renditions
      SET status = 'failed', lease_id = NULL, lease_until = NULL, attempts = attempts + 1,
          last_error = ${lastError}, retry_after = now() + ${delay}
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND status = 'pending'
      RETURNING attempts, (extract(epoch FROM retry_after) * 1000)::float8 AS retry_after_ms`)) as unknown as {
      attempts: number;
      retry_after_ms: number;
    }[];
    if (updated || !only.auditOnlyIfRecorded) {
      await audit(
        {
          result: "failed",
          errorKind: failure.kind,
          ...detail,
          ...(updated ? { attempt: updated.attempts } : {}),
        },
        tx,
      );
    }
    return updated;
  });
  if (!row) return null;
  return {
    ...key,
    status: "failed",
    renditionId: rowId,
    attempts: row.attempts,
    lastError,
    retryAfter: new Date(row.retry_after_ms),
  };
}

/**
 * Records that a ready rendition was handed to `principal`: an allowed `item.open`, the
 * content read it is, with the rendition in its detail (kind, producer, digest and
 * size, never its text). getOrBuildRendition does not write it, because only the surface knows
 * whether it delivered the text (a caller that gave up waiting delivers nothing). `detail` adds
 * the surface's own facts, for example that the text was cut short. The reader's access is
 * checked again first; a refusal throws the standard not-found error and writes no `item.open`.
 */
export async function recordRenditionRead(
  deps: CoreDeps,
  principal: Principal,
  rendition: Extract<RenditionResult, { status: "ready" }>,
  detail: Record<string, unknown> = {},
  /** The request's: aborted when the reader went away, and then no receipt is written. */
  signal?: AbortSignal,
): Promise<void> {
  const actor = await resolveActor(deps.db, principal);
  // The bytes were fetched after the store's last check: a sharing change meanwhile means the
  // text is not handed over (a denied item.get, the standard 404), as the store does.
  await recheckAccess(deps, actor, rendition.itemId);
  // Checked after the awaited checks, right before the receipt: nobody is there to receive it.
  if (signal?.aborted) throw new InvalidError("the request was closed before the answer");
  await writeAudit(deps.db, renditionReadAudit(actor, rendition, detail));
}

/** The allowed `item.open` of a delivered rendition (recordRenditionRead, recordItemGet). */
function renditionReadAudit(
  actor: Actor,
  rendition: Extract<RenditionResult, { status: "ready" }>,
  detail: Record<string, unknown>,
) {
  return {
    ...actorFields(actor),
    action: "item.open" as const,
    outcome: "allowed" as const,
    itemId: rendition.itemId,
    versionId: rendition.versionId,
    detail: {
      rendition: rendition.kind,
      producer: rendition.producer,
      producerVersion: rendition.producerVersion,
      sha256: rendition.sha256,
      size: rendition.size,
      ...detail,
    },
  };
}

/**
 * The last decision of MCP `get` and both of its receipts, in one transaction: access is
 * decided now and held until commit (requireCurrentAccess: the token's row FOR SHARE, then the
 * item's rule with the item row locked, as compareVersions does since C155); the item with its
 * comment counts and its versions are read under that lock, so the list holds the version the
 * item names current; then the allowed `item.get` and, for a ready rendition that is handed
 * over, the allowed `item.open`. A revocation, an expiry or a sharing change therefore lands
 * wholly before the answer (the standard not-found, one denied `item.get`, no allowed row) or
 * wholly after it (both receipts). `signal` (the request's): aborted once access is decided, the
 * caller has gone, and nothing is written.
 */
export async function recordItemGet(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  read: {
    rendition?: { result: Extract<RenditionResult, { status: "ready" }>; detail: Record<string, unknown> };
    signal?: AbortSignal;
  } = {},
): Promise<{ item: ItemView; versions: VersionView[] }> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank, meta } = await requireCurrentAccess(tx, actor, "item.get", itemId);
    const view = toItemView(item, rank, meta);
    view.commentCounts = await countThreads(tx, item.id);
    const versions = await loadVersionViews(tx, item.id);
    if (read.signal?.aborted) throw new InvalidError("the request was closed before the answer");
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "item.get",
      outcome: "allowed",
      itemId: item.id,
      versionId: item.currentVersionId,
      detail: { role: view.role },
    });
    if (read.rendition) {
      await writeAudit(tx, renditionReadAudit(actor, read.rendition.result, read.rendition.detail));
    }
    // The last statements, after the inserts (which may wait): the row lock holds a revocation
    // off, not the clock, so the token's expiry is judged again now; a refusal rolls both
    // receipts back (one denied item.get, token_expired). And a caller who went away while they
    // waited gets none either.
    await requireTokenUnexpiredNow(tx, actor, "item.get", itemId);
    if (read.signal?.aborted) throw new InvalidError("the request was closed before the answer");
    return { item: view, versions };
  });
}
