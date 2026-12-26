// The one module that talks to the hub. Same-origin only (the page CSP allows connect-src
// 'self'); the session is the dev cookie or the Cloudflare Access cookie, sent by the browser.
// Every non-GET carries `X-Hub-Request: 1` and a JSON content type (the hub's cross-site check
// for browser sessions; the browser adds Origin). Errors come back as ApiError, parsed from the
// hub's `{error:{code,message}}`. A 401 from any call tells the app it is signed out.

import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_ERROR_STATUS,
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MAX_BYTES,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_RENDER_HEADER,
  BRIDGE_UNAVAILABLE,
  BRIDGE_VIEWER_NOTICE_HEADER,
  type BridgeFileDownloadAnswer,
  type BridgeHttpAnswer,
  bridgeErrorBody,
  type CommentAnchor,
  decodeBridgeAnswer,
  isHeaderSafeMediaType,
  isSafeBridgeFileId,
} from "@artifact-hub/sandbox/client";
import type {
  AgentToken,
  Approval,
  ApprovalDecision,
  ApprovalList,
  ApprovalSummary,
  ArtifactFileList,
  AuditEvent,
  CapabilityChangeResult,
  Collection,
  CollectionRef,
  Comment,
  CommentActivity,
  CommentAnchors,
  CommentList,
  CreatedTokenResponse,
  DashboardSummary,
  DeviceCodeInfo,
  EditSession,
  GrantableRole,
  GuestInvite,
  HubConfig,
  Item,
  ItemListFilter,
  Me,
  OrgFeaturesResponse,
  PersonSuggestion,
  PresenceResponse,
  Render,
  RenderState,
  Sharing,
  Thread,
  User,
  Version,
  VersionComparison,
  ViewerSession,
  WorkingCopy,
  WorkingCopyStatus,
} from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Other fields of the error object (e.g. `current_version` on `working_copy_stale`). */
    readonly details: Record<string, unknown> = {},
    /** Parsed `Retry-After` header in seconds when present (e.g. `503 busy` on draft upload). */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }
}

export const NETWORK_ERROR_MESSAGE = "Could not reach the hub. Check your connection and try again.";

/** A readable message for an error the API (or the network) produced. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong.";
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RequestOptions {
  method?: Method;
  body?: unknown;
  signal?: AbortSignal;
  /** Include `X-Hub-Request: 1` even on GET requests (required by `docx-grant`). */
  hubRequest?: boolean;
  headers?: Record<string, string>;
}

export interface ApiClientOptions {
  fetch?: typeof fetch;
  /** Called on any 401 from the current session generation, before the error is thrown. */
  onUnauthorized?: () => void;
  /** Returns the current session generation so 401s from a superseded session cannot clear a newer one. */
  getSessionGeneration?: () => number;
}

/** Parses HTTP `Retry-After` (delta-seconds or HTTP-date) into non-negative seconds. */
export function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

/** Reads `{error:{code,message}}`; anything else becomes a generic error for the status. */
export async function toApiError(res: Response): Promise<ApiError> {
  let code = `http_${res.status}`;
  let message = res.status >= 500 ? "The hub had a problem. Try again." : `The hub answered ${res.status}.`;
  let details: Record<string, unknown> = {};
  const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get("retry-after"));
  try {
    const body = (await res.json()) as { error?: { code?: unknown; message?: unknown } };
    if (body && typeof body.error === "object" && body.error !== null) {
      const { code: c, message: m, ...rest } = body.error as Record<string, unknown>;
      if (typeof c === "string") code = c;
      if (typeof m === "string" && m) message = m;
      details = rest;
    }
  } catch {
    // not JSON: keep the generic message
  }
  return new ApiError(res.status, code, message, details, retryAfterSeconds);
}

const q = (params: Record<string, string | number | undefined | null>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
};

const enc = encodeURIComponent;

const BRIDGE_UNAVAILABLE_ANSWER: { readonly ok: false; readonly error: typeof BRIDGE_UNAVAILABLE } =
  Object.freeze({ ok: false, error: BRIDGE_UNAVAILABLE });
const BRIDGE_INVALID_PARAMS_ANSWER = Object.freeze({
  ok: false as const,
  error: bridgeErrorBody("invalid_params"),
});
/** The statuses a bridge answer is sent with (the errors table of the design, and 200). */
const BRIDGE_ANSWER_STATUSES: ReadonlySet<number> = new Set([200, ...Object.values(BRIDGE_ERROR_STATUS)]);

/**
 * At most `max` bytes of a response's body, or null: when its Content-Length is over `max`, or
 * the body goes on past it, the body is cancelled and not read further.
 */
async function readAtMost(res: Response, max: number): Promise<Uint8Array | null> {
  const declared = res.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > max)) {
    // Not awaited: a cancel need not settle for the answer to be given.
    void res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const currentGen = () => options.getSessionGeneration?.() ?? 0;
  const notify401 = (requestGen: number, signal?: AbortSignal) => {
    if (!signal?.aborted && currentGen() === requestGen) {
      options.onUnauthorized?.();
    }
  };

  async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const requestGen = currentGen();
    const method = opts.method ?? "GET";
    const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
    const init: RequestInit = { method, headers, credentials: "same-origin", cache: "no-store" };
    if (opts.signal) init.signal = opts.signal;
    if (method !== "GET") {
      headers["X-Hub-Request"] = "1";
      headers["Content-Type"] = "application/json";
      if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    } else if (opts.hubRequest) {
      headers["X-Hub-Request"] = "1";
    }
    let res: Response;
    try {
      res = await doFetch(path, init);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") throw err;
      throw new ApiError(0, "network", NETWORK_ERROR_MESSAGE);
    }
    if (!res.ok) {
      const error = await toApiError(res);
      if (res.status === 401) notify401(requestGen, opts.signal);
      throw error;
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async function readBridgeJsonAnswer(res: Response): Promise<BridgeHttpAnswer> {
    if (!BRIDGE_ANSWER_STATUSES.has(res.status)) {
      void res.body?.cancel().catch(() => {});
      return BRIDGE_UNAVAILABLE_ANSWER;
    }
    const bytes = await readAtMost(res, BRIDGE_ANSWER_MAX_BYTES);
    if (bytes === null) return BRIDGE_UNAVAILABLE_ANSWER;
    const answer = decodeBridgeAnswer(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    // Each answer has its own status: a success 200, an error its code's (the wire contract).
    const status = answer.ok
      ? 200
      : (BRIDGE_ERROR_STATUS as Readonly<Record<string, number>>)[answer.error.code];
    return res.status === status ? answer : BRIDGE_UNAVAILABLE_ANSWER;
  }

  return {
    request,

    me: (signal?: AbortSignal) => request<Me>("/api/me", signal ? { signal } : {}),
    config: (signal?: AbortSignal) => request<HubConfig>("/api/config", signal ? { signal } : {}),
    devSignIn: (email: string) =>
      request<{ type: "user"; user: User }>("/api/dev/session", { method: "POST", body: { email } }),
    devSignOut: () => request<{ signed_out: true }>("/api/dev/session", { method: "DELETE" }),

    dashboard: () => request<DashboardSummary>("/api/dashboard"),
    listItems: (cursor?: string | null, filter?: ItemListFilter) =>
      request<{ items: Item[]; next_cursor: string | null }>(
        `/api/items${q({
          limit: 50,
          cursor,
          q: filter?.q?.trim() || undefined,
          kind: filter?.kind || undefined,
          data_class: filter?.data_class || undefined,
          collection_id: filter?.collection_id || undefined,
          scope: filter?.scope || undefined,
          sort: filter?.sort || undefined,
          dir: filter?.dir || undefined,
          include: filter?.include || undefined,
        })}`,
      ),
    listCollections: () => request<{ collections: Collection[] }>("/api/collections"),
    createCollection: (name: string, description?: string) =>
      request<{ collection: Collection }>("/api/collections", {
        method: "POST",
        body: { name, ...(description ? { description } : {}) },
      }),
    deleteCollection: (id: string) =>
      request<{ deleted: true; id: string; items_unlinked: number }>(`/api/collections/${enc(id)}`, {
        method: "DELETE",
      }),
    updateItemCollections: (itemId: string, body: { add?: string[]; remove?: string[] }) =>
      request<{
        item_id: string;
        collections: CollectionRef[];
        changes: { added: string[]; removed: string[] };
      }>(`/api/items/${enc(itemId)}/collections`, { method: "PUT", body }),
    publishHtml: ({ title, html }: { title: string; html: string }) =>
      request<{ item: Pick<Item, "id"> }>("/api/items", {
        method: "POST",
        body: { kind: "html", title, html },
      }),
    getItem: (id: string) => request<{ item: Item }>(`/api/items/${enc(id)}`),
    renameItem: (id: string, title: string) =>
      request<{ item: Item; url: string }>(`/api/items/${enc(id)}`, { method: "PATCH", body: { title } }),
    deleteItem: (id: string) => request<{ deleted: true }>(`/api/items/${enc(id)}`, { method: "DELETE" }),
    listVersions: (id: string) => request<{ versions: Version[] }>(`/api/items/${enc(id)}/versions`),
    render: (id: string, versionId: string, signal?: AbortSignal) =>
      request<Render>(`/api/items/${enc(id)}/versions/${enc(versionId)}/render`, {
        signal,
        headers: { "X-Hub-Comment-Anchors": "1" },
      }),
    /** A new read-only DWS Viewer session for one PDF version (never cached). */
    viewerSession: (id: string, versionId: string, signal?: AbortSignal, opts: { recheck?: boolean } = {}) =>
      request<ViewerSession>(`/api/items/${enc(id)}/versions/${enc(versionId)}/viewer-session`, {
        method: "POST",
        // After a failed load: the hub may check whether DWS still has the document.
        ...(opts.recheck ? { body: { recheck: true } } : {}),
        ...(signal ? { signal } : {}),
      }),
    /**
     * An edit session on the item's working copy (PDF markup, editors and owners). The token is
     * a credential: it goes straight into the SDK, never into storage, logs or the query cache.
     */
    /**
     * `renewal`: the SDK's session expired; it names that session by the `session_ref` the hub
     * gave it, and the hub records a renewal if it agrees.
     */
    editSession: (
      id: string,
      signal?: AbortSignal,
      opts: { recheck?: boolean; renewal?: { sessionRef: string; workingCopyId: string } } = {},
    ) =>
      request<EditSession>(`/api/items/${enc(id)}/edit-session`, {
        method: "POST",
        ...(opts.recheck || opts.renewal
          ? {
              body: {
                ...(opts.recheck ? { recheck: true } : {}),
                ...(opts.renewal
                  ? {
                      renewal: true,
                      session_ref: opts.renewal.sessionRef,
                      // The copy it renews: a renewal for a copy that ended is refused, never a new copy.
                      working_copy_id: opts.renewal.workingCopyId,
                    }
                  : {}),
              },
            }
          : {}),
        ...(signal ? { signal } : {}),
      }),
    /** Saves the working copy as a new version; `overVersionId` saves over a newer version (stale). */
    /**
     * Saves the working copy as a new version; `overVersionId` saves over a newer version (stale).
     * `saveId` names this save attempt: asking again with it answers what that save did
     * (`/working-copy/saves`, which a hub from before save ids does not have).
     */
    saveWorkingCopy: (
      id: string,
      workingCopyId: string,
      opts: { overVersionId?: string; saveId: string; signal?: AbortSignal; asUser?: string },
    ) =>
      request<{ version: Version; working_copy: WorkingCopy; already_saved?: boolean }>(
        `/api/items/${enc(id)}/working-copy/saves`,
        {
          method: "POST",
          body: {
            working_copy_id: workingCopyId,
            save_id: opts.saveId,
            // The person the save was reserved for: the hub refuses it for anyone else.
            ...(opts.asUser ? { as_user: opts.asUser } : {}),
            ...(opts.overVersionId ? { over_version_id: opts.overVersionId } : {}),
          },
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      ),
    /** The item's working copy (editors and owners; no DWS call); `workingCopyId` asks about one. */
    /**
     * Renews the edit session on working copy `workingCopyId` (the SDK's expired), naming the
     * session it replaces. 409 working_copy_gone when that copy ended: never a new copy (a route
     * of its own: a hub without it answers 404).
     */
    renewEditSession: (id: string, workingCopyId: string, sessionRef: string) =>
      request<EditSession>(`/api/items/${enc(id)}/working-copy/${enc(workingCopyId)}/renewal`, {
        method: "POST",
        body: { session_ref: sessionRef },
      }),
    workingCopyStatus: (
      id: string,
      workingCopyId?: string,
      signal?: AbortSignal,
      saveId?: string,
      asUser?: string,
    ) =>
      request<WorkingCopyStatus>(
        `/api/items/${enc(id)}/working-copy${q({ working_copy_id: workingCopyId, save_id: saveId, as_user: asUser })}`,
        {
          ...(signal ? { signal } : {}),
        },
      ),
    /** Markup changes between two PDF versions (an audited read). */
    compare: (id: string, fromVersionId: string, toVersionId: string, signal?: AbortSignal) =>
      request<VersionComparison>(
        `/api/items/${enc(id)}/compare?from=${enc(fromVersionId)}&to=${enc(toVersionId)}`,
        signal ? { signal } : {},
      ),
    discardWorkingCopy: (id: string, workingCopyId: string) =>
      request<{ discarded: true }>(`/api/items/${enc(id)}/working-copy/${enc(workingCopyId)}`, {
        method: "DELETE",
      }),
    setRenderMode: (id: string, interactive: boolean) =>
      request<{ render: RenderState }>(`/api/items/${enc(id)}/render-mode`, {
        method: "PUT",
        body: { interactive },
      }),
    restore: (id: string, versionId: string) =>
      request<{ version: Version }>(`/api/items/${enc(id)}/restore`, {
        method: "POST",
        body: { version_id: versionId },
      }),

    sharing: (id: string) => request<Sharing>(`/api/items/${enc(id)}/grants`),
    share: (
      id: string,
      change: {
        people?: ({ email: string; role: GrantableRole } | { user_id: string; role: GrantableRole })[];
        remove_people?: string[];
        remove_user_ids?: string[];
        organisation?: GrantableRole | "off";
      },
    ) =>
      request<{
        changes?: {
          removed?: { email: string; removed: boolean }[];
          removed_user_ids?: { user_id: string; removed: boolean }[];
        };
        sharing: Sharing;
      }>(`/api/items/${enc(id)}/share`, { method: "POST", body: change }),

    /** People by name or email, for the share dialog. Not an item read; the hub does not audit it. */
    searchPeople: (query: string, signal?: AbortSignal) =>
      request<{ available: boolean; people: PersonSuggestion[] }>(
        `/api/people${q({ q: query })}`,
        signal ? { signal } : {},
      ),

    /** `views: "hide"` leaves out allowed item.get and comment.list rows (the hub pages over the rest). */
    audit: (id: string, cursor?: string | null, views: "show" | "hide" = "show") =>
      request<{ events: AuditEvent[]; next_cursor: string | null }>(
        `/api/items/${enc(id)}/audit${q({ limit: 50, cursor, views })}`,
      ),

    // Every list is audited by the hub as `comment.list`; writes return the whole thread.
    listComments: (id: string, cursor?: string | null, threadId?: string) =>
      request<CommentList>(
        `/api/items/${enc(id)}/comments${q({ status: "all", limit: 50, cursor, thread_id: threadId })}`,
      ),
    commentAnchors: (id: string, versionId: string, signal: AbortSignal) =>
      request<CommentAnchors>(`/api/items/${enc(id)}/versions/${enc(versionId)}/comment-anchors`, { signal }),
    /** Numbers only; not audited when allowed (unlike the list). Polled while the tab is visible. */
    commentActivity: (id: string) => request<CommentActivity>(`/api/items/${enc(id)}/comments/activity`),
    startThread: (
      id: string,
      input: { body: string; quote?: string; version_id?: string; anchor?: CommentAnchor },
    ) =>
      request<{ thread: Thread; comment: Comment }>(`/api/items/${enc(id)}/comments`, {
        method: "POST",
        body: input,
      }),
    reply: (id: string, threadId: string, body: string) =>
      request<{ thread: Thread; comment: Comment }>(
        `/api/items/${enc(id)}/comments/${enc(threadId)}/replies`,
        { method: "POST", body: { body } },
      ),
    /**
     * Resolve with `lastSeenComment` (the newest comment number on screen in the thread): the hub
     * refuses with 409 `thread_changed` when someone else commented after it. Reopen sends neither.
     */
    resolveThread: (id: string, threadId: string, lastSeenComment: number) =>
      request<{ thread: Thread }>(`/api/items/${enc(id)}/comments/${enc(threadId)}/resolved`, {
        method: "PUT",
        body: { resolved: true, last_seen_comment: lastSeenComment },
      }),
    reopenThread: (id: string, threadId: string) =>
      request<{ thread: Thread }>(`/api/items/${enc(id)}/comments/${enc(threadId)}/resolved`, {
        method: "PUT",
        body: { resolved: false },
      }),
    editComment: (id: string, threadId: string, commentId: string, body: string) =>
      request<{ thread: Thread }>(
        `/api/items/${enc(id)}/comments/${enc(threadId)}/comments/${enc(commentId)}`,
        { method: "PUT", body: { body } },
      ),
    deleteComment: (id: string, threadId: string, commentId: string) =>
      request<{ thread: Thread | null; revision: number }>(
        `/api/items/${enc(id)}/comments/${enc(threadId)}/comments/${enc(commentId)}`,
        { method: "DELETE" },
      ),
    deleteThread: (id: string, threadId: string) =>
      request<{ thread: null; revision: number }>(`/api/items/${enc(id)}/comments/${enc(threadId)}`, {
        method: "DELETE",
      }),

    // ---- Page access (step 3) ----
    /**
     * The owner approves or revokes the page's capabilities. Sent once per press: the route has
     * no precondition, so an approval sent again after a revocation approves again.
     */
    setCapabilities: (id: string, change: { approve: string[]; revoke: string[] }) =>
      request<CapabilityChangeResult>(`/api/items/${enc(id)}/capabilities`, {
        method: "PUT",
        body: { approve: change.approve, revoke: change.revoke },
      }),
    // ---- end page access ----

    // ---- The bridge (step 5) ----
    /**
     * One bridge call of a mount, to the hub's endpoint for the version a render mounted: `message`
     * is sent unchanged as the body (never written again, so not through `request`), with
     * `X-Hub-Request: 1`, the render's id in `X-Hub-Render` and a JSON content type. At most
     * BRIDGE_ANSWER_MAX_BYTES of the answer are read. Resolves with decodeBridgeAnswer of the
     * parsed body when it is exactly a bridge answer sent with its own status (a success with 200,
     * an error with its code's status, BRIDGE_ERROR_STATUS), and with `unavailable` for everything else: a 401 (which
     * also tells the app it is signed out), the hub's general 403, 404 and 5xx, a network failure,
     * an abort, an answer over the limit, one it cannot read. Never throws; never sends twice.
     */
    bridge: async (
      itemId: string,
      versionId: string,
      renderId: string,
      message: string,
      signal: AbortSignal,
      opts?: { viewerNotice?: boolean },
    ): Promise<BridgeHttpAnswer> => {
      const requestGen = currentGen();
      try {
        const headers: Record<string, string> = {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Hub-Request": "1",
          [BRIDGE_RENDER_HEADER]: renderId,
        };
        if (opts?.viewerNotice === true) headers[BRIDGE_VIEWER_NOTICE_HEADER] = "1";
        const res = await doFetch(`/api/items/${enc(itemId)}/versions/${enc(versionId)}/bridge`, {
          method: "POST",
          headers,
          body: message,
          credentials: "same-origin",
          cache: "no-store",
          signal,
        });
        if (res.status === 401) notify401(requestGen, signal);
        return await readBridgeJsonAnswer(res);
      } catch {
        return BRIDGE_UNAVAILABLE_ANSWER;
      }
    },

    /**
     * Uploads one file through the bridge (`files.add`). Sends raw bytes as
     * `application/octet-stream` with `X-Hub-File-Name` (URI-encoded) and optional
     * `X-Hub-File-Media-Type`; decodes the hub's JSON bridge answer strictly. Never throws.
     */
    bridgeAddFile: async (
      itemId: string,
      versionId: string,
      renderId: string,
      input: { name: string; mediaType?: string; data: Uint8Array },
      signal: AbortSignal,
    ): Promise<BridgeHttpAnswer> => {
      const requestGen = currentGen();
      try {
        if (input.mediaType !== undefined && !isHeaderSafeMediaType(input.mediaType)) {
          return BRIDGE_INVALID_PARAMS_ANSWER;
        }
        const headers: Record<string, string> = {
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
          "X-Hub-Request": "1",
          [BRIDGE_RENDER_HEADER]: renderId,
          [BRIDGE_FILE_NAME_HEADER]: encodeURIComponent(input.name),
        };
        if (input.mediaType !== undefined) {
          headers[BRIDGE_FILE_MEDIA_TYPE_HEADER] = input.mediaType;
        }
        const res = await doFetch(`/api/items/${enc(itemId)}/versions/${enc(versionId)}/bridge/files`, {
          method: "POST",
          headers,
          body: input.data as BodyInit,
          credentials: "same-origin",
          cache: "no-store",
          signal,
        });
        if (res.status === 401) notify401(requestGen, signal);
        return await readBridgeJsonAnswer(res);
      } catch {
        return BRIDGE_UNAVAILABLE_ANSWER;
      }
    },

    /**
     * Downloads one file through the bridge (`files.get`). Checks metadata headers and
     * Content-Length via `readAtMost` BEFORE buffering up to `maxBytes` (clamped to
     * BRIDGE_FILE_MAX_BYTES). Error responses are decoded strictly through `decodeBridgeAnswer`.
     * Never throws.
     */
    bridgeGetFile: async (
      itemId: string,
      versionId: string,
      renderId: string,
      fileId: string,
      signal: AbortSignal,
      maxBytes = BRIDGE_FILE_MAX_BYTES,
    ): Promise<BridgeFileDownloadAnswer> => {
      const requestGen = currentGen();
      try {
        if (!isSafeBridgeFileId(fileId)) {
          return BRIDGE_INVALID_PARAMS_ANSWER;
        }
        const res = await doFetch(
          `/api/items/${enc(itemId)}/versions/${enc(versionId)}/bridge/files/${enc(fileId)}`,
          {
            method: "GET",
            headers: {
              Accept: "application/octet-stream, application/json",
              [BRIDGE_RENDER_HEADER]: renderId,
            },
            credentials: "same-origin",
            cache: "no-store",
            signal,
          },
        );
        if (res.status === 401) notify401(requestGen, signal);
        if (res.status !== 200) {
          const answer = await readBridgeJsonAnswer(res);
          return answer.ok ? BRIDGE_UNAVAILABLE_ANSWER : answer;
        }
        const cap = Math.min(maxBytes, BRIDGE_FILE_MAX_BYTES);
        const idHeader = res.headers.get(BRIDGE_FILE_ID_HEADER);
        const rawName = res.headers.get(BRIDGE_FILE_NAME_HEADER);
        const mediaType = res.headers.get(BRIDGE_FILE_MEDIA_TYPE_HEADER);
        const rawSize = res.headers.get(BRIDGE_FILE_SIZE_HEADER);
        if (!idHeader || !rawName || !mediaType || !rawSize || !/^\d+$/.test(rawSize.trim())) {
          void res.body?.cancel().catch(() => {});
          return BRIDGE_UNAVAILABLE_ANSWER;
        }
        const declaredSize = Number(rawSize.trim());
        if (!Number.isSafeInteger(declaredSize) || declaredSize < 0 || declaredSize > cap) {
          void res.body?.cancel().catch(() => {});
          return BRIDGE_UNAVAILABLE_ANSWER;
        }
        let name: string;
        try {
          name = decodeURIComponent(rawName);
        } catch {
          void res.body?.cancel().catch(() => {});
          return BRIDGE_UNAVAILABLE_ANSWER;
        }
        const bytes = await readAtMost(res, declaredSize);
        if (bytes === null || bytes.byteLength !== declaredSize) {
          return BRIDGE_UNAVAILABLE_ANSWER;
        }
        return {
          ok: true,
          file: { id: idHeader, name, media_type: mediaType, size: declaredSize },
          bytes,
        };
      } catch {
        return BRIDGE_UNAVAILABLE_ANSWER;
      }
    },
    // ---- end bridge ----

    // ---- Stored files (Hub Files tab) ----
    listFiles: (id: string, cursor?: string | null, limit = 50) =>
      request<ArtifactFileList>(`/api/items/${enc(id)}/files${q({ limit, cursor })}`),
    deleteFile: (id: string, fileId: string) =>
      request<{ deleted: true }>(`/api/items/${enc(id)}/files/${enc(fileId)}`, { method: "DELETE" }),

    // ---- Version approvals / sign-offs ----
    updateVersionAlerts: (
      id: string,
      userId: string,
      change: { muted: boolean } | { dismiss_version_id: string },
    ) =>
      request<{ ok: true }>(`/api/items/${enc(id)}/version-alerts`, {
        method: "POST",
        body: { ...change, as_user: userId },
      }),
    listApprovals: (id: string, versionId?: string, opts?: { summaryOnly?: boolean; signal?: AbortSignal }) =>
      request<ApprovalList>(
        `/api/items/${enc(id)}/approvals${q({
          version_id: versionId,
          summary: opts?.summaryOnly ? "1" : undefined,
        })}`,
        opts?.signal ? { signal: opts.signal } : {},
      ),
    requestApproval: (id: string, input: { email: string; version_id?: string }) =>
      request<{ approval: Approval; summary?: ApprovalSummary }>(`/api/items/${enc(id)}/approvals`, {
        method: "POST",
        body: input,
      }),
    decideApproval: (id: string, approvalId: string, input: { decision: ApprovalDecision; note?: string }) =>
      request<{ approval: Approval; summary?: ApprovalSummary }>(
        `/api/items/${enc(id)}/approvals/${enc(approvalId)}/decide`,
        {
          method: "POST",
          body: input,
        },
      ),
    cancelApproval: (id: string, approvalId: string) =>
      request<{ approval: Approval; summary?: ApprovalSummary }>(
        `/api/items/${enc(id)}/approvals/${enc(approvalId)}`,
        {
          method: "DELETE",
        },
      ),

    // ---- External guest links ----
    listGuestInvites: (id: string) =>
      request<{ invites: GuestInvite[]; pinnable_version_id?: string | null }>(
        `/api/items/${enc(id)}/guests`,
      ),
    createGuestInvite: (
      id: string,
      input: {
        email: string;
        display_name?: string;
        expires_in_days?: number;
        allow_download?: boolean;
        watermark_text?: string | null;
        version_id?: string;
      },
    ) =>
      request<{ invite: GuestInvite; url: string }>(
        `/api/items/${enc(id)}/guests${input.version_id !== undefined ? "/pinned" : ""}`,
        {
          method: "POST",
          body: input,
        },
      ),
    resumeGuestInvite: (id: string, inviteId: string) =>
      request<{ invite: GuestInvite }>(`/api/items/${enc(id)}/guests/${enc(inviteId)}/resume`, {
        method: "POST",
        body: {},
      }),
    revokeGuestInvite: (id: string, inviteId: string) =>
      request<{ invite: GuestInvite }>(`/api/items/${enc(id)}/guests/${enc(inviteId)}`, {
        method: "DELETE",
      }),

    // ---- Org feature flags ----
    getOrgFeatures: () => request<OrgFeaturesResponse>("/api/org/features"),
    setOrgFeature: (key: string, enabled: boolean | null) =>
      request<OrgFeaturesResponse>("/api/org/features", {
        method: "PUT",
        body: { flag: key, enabled },
      }),

    // ---- OIDC sign-out, agent tokens & CLI device login ----
    oidcSignOut: () => request<{ ok: boolean }>("/auth/logout", { method: "POST" }),
    listTokens: () => request<{ tokens: AgentToken[] }>("/api/tokens"),
    createToken: (input: {
      name: string;
      scopes: string[];
      kind?: "delegated" | "service";
      expires_in_days?: number | null;
    }) => request<CreatedTokenResponse>("/api/tokens", { method: "POST", body: input }),
    revokeToken: (id: string) =>
      request<{ revoked: boolean }>(`/api/tokens/${enc(id)}`, { method: "DELETE" }),
    lookupDeviceCode: (code: string) => request<DeviceCodeInfo>(`/api/device/lookup?code=${enc(code)}`),
    resolveDeviceCode: (user_code: string, decision: "approve" | "deny") =>
      request<DeviceCodeInfo>("/api/device/resolve", {
        method: "POST",
        body: { user_code, decision },
      }),

    // ---- Live multi-user presence ----
    presenceHeartbeat: (id: string, mode: "viewing" | "editing" = "viewing", signal?: AbortSignal) =>
      request<PresenceResponse>(`/api/items/${enc(id)}/presence`, {
        method: "POST",
        body: { mode },
        ...(signal ? { signal } : {}),
      }),
    presenceLeave: (id: string) => {
      try {
        void doFetch(`/api/items/${enc(id)}/presence`, {
          method: "DELETE",
          headers: { "X-Hub-Request": "1" },
          credentials: "same-origin",
          keepalive: true,
        }).catch(() => {});
      } catch {
        // Best-effort unload leave; server TTL prunes within 45 s anyway.
      }
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** The original bytes of a version, as a normal navigation (the browser downloads it). */
export const downloadUrl = (itemId: string, versionId: string) =>
  `/api/items/${enc(itemId)}/versions/${enc(versionId)}/content?download=1`;

/** Same-origin inline PDF stream for read-only browser preview when DWS is not configured. */
export const inlinePdfUrl = (itemId: string, versionId: string) =>
  `/api/items/${enc(itemId)}/versions/${enc(versionId)}/pdf-inline`;

/** PDF snapshot rendition of a version. */
export const pdfRenditionUrl = (itemId: string, versionId: string) =>
  `/api/items/${enc(itemId)}/versions/${enc(versionId)}/pdf`;

/** PNG cover thumbnail rendition of a version. */
export const coverRenditionUrl = (itemId: string, versionId: string) =>
  `/api/items/${enc(itemId)}/versions/${enc(versionId)}/cover`;

/** One file saved by an HTML page, downloaded as an attachment (`Content-Disposition: attachment`). */
export const fileDownloadUrl = (itemId: string, fileId: string) =>
  `/api/items/${enc(itemId)}/files/${enc(fileId)}/content`;
