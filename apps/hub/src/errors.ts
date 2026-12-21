// One error body for every failure: {"error":{"code","message"}}.

import {
  CoreError,
  type DocxEditConflictError,
  type DocxEditConflictReason,
  type DocxEditCurrentState,
  type StateConflictError,
  type WorkingCopyConflictError,
  type WorkingCopyConflictReason,
} from "@artifact-hub/core";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";

export type ErrorCode =
  | "unauthenticated"
  | "forbidden"
  | "feature_disabled"
  | "not_found"
  | "invalid"
  | "conflict"
  | "too_large"
  | "unsupported_media_type"
  | "method_not_allowed"
  | "misdirected_request"
  | "not_implemented"
  | "data_class_not_enabled"
  | "cannot_render_static"
  | "unavailable"
  | "upload_expired"
  | "storage_busy"
  | "too_many_waits"
  | "thread_changed"
  | "too_many_waits_for_caller"
  | "too_many_searches"
  | "too_many_compares"
  | "rate_limited"
  | "access_denied"
  | "expired_token"
  | "invalid_grant"
  | "viewer_unavailable"
  | "viewer_misconfigured"
  | "viewer_cannot_open"
  | "viewer_not_configured"
  | "viewer_not_allowed"
  | "slack_post_refused"
  | "slack_unavailable"
  | "slack_unconfirmed"
  | "working_copy_stale"
  | "save_in_progress"
  | "working_copy_busy"
  | "working_copy_gone"
  | "working_copy_limit"
  | "working_copy_unstable"
  | "working_copy_save_stopped"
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
  | "stale_base"
  | "account_changed"
  | "busy"
  | "deadline_exceeded"
  | "render_required"
  | "connector_unavailable"
  | "state_conflict"
  | "internal";

/** PDF markup conflicts (core WorkingCopyConflictError): every one is 409, nothing changed. */
export const WORKING_COPY_CONFLICT_CODES: Record<WorkingCopyConflictReason, ErrorCode> = {
  stale: "working_copy_stale",
  save_in_progress: "save_in_progress",
  busy: "working_copy_busy",
  gone: "working_copy_gone",
  limit: "working_copy_limit",
  unstable: "working_copy_unstable",
  save_stopped: "working_copy_save_stopped",
};

/** DOCX edit-session & optimistic concurrency conflicts (core DocxEditConflictError): every one is 409. */
export const DOCX_EDIT_CONFLICT_CODES: Record<DocxEditConflictReason, ErrorCode> = {
  edit_locked: "edit_locked",
  edit_locked_by_you: "edit_locked_by_you",
  edit_finalized: "edit_finalized",
  lease_changed: "lease_changed",
  lease_lost: "lease_lost",
  base_mismatch: "base_mismatch",
  baseline_conflict: "baseline_conflict",
  baseline_missing: "baseline_missing",
  draft_conflict: "draft_conflict",
  draft_stale: "draft_stale",
  draft_behind: "draft_behind",
  version_moved: "version_moved",
  stale_base: "stale_base",
};

function serializeDocxCurrentState(state: DocxEditCurrentState): Record<string, unknown> {
  switch (state.status) {
    case "unlocked":
      return { status: "unlocked" };
    case "locked_by_you":
      return {
        status: "locked_by_you",
        lease_id: state.leaseId,
        started_at: state.startedAt.toISOString(),
        lease_expires_at: state.leaseExpiresAt.toISOString(),
      };
    case "locked":
      return {
        status: "locked",
        holder: { id: state.holder.id, name: state.holder.name, email: state.holder.email },
        started_at: state.startedAt.toISOString(),
        lease_expires_at: state.leaseExpiresAt.toISOString(),
        ...(state.leaseId !== undefined ? { lease_id: state.leaseId } : {}),
      };
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    /** Extra response headers (e.g. Retry-After). */
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const unauthenticated = () => new HttpError(401, "unauthenticated", "authentication required");
export const tooLarge = (what = "request body") => new HttpError(413, "too_large", `${what} is too large`);
export const invalid = (message: string) => new HttpError(400, "invalid", message);

/**
 * Every API 404 has this exact body, whatever the reason (missing id, no access, deleted,
 * unknown route). Browser navigation errors depend only on URL shape, never on item data.
 */
export const NOT_FOUND_BODY = { error: { code: "not_found", message: "not found" } } as const;

export function errorBody(code: ErrorCode, message: string) {
  return { error: { code, message } };
}

/** Maps any thrown value to a status and body. Unknown errors become a bare 500. */
export function toErrorResponse(err: unknown): {
  status: ContentfulStatusCode;
  body: unknown;
  headers?: Record<string, string>;
} {
  if (err instanceof HttpError) {
    if (err.status === 404) return { status: 404, body: NOT_FOUND_BODY };
    return { status: err.status, body: errorBody(err.code, err.message), headers: err.headers };
  }
  if (err instanceof CoreError) {
    switch (err.code) {
      case "not_found":
        return { status: 404, body: NOT_FOUND_BODY };
      case "forbidden":
        return { status: 403, body: errorBody("forbidden", err.message) };
      case "invalid":
        return { status: 400, body: errorBody("invalid", err.message) };
      case "conflict":
        return { status: 409, body: errorBody("conflict", err.message) };
      case "data_class_not_enabled":
        return { status: 422, body: errorBody("data_class_not_enabled", err.message) };
      case "viewer_not_allowed":
        // Not temporary (never a 503): the item's data class is not sent to that provider.
        return { status: 403, body: errorBody("viewer_not_allowed", err.message) };
      case "too_large":
        return { status: 413, body: errorBody("too_large", err.message) };
      case "upload_expired":
        // Nothing was saved and the same request can be sent again.
        return { status: 503, body: errorBody("upload_expired", err.message) };
      case "storage_busy":
        // A purge was deleting identical bytes; nothing was saved and the request can be retried.
        return { status: 503, body: errorBody("storage_busy", err.message) };
      case "thread_changed":
        // A resolve's last_seen_comment precondition failed: nothing changed; read the thread.
        return { status: 409, body: errorBody("thread_changed", err.message) };
      case "working_copy_conflict": {
        // Nothing changed. A stale copy also names the item's current version, which a save over
        // it must name.
        const w = err as WorkingCopyConflictError;
        const body = errorBody(WORKING_COPY_CONFLICT_CODES[w.reason], w.message);
        return {
          status: 409,
          body: {
            error: {
              ...body.error,
              ...(w.currentVersion
                ? { current_version: { id: w.currentVersion.id, number: w.currentVersion.number } }
                : {}),
              // A full cap: the items holding markup that this person can open, and a count of
              // the rest (never their titles).
              ...(w.holders
                ? {
                    items: w.holders.items.map((i) => ({ id: i.id, title: i.title })),
                    other_items: w.holders.others,
                  }
                : {}),
            },
          },
        };
      }
      case "docx_edit_conflict": {
        // Branch explicitly by reason / !== undefined (never truthy checks) so falsy/nullable
        // values (`current_seq: 0`, `version: null`, `current_version: null`) always serialize,
        // and `lease_id` on `edit_locked` is emitted only when present (owners on acquire).
        const d = err as DocxEditConflictError;
        const base = errorBody(DOCX_EDIT_CONFLICT_CODES[d.reason], d.message).error;
        let extra: Record<string, unknown> = {};
        switch (d.reason) {
          case "edit_locked":
            extra = {
              ...(d.holder !== undefined
                ? { holder: { id: d.holder.id, name: d.holder.name, email: d.holder.email } }
                : {}),
              ...(d.startedAt !== undefined ? { started_at: d.startedAt.toISOString() } : {}),
              ...(d.leaseExpiresAt !== undefined ? { lease_expires_at: d.leaseExpiresAt.toISOString() } : {}),
              ...(d.leaseId !== undefined ? { lease_id: d.leaseId } : {}),
            };
            break;
          case "edit_locked_by_you":
            extra = {
              ...(d.leaseId !== undefined ? { lease_id: d.leaseId } : {}),
              ...(d.startedAt !== undefined ? { started_at: d.startedAt.toISOString() } : {}),
              ...(d.leaseExpiresAt !== undefined ? { lease_expires_at: d.leaseExpiresAt.toISOString() } : {}),
            };
            break;
          case "edit_finalized":
            extra = { version: d.versionId !== undefined ? d.versionId : null };
            break;
          case "lease_changed":
            extra =
              d.currentState !== undefined
                ? { current_state: serializeDocxCurrentState(d.currentState) }
                : {};
            break;
          case "draft_stale":
          case "draft_behind":
            extra = d.currentSeq !== undefined ? { current_seq: d.currentSeq } : {};
            break;
          case "version_moved":
          case "stale_base":
            extra = {
              current_version:
                d.currentVersion !== undefined && d.currentVersion !== null
                  ? { id: d.currentVersion.id, number: d.currentVersion.number }
                  : null,
            };
            break;
          case "lease_lost":
          case "base_mismatch":
          case "baseline_conflict":
          case "baseline_missing":
          case "draft_conflict":
            break;
        }
        return { status: 409, body: { error: { ...base, ...extra } } };
      }
      case "state_conflict": {
        const s = err as StateConflictError;
        return {
          status: 409,
          body: {
            error: {
              ...errorBody("state_conflict", s.message).error,
              current_version: s.currentVersion,
            },
          },
        };
      }
    }
  }
  if (err instanceof ZodError) {
    const message = err.issues
      .slice(0, 5)
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    return { status: 400, body: errorBody("invalid", message || "invalid request") };
  }
  return { status: 500, body: errorBody("internal", "internal error") };
}
