// Typed errors returned by every service. Callers (HTTP, MCP, CLI) map `code` to a status.

export type CoreErrorCode =
  | "not_found"
  | "forbidden"
  | "invalid"
  | "conflict"
  | "data_class_not_enabled"
  | "viewer_not_allowed"
  | "too_large"
  | "upload_expired"
  | "storage_busy"
  | "thread_changed"
  | "working_copy_conflict"
  | "docx_edit_conflict"
  | "state_conflict";

export abstract class CoreError extends Error {
  abstract readonly code: CoreErrorCode;
}

/**
 * The thing does not exist, OR the principal may not know that it exists.
 * The message never distinguishes the two cases.
 */
export class NotFoundError extends CoreError {
  readonly code = "not_found" as const;
  constructor(what = "item") {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

/** The principal can see the thing but may not perform this action on it. */
export class ForbiddenError extends CoreError {
  readonly code = "forbidden" as const;
  constructor(message = "forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** The request is malformed or violates a domain rule. */
export class InvalidError extends CoreError {
  readonly code = "invalid" as const;
  constructor(message: string) {
    super(message);
    this.name = "InvalidError";
  }
}

/** The requested change conflicts with existing state (e.g. a duplicate name). */
export class ConflictError extends CoreError {
  readonly code = "conflict" as const;
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/** The requested data class is switched off (`customer`). */
export class DataClassNotEnabledError extends CoreError {
  readonly code = "data_class_not_enabled" as const;
  constructor(readonly dataClass: string) {
    super(`data class '${dataClass}' is not enabled`);
    this.name = "DataClassNotEnabledError";
  }
}

/**
 * The item may be read, but its data class may not be copied to this external viewer's
 * provider (customer data never goes to infrastructure Legal has not accepted). Not
 * temporary: the original can still be downloaded.
 */
export class ViewerNotAllowedError extends CoreError {
  readonly code = "viewer_not_allowed" as const;
  constructor(
    readonly provider: string,
    readonly dataClass: string,
  ) {
    super(`data class '${dataClass}' is not copied to the viewer provider ${provider}`);
    this.name = "ViewerNotAllowedError";
  }
}

/** The thing exists and may be read, but is larger than the caller's limit for this channel. */
export class TooLargeError extends CoreError {
  readonly code = "too_large" as const;
  constructor(
    readonly size: number,
    readonly limit: number,
  ) {
    super(`${size} bytes is over the limit of ${limit} bytes`);
    this.name = "TooLargeError";
  }
}

/**
 * An upload took longer than the purge's staleness threshold, so its reservation was expired
 * and the bytes may already have been deleted. Nothing was created; the request can be
 * retried as it is.
 */
export class UploadExpiredError extends CoreError {
  readonly code = "upload_expired" as const;
  constructor() {
    super("the upload took too long and its reservation expired; nothing was saved, retry the request");
    this.name = "UploadExpiredError";
  }
}

/**
 * The bytes being stored are, at this moment, being deleted from object storage by a purge
 * (their previous copy was no longer referenced), and the purge did not finish within the
 * wait. Nothing was saved; the request can be retried as it is.
 */
export class StorageBusyError extends CoreError {
  readonly code = "storage_busy" as const;
  constructor() {
    super("identical content is being removed from storage right now; nothing was saved, retry the request");
    this.name = "StorageBusyError";
  }
}

/**
 * A resolve with `last_seen_comment` found a comment in the thread that the caller did not
 * write and has not seen: numbered above the one they named, not deleted. Nothing changed. The
 * message names the newest such comment's number (never its text); read the thread, then
 * resolve again if the point is still settled. Or (`reopen`) it found an unanswered reopen
 * by someone else numbered above the one they named; `newestUnseen` is then the reopen's number.
 */
export class ThreadChangedError extends CoreError {
  readonly code = "thread_changed" as const;
  constructor(
    /** The newest unseen comment's number, or the unseen reopen's. */
    readonly newestUnseen: number,
    /** How many comments the caller has not seen (0 for a reopen). */
    readonly unseen: number,
    /** The thread was reopened without a reply after the one they named. */
    readonly reopen = false,
  ) {
    super(
      reopen
        ? `the thread was reopened (#${newestUnseen}) after the one you saw; read the thread, then resolve again`
        : unseen === 1
          ? `comment #${newestUnseen} was added after the one you saw; read the thread, then resolve again`
          : `${unseen} comments, the newest #${newestUnseen}, were added after the one you saw; read the thread, then resolve again`,
    );
    this.name = "ThreadChangedError";
  }
}

/**
 * PDF markup (services/working-copies.ts): the working copy is not in a state that allows the
 * request. Nothing changed. `reason`:
 * - `stale`: the item's current version is not the copy's base (someone published, added or
 *   restored a version since); a save must name the current version it saves over;
 * - `save_in_progress`: another save of this copy is running;
 * - `busy`: the copy is being created or moved to a new document; ask again shortly;
 * - `gone`: the copy was ended or replaced (discarded, re-keyed, lost); open the editor again;
 * - `limit`: DWS_MAX_WORKING_COPIES working copies exist; save or discard one first;
 * - `unstable`: the copy kept changing while it was exported; save again;
 * - `save_stopped`: the save's request ended, or it ran out of time, before it was recorded.
 */
export type WorkingCopyConflictReason =
  | "stale"
  | "save_in_progress"
  | "busy"
  | "gone"
  | "limit"
  | "unstable"
  | "save_stopped";

export class WorkingCopyConflictError extends CoreError {
  readonly code = "working_copy_conflict" as const;
  constructor(
    readonly reason: WorkingCopyConflictReason,
    message: string,
    /** For `stale`: the item's current version. */
    readonly currentVersion: { id: string; number: number } | null = null,
    /**
     * For `limit`: the items holding working copies that the person can open (id and title),
     * and how many others hold one. Never the title of an item they cannot open.
     */
    readonly holders: { items: { id: string; title: string }[]; others: number } | null = null,
  ) {
    super(message);
    this.name = "WorkingCopyConflictError";
  }
}

/**
 * DOCX editing & optimistic concurrency conflicts (services/docx-edit.ts & services/items.ts).
 * Every reason maps to HTTP 409 in apps/hub/src/errors.ts.
 */
export type DocxEditConflictReason =
  | "edit_locked"
  | "edit_locked_by_you"
  | "edit_finalized"
  | "lease_changed"
  | "lease_lost"
  | "base_mismatch"
  | "baseline_conflict"
  | "baseline_missing"
  | "draft_conflict"
  | "draft_stale"
  | "draft_behind"
  | "version_moved"
  | "stale_base";

export interface DocxEditHolder {
  id: string;
  name: string;
  email: string;
}

export type DocxEditCurrentState =
  | { status: "unlocked" }
  | { status: "locked_by_you"; leaseId: string; startedAt: Date; leaseExpiresAt: Date }
  | {
      status: "locked";
      holder: DocxEditHolder;
      startedAt: Date;
      leaseExpiresAt: Date;
      leaseId?: string;
    };

export interface DocxEditConflictDetails {
  holder?: DocxEditHolder;
  startedAt?: Date;
  leaseExpiresAt?: Date;
  /** Present on `edit_locked_by_you`, and on `edit_locked` ONLY for owners on `acquire`. */
  leaseId?: string;
  /** For `edit_finalized`: the version created by finalisation, or null if unchanged. */
  versionId?: string | null;
  /** For `lease_changed`: the current lock state on the item. */
  currentState?: DocxEditCurrentState;
  /** For `draft_stale` and `draft_behind`: the latest acknowledged draft_seq (may be 0). */
  currentSeq?: number;
  /** For `version_moved` and `stale_base`: the item's current version (or null). */
  currentVersion?: { id: string; number: number } | null;
}

export class DocxEditConflictError extends CoreError {
  readonly code = "docx_edit_conflict" as const;
  readonly holder?: DocxEditHolder;
  readonly startedAt?: Date;
  readonly leaseExpiresAt?: Date;
  readonly leaseId?: string;
  readonly versionId?: string | null;
  readonly currentState?: DocxEditCurrentState;
  readonly currentSeq?: number;
  readonly currentVersion?: { id: string; number: number } | null;

  constructor(
    readonly reason: DocxEditConflictReason,
    message: string,
    details: DocxEditConflictDetails = {},
  ) {
    super(message);
    this.name = "DocxEditConflictError";
    if (details.holder !== undefined) this.holder = details.holder;
    if (details.startedAt !== undefined) this.startedAt = details.startedAt;
    if (details.leaseExpiresAt !== undefined) this.leaseExpiresAt = details.leaseExpiresAt;
    if (details.leaseId !== undefined) this.leaseId = details.leaseId;
    if (details.versionId !== undefined) this.versionId = details.versionId;
    if (details.currentState !== undefined) this.currentState = details.currentState;
    if (details.currentSeq !== undefined) this.currentSeq = details.currentSeq;
    if (details.currentVersion !== undefined) this.currentVersion = details.currentVersion;
  }
}

/** Optimistic concurrency mismatch (`if_version`) on an artifact state write or delete. */
export class StateConflictError extends CoreError {
  readonly code = "state_conflict" as const;
  constructor(
    readonly currentVersion: number,
    message = `state key version conflict (current version is ${currentVersion})`,
  ) {
    super(message);
    this.name = "StateConflictError";
  }
}
