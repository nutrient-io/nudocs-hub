// The Slack Web API client. Modelled on the DWS driver (viewerstore/dws.ts): the bot
// token comes from the environment through `slackFromEnv`, is held in a private field, and never
// enters the hub's config object, a log line, an error or a response. Error messages are built
// from the method name, the HTTP status and Slack's own error code, then redacted, so they never
// contain the token or anything shaped like a Slack token.
//
// Only the methods the hub calls are here. The hub depends on the `SlackApi` interface; tests
// drive the real client against a fake Slack (packages/core/test/fake-slack.ts). CI never calls
// Slack.

import { stripTrailingSlashes } from "../url.js";
import { SlackSignatureVerifier } from "./signature.js";

export const SLACK_DEFAULT_API_URL = "https://slack.com/api";

/** The environment variables `slackFromEnv` reads, and the only ones. */
export const SLACK_ENV_VARS = ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "SLACK_API_URL"] as const;

/** Entries asked for per page of `conversations.members` and `users.list` (Slack recommends at most 200). */
export const SLACK_PAGE_SIZE = 200;
/** Most pages one `users.list` sweep follows (20 000 people). */
export const SLACK_USERS_MAX_PAGES = 100;

export type SlackApiErrorKind =
  /** The channel or user does not exist, or the bot cannot see it. */
  | "not_found"
  /** The token was refused, revoked, or lacks a scope. */
  | "auth"
  /** HTTP 429. `retryAfterSeconds` says when to try again. */
  | "rate_limited"
  /** Slack answered `ok: false` with another error code. */
  | "rejected"
  /** Network failure, timeout, 5xx, or an answer that cannot be read. */
  | "unavailable";

const NOT_FOUND_CODES = new Set(["channel_not_found", "user_not_found", "users_not_found", "not_in_channel"]);
const AUTH_CODES = new Set([
  "not_authed",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "no_permission",
  "missing_scope",
  "not_allowed_token_type",
  "ekm_access_denied",
]);

/** A failed Slack call. The message names the method, the status and Slack's error code; never a token. */
export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly kind: SlackApiErrorKind,
    readonly code: string | null,
    readonly status: number | null,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "SlackApiError";
  }
}

// Refusals that will not change by trying again, by what they are about. Slack's error codes as
// docs.slack.dev lists them for chat.postMessage and chat.update (not seen against live Slack).
const CONVERSATION_GONE_CODES = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "thread_not_found",
]);
const MESSAGE_REFUSED_CODES = new Set([
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_too_long",
  "msg_blocks_too_long",
  "no_text",
  "message_not_found",
  "cant_update_message",
  "edit_window_closed",
]);

/**
 * Whether a failed call is a refusal that trying again cannot change, and of what: the
 * `conversation` (archived, gone, the bot removed, the thread's first message deleted) or this one
 * `message` (Slack will not take it, or the message to replace is gone). Null for everything that
 * may pass later: an outage, a rate limit, a refused token, and any code not listed here.
 */
export function slackPermanentRefusal(
  err: unknown,
): { scope: "conversation" | "message"; code: string } | null {
  if (!(err instanceof SlackApiError) || err.code === null) return null;
  if (err.kind !== "not_found" && err.kind !== "rejected") return null;
  const code = err.code.split(/\s/)[0] as string;
  if (CONVERSATION_GONE_CODES.has(code)) return { scope: "conversation", code };
  if (MESSAGE_REFUSED_CODES.has(code)) return { scope: "message", code };
  return null;
}

const CONVERSATION_REPLIES_REPAIRABLE_CODES = new Set([
  "access_denied",
  "team_access_not_granted",
  "not_in_channel",
]);
const CONVERSATION_REPLIES_PERMANENT_CODES = new Set(["method_not_supported_for_channel_type"]);

/**
 * Classifies non-transient `conversations.replies` failures:
 * - `repairable: true` for token/scope/permission/membership refusals (`missing_scope`,
 *   `invalid_auth`, `access_denied`, `team_access_not_granted`, `not_in_channel`, etc.) that
 *   should pause without spinning but allow bounded recovery once credentials/membership are
 *   repaired or the comment/item is deleted;
 * - `repairable: false` for permanent channel/thread/channel-type refusals (`channel_not_found`,
 *   `is_archived`, `thread_not_found`, `method_not_supported_for_channel_type`).
 */
export function slackRecoveryRefusal(err: unknown): { code: string; repairable: boolean } | null {
  if (err instanceof SlackApiError && err.code !== null) {
    const word = err.code.split(/\s/)[0] as string;
    if (CONVERSATION_REPLIES_REPAIRABLE_CODES.has(word)) return { code: word, repairable: true };
    if (CONVERSATION_REPLIES_PERMANENT_CODES.has(word)) return { code: word, repairable: false };
  }
  const permanent = slackPermanentRefusal(err);
  if (permanent) return { code: permanent.code, repairable: false };
  if (!(err instanceof SlackApiError)) return null;
  if (err.kind === "auth") {
    return { code: err.code ? (err.code.split(/\s/)[0] as string) : "auth", repairable: true };
  }
  return null;
}
// `internal_error` and `fatal_error` as docs.slack.dev's method reference describes them for
// chat.postMessage, its service-wide `service_unavailable` and `request_timeout`, and this
// client's own `unknown_error` for an `ok: false` answer with no code (not seen against live
// Slack).
const OUTCOME_UNKNOWN_CODES = new Set([
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
  "unknown_error",
]);

/**
 * Whether a failed call that would create something (a post) leaves its outcome unknown: Slack
 * may have done it. True for anything that is not a SlackApiError, for `unavailable` (a timeout,
 * a network error, a 5xx, an answer that cannot be read) and for a `rejected` answer whose code is
 * in OUTCOME_UNKNOWN_CODES. False only for answers that establish Slack took nothing: `not_found`,
 * `auth`, `rate_limited`, and the other `rejected` codes.
 */
export function slackOutcomeUnknown(err: unknown): boolean {
  if (!(err instanceof SlackApiError)) return true;
  if (err.kind === "unavailable") return true;
  if (err.kind !== "rejected") return false;
  return err.code === null || OUTCOME_UNKNOWN_CODES.has(err.code.split(/\s/)[0] as string);
}

/** A Slack member as the hub needs it. Fields Slack leaves out are false or null. */
export interface SlackUser {
  id: string;
  teamId: string | null;
  deleted: boolean;
  isBot: boolean;
  /** `is_restricted` or `is_ultra_restricted`: a multi- or single-channel guest. */
  isGuest: boolean;
  /** `is_stranger`: a member of another workspace seen through a shared channel. */
  isStranger: boolean;
  /** `profile.email`, lower-cased; null without `users:read.email` or when Slack has none. */
  email: string | null;
  realName: string;
  displayName: string;
  /** Epoch seconds when Slack reports the user profile was last modified (`user.updated`), if present. */
  updated?: number | null;
}

export interface SlackConversation {
  id: string;
  /** Any of `is_shared`, `is_ext_shared`, `is_org_shared`, `is_pending_ext_shared`. */
  shared: boolean;
  /** With `include_num_members`; null when Slack leaves it out (for example in direct messages). */
  numMembers: number | null;
  isIm: boolean;
  isMpim: boolean;
  /**
   * A public channel: every full member of the workspace can read and search it without joining,
   * so its audience is the workspace, not its member list. True unless Slack marks the
   * conversation private (`is_private`, `is_group`, `is_im`, `is_mpim`); a conversation Slack
   * does not describe counts as public, the stricter reading.
   */
  isPublic: boolean;
}

/** Where an unfurl goes: a posted message, or (not used by the hub) a composer preview. */
export type SlackUnfurlTarget = { channel: string; ts: string } | { unfurlId: string; source: string };

/** One unfurl: Block Kit blocks for one URL. */
export interface SlackUnfurl {
  blocks: unknown[];
}

/** Optional Slack message metadata attached on `chat.postMessage` and read back via `conversations.replies`. */
export interface SlackMessageMetadata {
  eventType: string;
  eventPayload: Record<string, string | number | boolean>;
}

/** A message the hub posts or replaces: Block Kit blocks and the notification text Slack shows without them. */
export interface SlackMessage {
  text: string;
  blocks: unknown[];
  metadata?: SlackMessageMetadata;
}

export interface SlackThreadReplyMessage {
  ts: string;
  user: string | null;
  botId: string | null;
  text: string;
  metadata: { eventType: string; eventPayload: Record<string, unknown> } | null;
}

export interface SlackCallOptions {
  signal?: AbortSignal;
  /** Absolute epoch ms deadline (evaluated against client clock) for the full operation. */
  deadlineMs?: number;
}

export interface SlackApi {
  conversationInfo(channel: string, opts?: SlackCallOptions): Promise<SlackConversation>;
  /**
   * The conversation's member ids, following pages until `max` is passed. `complete: false` when
   * there were more than `max` (the list is then cut).
   */
  conversationMembers(
    channel: string,
    max: number,
    opts?: SlackCallOptions,
  ): Promise<{ members: string[]; complete: boolean }>;
  userInfo(user: string, opts?: SlackCallOptions): Promise<SlackUser>;
  /** The member with this email (`users.lookupByEmail`), or null when Slack has none. */
  lookupUserByEmail(email: string): Promise<SlackUser | null>;
  /** Every member of the workspace, deactivated ones included. `complete: false` past the page bound. */
  listUsers(opts?: SlackCallOptions): Promise<{ users: SlackUser[]; complete: boolean }>;
  unfurl(target: SlackUnfurlTarget, unfurls: Record<string, SlackUnfurl>): Promise<void>;
  /** The bot's own user id (`auth.test`). */
  botUserId(): Promise<string>;
  /**
   * Posts a message (in a thread when `threadTs` is given) with links and media not unfurled and
   * no mention parsing; returns its `ts`.
   */
  postMessage(channel: string, message: SlackMessage, threadTs?: string): Promise<string>;
  /** Replaces a message the bot posted. */
  updateMessage(channel: string, ts: string, message: SlackMessage): Promise<void>;
  /** Lists messages in a Slack thread (`conversations.replies`), bounded by pages. */
  conversationReplies?(
    channel: string,
    threadTs: string,
    opts?: { oldest?: string; cursor?: string; maxPages?: number; onPage?: () => Promise<void> },
  ): Promise<{
    messages: SlackThreadReplyMessage[];
    complete: boolean;
    nextCursor: string | null;
    rateLimited?: boolean;
  }>;
  /** Removes any Slack token (and this client's own token) from a string before it is logged. */
  redact(text: string): string;
}

export interface SlackWebClientOptions {
  /** The bot token (`xoxb-…`). */
  token: string;
  /** Default https://slack.com/api. Tests point it at a fake Slack. */
  baseUrl?: string;
  /** Per request. Default 15 000 ms. */
  timeoutMs?: number;
  /** Test seam. */
  fetch?: typeof fetch;
  /** Test seam: current wall clock in milliseconds. */
  now?: () => number;
}

const TOKEN_SHAPE = /xox[a-z]-[A-Za-z0-9-]{4,}|xapp-[A-Za-z0-9-]{4,}/g;
const MAX_DETAIL = 120;

type Json = Record<string, unknown>;

const bool = (v: unknown) => v === true;
const str = (v: unknown) => (typeof v === "string" ? v : "");

export function slackUserFrom(raw: unknown): SlackUser {
  const u = (raw ?? {}) as Json;
  const profile = (u.profile ?? {}) as Json;
  const email =
    typeof profile.email === "string" && profile.email.trim() ? profile.email.trim().toLowerCase() : null;
  return {
    id: str(u.id),
    teamId: typeof u.team_id === "string" ? u.team_id : null,
    deleted: bool(u.deleted),
    isBot: bool(u.is_bot) || u.id === "USLACKBOT",
    isGuest: bool(u.is_restricted) || bool(u.is_ultra_restricted),
    isStranger: bool(u.is_stranger),
    email,
    realName: str(profile.real_name) || str(u.real_name) || str(u.name),
    displayName: str(profile.display_name),
    updated:
      typeof u.updated === "number" && Number.isFinite(u.updated) && u.updated >= 0
        ? Math.floor(u.updated)
        : null,
  };
}

export class SlackWebClient implements SlackApi {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #methodCooldownUntil = new Map<string, number>();

  constructor(opts: SlackWebClientOptions) {
    if (!opts.token) throw new Error("a Slack bot token is required");
    this.#token = opts.token;
    this.#baseUrl = stripTrailingSlashes(opts.baseUrl ?? SLACK_DEFAULT_API_URL);
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
  }

  redact(text: string): string {
    return text.split(this.#token).join("[redacted]").replace(TOKEN_SHAPE, "[redacted]");
  }

  async #call(method: string, args: Record<string, string>, opts?: SlackCallOptions): Promise<Json> {
    if (opts?.signal?.aborted) {
      throw new SlackApiError(method, "unavailable", null, null, `slack ${method}: aborted`);
    }
    let effectiveTimeoutMs = this.#timeoutMs;
    if (opts?.deadlineMs !== undefined) {
      const remainingMs = opts.deadlineMs - this.#now();
      if (remainingMs <= 0) {
        throw new SlackApiError(method, "unavailable", null, null, `slack ${method}: timed out`);
      }
      effectiveTimeoutMs = Math.min(effectiveTimeoutMs, remainingMs);
    }
    const cooldownUntil = this.#methodCooldownUntil.get(method);
    if (cooldownUntil !== undefined) {
      const remainingMs = cooldownUntil - this.#now();
      if (remainingMs > 0) {
        throw new SlackApiError(
          method,
          "rate_limited",
          "ratelimited",
          429,
          `slack ${method}: HTTP 429 (cooldown active)`,
          remainingMs / 1000,
        );
      }
      this.#methodCooldownUntil.delete(method);
    }
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    const signal = opts?.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal;
    let res: Response;
    try {
      res = await this.#fetch(`${this.#baseUrl}/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#token}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(args).toString(),
        signal,
      });
    } catch (err) {
      const name =
        (err as Error).name === "TimeoutError"
          ? "timed out"
          : opts?.signal?.aborted
            ? "aborted"
            : "network error";
      throw new SlackApiError(method, "unavailable", null, null, `slack ${method}: ${name}`);
    }
    if (res.status === 429) {
      const rawAfter = res.headers.get("retry-after");
      const parsedAfter = rawAfter !== null && rawAfter.trim() !== "" ? Number(rawAfter) : Number.NaN;
      const retryAfterSeconds = Number.isFinite(parsedAfter) && parsedAfter >= 0 ? parsedAfter : null;
      if (retryAfterSeconds !== null && retryAfterSeconds > 0) {
        const until = this.#now() + Math.ceil(retryAfterSeconds * 1000);
        const prev = this.#methodCooldownUntil.get(method) ?? 0;
        if (until > prev) this.#methodCooldownUntil.set(method, until);
      }
      await res.body?.cancel().catch(() => {});
      throw new SlackApiError(
        method,
        "rate_limited",
        "ratelimited",
        429,
        `slack ${method}: HTTP 429`,
        retryAfterSeconds,
      );
    }
    let body: Json | null = null;
    try {
      body = (await res.json()) as Json;
    } catch {
      body = null;
    }
    if (res.status >= 500 || !body || typeof body !== "object") {
      throw new SlackApiError(method, "unavailable", null, res.status, `slack ${method}: HTTP ${res.status}`);
    }
    if (body.ok !== true) {
      // Slack's error codes are single words; anything after one (never expected) is kept only,
      // redacted, in the message.
      const code = this.redact(str(body.error).slice(0, MAX_DETAIL)) || "unknown_error";
      const word = code.split(/\s/)[0] as string;
      const kind: SlackApiErrorKind = NOT_FOUND_CODES.has(word)
        ? "not_found"
        : AUTH_CODES.has(word) || res.status === 401 || res.status === 403
          ? "auth"
          : "rejected";
      throw new SlackApiError(
        method,
        kind,
        code,
        res.status,
        `slack ${method}: ${code} (HTTP ${res.status})`,
      );
    }
    return body;
  }

  async conversationInfo(channel: string, opts?: SlackCallOptions): Promise<SlackConversation> {
    const body = await this.#call("conversations.info", { channel, include_num_members: "true" }, opts);
    const c = (body.channel ?? {}) as Json;
    return {
      id: str(c.id) || channel,
      shared:
        bool(c.is_shared) || bool(c.is_ext_shared) || bool(c.is_org_shared) || bool(c.is_pending_ext_shared),
      numMembers: typeof c.num_members === "number" ? c.num_members : null,
      isIm: bool(c.is_im),
      isMpim: bool(c.is_mpim),
      isPublic: !(bool(c.is_private) || bool(c.is_group) || bool(c.is_im) || bool(c.is_mpim)),
    };
  }

  async conversationMembers(
    channel: string,
    max: number,
    opts?: SlackCallOptions,
  ): Promise<{ members: string[]; complete: boolean }> {
    const members: string[] = [];
    const seenMembers = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor = "";
    for (;;) {
      if (opts?.signal?.aborted) {
        throw new SlackApiError(
          "conversations.members",
          "unavailable",
          null,
          null,
          "slack conversations.members: aborted",
        );
      }
      if (opts?.deadlineMs !== undefined && this.#now() >= opts.deadlineMs) {
        throw new SlackApiError(
          "conversations.members",
          "unavailable",
          null,
          null,
          "slack conversations.members: timed out",
        );
      }
      const args: Record<string, string> = { channel, limit: String(SLACK_PAGE_SIZE) };
      if (cursor) args.cursor = cursor;
      const body = await this.#call("conversations.members", args, opts);
      if (!Array.isArray(body.members)) {
        throw new SlackApiError(
          "conversations.members",
          "unavailable",
          null,
          200,
          "slack conversations.members: malformed members",
        );
      }
      for (const m of body.members) {
        if (typeof m !== "string" || m.trim().length === 0) {
          throw new SlackApiError(
            "conversations.members",
            "unavailable",
            null,
            200,
            "slack conversations.members: malformed member entry",
          );
        }
        if (!seenMembers.has(m)) {
          seenMembers.add(m);
          members.push(m);
        }
      }
      if (members.length > max) return { members: members.slice(0, max), complete: false };
      const meta = body.response_metadata;
      if (meta !== undefined && (meta === null || typeof meta !== "object" || Array.isArray(meta))) {
        throw new SlackApiError(
          "conversations.members",
          "unavailable",
          null,
          200,
          "slack conversations.members: malformed response_metadata",
        );
      }
      const rawNextCursor = meta ? (meta as Json).next_cursor : undefined;
      if (rawNextCursor !== undefined && rawNextCursor !== null && typeof rawNextCursor !== "string") {
        throw new SlackApiError(
          "conversations.members",
          "unavailable",
          null,
          200,
          "slack conversations.members: malformed next_cursor",
        );
      }
      cursor = typeof rawNextCursor === "string" ? rawNextCursor : "";
      if (!cursor) return { members, complete: true };
      if (seenCursors.has(cursor)) return { members, complete: false };
      seenCursors.add(cursor);
    }
  }

  async userInfo(user: string, opts?: SlackCallOptions): Promise<SlackUser> {
    const body = await this.#call("users.info", { user }, opts);
    return slackUserFrom(body.user);
  }

  async lookupUserByEmail(email: string): Promise<SlackUser | null> {
    try {
      const body = await this.#call("users.lookupByEmail", { email });
      return slackUserFrom(body.user);
    } catch (err) {
      if (err instanceof SlackApiError && err.kind === "not_found") return null;
      throw err;
    }
  }

  async listUsers(opts?: SlackCallOptions): Promise<{ users: SlackUser[]; complete: boolean }> {
    const users: SlackUser[] = [];
    const seenCursors = new Set<string>();
    let cursor = "";
    for (let page = 0; page < SLACK_USERS_MAX_PAGES; page++) {
      if (opts?.signal?.aborted) {
        throw new SlackApiError("users.list", "unavailable", null, null, "slack users.list: aborted");
      }
      if (opts?.deadlineMs !== undefined && this.#now() >= opts.deadlineMs) {
        throw new SlackApiError("users.list", "unavailable", null, null, "slack users.list: timed out");
      }
      const args: Record<string, string> = { limit: String(SLACK_PAGE_SIZE) };
      if (cursor) args.cursor = cursor;
      const body = await this.#call("users.list", args, opts);
      if (!Array.isArray(body.members)) {
        throw new SlackApiError(
          "users.list",
          "unavailable",
          null,
          200,
          "slack users.list: malformed members",
        );
      }
      for (const m of body.members) {
        if (!m || typeof m !== "object" || Array.isArray(m)) {
          throw new SlackApiError(
            "users.list",
            "unavailable",
            null,
            200,
            "slack users.list: malformed member entry",
          );
        }
        users.push(slackUserFrom(m));
      }
      const meta = body.response_metadata;
      if (meta !== undefined && (meta === null || typeof meta !== "object" || Array.isArray(meta))) {
        throw new SlackApiError(
          "users.list",
          "unavailable",
          null,
          200,
          "slack users.list: malformed response_metadata",
        );
      }
      const rawNextCursor = meta ? (meta as Json).next_cursor : undefined;
      if (rawNextCursor !== undefined && rawNextCursor !== null && typeof rawNextCursor !== "string") {
        throw new SlackApiError(
          "users.list",
          "unavailable",
          null,
          200,
          "slack users.list: malformed next_cursor",
        );
      }
      cursor = typeof rawNextCursor === "string" ? rawNextCursor : "";
      if (!cursor) return { users, complete: true };
      if (seenCursors.has(cursor)) return { users, complete: false };
      seenCursors.add(cursor);
    }
    return { users, complete: false };
  }

  #botUserId: Promise<string> | null = null;

  botUserId(): Promise<string> {
    this.#botUserId ??= this.#call("auth.test", {}).then(
      (body) => {
        const id = str(body.user_id);
        if (!id)
          throw new SlackApiError("auth.test", "unavailable", null, 200, "slack auth.test: no user_id");
        return id;
      },
      (err) => {
        this.#botUserId = null;
        throw err;
      },
    );
    return this.#botUserId;
  }

  // parse=none and link_names=false keep user text from becoming mentions; the hub also escapes
  // it and sends comment text as plain_text. chat.update overwrites both unless given.
  static readonly #NO_PARSE = {
    parse: "none",
    link_names: "false",
    unfurl_links: "false",
    unfurl_media: "false",
  };

  async postMessage(channel: string, message: SlackMessage, threadTs?: string): Promise<string> {
    const body = await this.#call("chat.postMessage", {
      channel,
      text: message.text,
      blocks: JSON.stringify(message.blocks),
      ...SlackWebClient.#NO_PARSE,
      ...(threadTs ? { thread_ts: threadTs, reply_broadcast: "false" } : {}),
      ...(message.metadata
        ? {
            metadata: JSON.stringify({
              event_type: message.metadata.eventType,
              event_payload: message.metadata.eventPayload,
            }),
          }
        : {}),
    });
    const ts = str(body.ts);
    if (!ts)
      throw new SlackApiError("chat.postMessage", "unavailable", null, 200, "slack chat.postMessage: no ts");
    return ts;
  }

  async updateMessage(channel: string, ts: string, message: SlackMessage): Promise<void> {
    await this.#call("chat.update", {
      channel,
      ts,
      text: message.text,
      blocks: JSON.stringify(message.blocks),
      parse: "none",
      link_names: "false",
    });
  }

  async conversationReplies(
    channel: string,
    threadTs: string,
    opts?: { oldest?: string; cursor?: string; maxPages?: number; onPage?: () => Promise<void> },
  ): Promise<{
    messages: SlackThreadReplyMessage[];
    complete: boolean;
    nextCursor: string | null;
    rateLimited?: boolean;
  }> {
    const messages: SlackThreadReplyMessage[] = [];
    const seenTs = new Set<string>();
    const seenCursors = new Set<string>();
    const maxPages = Math.max(1, Math.min(20, opts?.maxPages ?? 10));
    let cursor = opts?.cursor ?? "";
    if (cursor) seenCursors.add(cursor);
    for (let page = 0; page < maxPages; page++) {
      if (opts?.onPage) await opts.onPage();
      const args: Record<string, string> = {
        channel,
        ts: threadTs,
        limit: String(SLACK_PAGE_SIZE),
        include_all_metadata: "true",
        ...(opts?.oldest ? { oldest: opts.oldest, inclusive: "true" } : {}),
      };
      if (cursor) args.cursor = cursor;
      let body: Json;
      try {
        body = await this.#call("conversations.replies", args);
      } catch (err) {
        // Preserve already-fetched pages and the next cursor when a later page hits HTTP 429 so
        // callers can checkpoint `recovery_cursor` and resume from this page instead of looping
        // back to page 1 on every cooldown retry.
        if (page > 0 && cursor && err instanceof SlackApiError && err.kind === "rate_limited") {
          return { messages, complete: false, nextCursor: cursor, rateLimited: true };
        }
        throw err;
      }
      if (!Array.isArray(body.messages)) {
        throw new SlackApiError(
          "conversations.replies",
          "unavailable",
          null,
          200,
          "slack conversations.replies: malformed messages",
        );
      }
      for (const raw of body.messages) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const m = raw as Json;
        const ts = str(m.ts);
        if (!ts || seenTs.has(ts)) continue;
        seenTs.add(ts);
        let parsedMeta: SlackThreadReplyMessage["metadata"] = null;
        if (m.metadata && typeof m.metadata === "object" && !Array.isArray(m.metadata)) {
          const metaObj = m.metadata as Json;
          const eventType = str(metaObj.event_type);
          const eventPayload =
            metaObj.event_payload &&
            typeof metaObj.event_payload === "object" &&
            !Array.isArray(metaObj.event_payload)
              ? (metaObj.event_payload as Record<string, unknown>)
              : null;
          if (eventType && eventPayload) {
            parsedMeta = { eventType, eventPayload };
          }
        }
        messages.push({
          ts,
          user: str(m.user) || null,
          botId: str(m.bot_id) || null,
          text: str(m.text),
          metadata: parsedMeta,
        });
      }
      const meta = body.response_metadata;
      const rawNextCursor =
        meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Json).next_cursor : "";
      cursor = typeof rawNextCursor === "string" ? rawNextCursor : "";
      if (!cursor) return { messages, complete: true, nextCursor: null };
      if (seenCursors.has(cursor)) return { messages, complete: false, nextCursor: null };
      seenCursors.add(cursor);
    }
    return { messages, complete: false, nextCursor: cursor || null };
  }

  async unfurl(target: SlackUnfurlTarget, unfurls: Record<string, SlackUnfurl>): Promise<void> {
    const where: Record<string, string> =
      "channel" in target
        ? { channel: target.channel, ts: target.ts }
        : { unfurl_id: target.unfurlId, source: target.source };
    await this.#call("chat.unfurl", { ...where, unfurls: JSON.stringify(unfurls) });
  }
}

/** Thrown by `slackFromEnv`; names the variables, never a value. */
export class SlackConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Slack configuration: ${problems.join("; ")}`);
    this.name = "SlackConfigError";
  }
}

export interface SlackFromEnv {
  api: SlackWebClient;
  verifier: SlackSignatureVerifier;
}

/** Builds the client and the verifier from SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET and the optional SLACK_API_URL. */
export function slackFromEnv(env: Record<string, string | undefined>): SlackFromEnv {
  const token = env.SLACK_BOT_TOKEN?.trim();
  const secret = env.SLACK_SIGNING_SECRET?.trim();
  const url = env.SLACK_API_URL?.trim() || undefined;
  const problems: string[] = [];
  if (!token) problems.push("missing SLACK_BOT_TOKEN");
  if (!secret) problems.push("missing SLACK_SIGNING_SECRET");
  if (url !== undefined) {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    } catch {
      problems.push("SLACK_API_URL must be an http(s) URL");
    }
  }
  if (problems.length > 0) throw new SlackConfigError(problems);
  return {
    api: new SlackWebClient({ token: token as string, ...(url ? { baseUrl: url } : {}) }),
    verifier: new SlackSignatureVerifier(secret as string),
  };
}
