// Slack events webhook (`POST /slack/events`): link unfurls and two-way thread replies.
// See `docs/SLACK.md` and `docs/ARCHITECTURE.md` for security invariants and setup.
//
// Every request is verified against the signing secret before its body is parsed. The endpoint
// answers at once and processes accepted work asynchronously, because Slack expects a 2xx within
// 3 seconds and retries otherwise.
//
// An unfurl shows an item's title only when every human member of the conversation is a verified
// organization member who can open the item, the conversation is not shared outside the workspace,
// and the item is `working`. In a public channel, which every full member of the workspace can
// read without joining, the item must also be open to anyone at the organization. Every other
// case, including a link to an item that does not exist, gets the same fixed restricted card. The
// conversation's members are resolved before the item is read, so the answer's timing does not
// depend on the item.

import { randomUUID } from "node:crypto";
import {
  auditSlack,
  auditSlackUnfurl,
  checkItemAudience,
  claimSlackInboundReply,
  completeSlackInboundReply,
  type Db,
  enqueueSlackInboundReply,
  ensureOrg,
  findSlackPostByMessageTs,
  findUnboundUserByEmailForSlack,
  findUserBySlackId,
  ingestSlackThreadReply,
  listPendingSlackInboundReplies,
  normalizeId,
  recordSlackInboundDenialReceipt,
  rescheduleSlackInboundReply,
  type SlackApi,
  SlackApiError,
  type SlackAudienceMember,
  type SlackSignatureVerifier,
  type SlackUnfurl,
  type SlackUnfurlDenial,
  type SlackUser,
} from "@artifact-hub/core";
import { emailDomainAllowed } from "./auth.js";
import { readBodyLimited } from "./body.js";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";
import { activeOidcIssuer } from "./oidc.js";

/** Largest event body read (a link_shared event is a few kB). */
export const SLACK_EVENT_MAX_BYTES = 256 * 1024;
/** Unfurl jobs running at once in one process, and waiting behind them; more are dropped and logged. */
export const SLACK_QUEUE_RUNNING = 4;
export const SLACK_QUEUE_WAITING = 100;
/** Event ids remembered, so a retry of an event this process already took is dropped. */
const SEEN_EVENTS = 1000;
/**
 * Refused requests are logged at most this often. The route is public, so anyone can send
 * requests that fail the signature check; one line each would let them fill the log.
 */
export const SLACK_REFUSAL_LOG_INTERVAL_MS = 60_000;
/** Links answered from one event (Slack sends a handful at most). */
const MAX_LINKS_PER_EVENT = 10;
/** A full `users.list` sweep at most this often; cached members older than this are asked again. */
export const SLACK_DIRECTORY_TTL_MS = 60 * 60 * 1000;
/** After a failed sweep, the next attempt waits this long. */
const SWEEP_RETRY_MS = 60 * 1000;
/** `users.info` calls one unfurl may make for members the sweep has not seen. */
const USER_LOOKUP_BUDGET = 50;

/** The restricted card: the same bytes for every link that does not get details. */
function restrictedUnfurl(brandName: string): SlackUnfurl {
  return {
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${escapeMrkdwn(brandName)}* · restricted\nOpen the link to see it, if it is shared with you.`,
        },
      },
    ],
  };
}

export const RESTRICTED_UNFURL = restrictedUnfurl("NuDocs Hub");

const KIND_LABEL = { html: "HTML", pdf: "PDF", docx: "Word document", xlsx: "Excel workbook" } as const;

/** Escapes the three characters Slack's mrkdwn gives meaning to, so text cannot form a link or a mention. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Normalizes an inbound Slack mrkdwn reply into clean plain text for a Hub comment.
 * Resolves user mentions from the local cache when available, formats channel/URL tokens cleanly,
 * and unescapes Slack's HTML entities (`&lt;`, `&gt;`, `&amp;` last).
 */
export function formatSlackReplyText(
  raw: string,
  resolveUserName?: (slackUserId: string) => string | null,
): string {
  const unescapedTokens = raw.replace(/<([^<>]+)>/g, (_match, inner: string) => {
    if (inner.startsWith("@")) {
      const [rawId, label] = inner.slice(1).split("|", 2);
      const name = label?.trim() || (rawId ? resolveUserName?.(rawId) : null) || rawId;
      return name ? `@${name}` : "";
    }
    if (inner.startsWith("#")) {
      const [rawId, label] = inner.slice(1).split("|", 2);
      return label?.trim() ? `#${label.trim()}` : rawId ? `#${rawId}` : "";
    }
    if (inner.startsWith("!")) {
      const [cmd, label] = inner.slice(1).split("|", 2);
      if (label?.trim()) return label.trim();
      if (cmd === "here" || cmd === "channel" || cmd === "everyone") return `@${cmd}`;
      return `@${cmd ?? ""}`;
    }
    const pipe = inner.indexOf("|");
    if (pipe !== -1) {
      const target = inner.slice(0, pipe).replace(/^mailto:/i, "");
      const label = inner.slice(pipe + 1).trim();
      return label && label !== target ? `${label} (${target})` : target;
    }
    return inner.replace(/^mailto:/i, "");
  });
  return unescapedTokens.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
}

export function detailsUnfurl(
  url: string,
  item: {
    title: string;
    kind: keyof typeof KIND_LABEL;
    ownerName: string;
    versionNumber: number | null;
    updatedAt: Date | null;
  },
): SlackUnfurl {
  const facts = [
    KIND_LABEL[item.kind],
    item.ownerName || null,
    item.versionNumber !== null ? `version ${item.versionNumber}` : null,
    item.updatedAt ? item.updatedAt.toISOString().slice(0, 10) : null,
  ].filter((f): f is string => f !== null);
  return {
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*<${url}|${escapeMrkdwn(item.title)}>*` } },
      { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(facts.join(" · ")) }] },
    ],
  };
}

/** The item id of a hub link (`APP_ORIGIN/i/<id>`, any query), or null for anything else. */
export function itemIdFromLink(appOrigin: string, link: string): string | null {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  if (u.origin !== appOrigin) return null;
  const m = /^\/i\/([^/]+)\/?$/.exec(u.pathname);
  return m?.[1] ? normalizeId(m[1], "item") : null;
}

type Log = { log: (line: string) => void; warn: (line: string) => void; error: (line: string) => void };

/**
 * The workspace's members, in memory in this process. One `users.list` sweep at most
 * every hour; a member the sweep did not see, or seen more than an hour ago, is asked for with
 * `users.info`, within a per-call budget.
 */
export class SlackDirectory {
  readonly #byId = new Map<string, { user: SlackUser; at: number }>();
  #sweptAt = Number.NEGATIVE_INFINITY;
  #nextSweepAt = 0;
  #sweeping: Promise<void> | null = null;

  constructor(
    private readonly api: SlackApi,
    private readonly log: Log,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSwept(): Promise<void> {
    const now = this.now();
    if (now - this.#sweptAt < SLACK_DIRECTORY_TTL_MS || now < this.#nextSweepAt) return;
    this.#sweeping ??= (async () => {
      const started = this.now();
      try {
        const { users, complete } = await this.api.listUsers();
        for (const user of users) if (user.id) this.#byId.set(user.id, { user, at: started });
        this.#sweptAt = started;
        this.log.log(
          `hub: slack: directory swept, ${users.length} members${complete ? "" : " (incomplete)"}`,
        );
      } catch (err) {
        this.#nextSweepAt = started + SWEEP_RETRY_MS;
        this.log.warn(`hub: slack: directory sweep failed: ${this.api.redact((err as Error).message)}`);
      } finally {
        this.#sweeping = null;
      }
    })();
    await this.#sweeping;
  }

  /** Runs an unconditional live `users.list` sweep for public-channel and large-channel verification. */
  async refreshSweep(opts?: {
    signal?: AbortSignal;
    deadlineMs?: number;
  }): Promise<{ users: Map<string, SlackUser>; complete: boolean } | null> {
    const started = this.now();
    try {
      const { users, complete } = await this.api.listUsers(opts);
      const fresh = new Map<string, SlackUser>();
      let allHaveId = true;
      for (const user of users) {
        if (user.id) {
          this.#byId.set(user.id, { user, at: started });
          fresh.set(user.id, user);
        } else {
          allHaveId = false;
        }
      }
      this.#sweptAt = started;
      return { users: fresh, complete: complete && allHaveId };
    } catch (err) {
      this.log.warn(`hub: slack: live directory refresh failed: ${this.api.redact((err as Error).message)}`);
      return null;
    }
  }

  /**
   * Like `get`, but distinguishes transient Slack errors (preserving `Retry-After` cooldowns on
   * HTTP 429) from a confirmed unknown user (`user: null`).
   */
  async getDetailed(
    id: string,
    budget: { left: number },
    opts?: { fresh?: boolean; signal?: AbortSignal; deadlineMs?: number },
  ): Promise<{ status: "ok"; user: SlackUser | null } | { status: "error"; retryAfterMs: number | null }> {
    const cached = this.#byId.get(id);
    if (!opts?.fresh && cached && this.now() - cached.at < SLACK_DIRECTORY_TTL_MS) {
      return { status: "ok", user: cached.user };
    }
    if (opts?.signal?.aborted) return { status: "error", retryAfterMs: null };
    if (opts?.deadlineMs !== undefined && this.now() >= opts.deadlineMs) {
      return { status: "error", retryAfterMs: null };
    }
    if (budget.left <= 0) return { status: "error", retryAfterMs: null };
    budget.left--;
    try {
      const user = await this.api.userInfo(id, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
      });
      this.#byId.set(id, { user, at: this.now() });
      return { status: "ok", user };
    } catch (err) {
      if (err instanceof SlackApiError && err.kind === "not_found") return { status: "ok", user: null };
      const retryAfterMs =
        err instanceof SlackApiError &&
        err.kind === "rate_limited" &&
        typeof err.retryAfterSeconds === "number" &&
        Number.isFinite(err.retryAfterSeconds) &&
        err.retryAfterSeconds > 0
          ? Math.ceil(err.retryAfterSeconds * 1000)
          : null;
      this.log.warn(`hub: slack: users.info failed: ${this.api.redact((err as Error).message)}`);
      return { status: "error", retryAfterMs };
    }
  }

  /** The member, or null when Slack does not know them; undefined when the budget ran out or Slack failed. */
  async get(
    id: string,
    budget: { left: number },
    opts?: { fresh?: boolean; signal?: AbortSignal; deadlineMs?: number },
  ): Promise<SlackUser | null | undefined> {
    const res = await this.getDetailed(id, budget, opts);
    return res.status === "ok" ? res.user : undefined;
  }

  /** The live member with this email: from the last sweep, else asked for (`users.lookupByEmail`). */
  async findByEmail(email: string): Promise<SlackUser | null> {
    const e = email.trim().toLowerCase();
    for (const { user } of this.#byId.values())
      if (user.email === e && !user.deleted && !user.isBot) return user;
    try {
      const user = await this.api.lookupUserByEmail(e);
      if (user?.id) this.#byId.set(user.id, { user, at: this.now() });
      return user && !user.deleted && !user.isBot ? user : null;
    } catch (err) {
      this.log.warn(`hub: slack: users.lookupByEmail failed: ${this.api.redact((err as Error).message)}`);
      return null;
    }
  }

  /** Every cached member (the people picker searches these). */
  members(): SlackUser[] {
    return [...this.#byId.values()].map((e) => e.user);
  }

  /** Cached display name for a Slack user id without issuing a network call. */
  cachedUserName(id: string): string | null {
    const u = this.#byId.get(id)?.user;
    if (!u) return null;
    return u.displayName || u.realName || null;
  }
}

/** The member's email when they count as a Nutrient person, else null. */
export function nutrientEmail(
  user: SlackUser,
  teamId: string,
  allowedDomains: readonly string[],
): string | null {
  if (user.teamId !== teamId || user.deleted || user.isBot || user.isGuest || user.isStranger) return null;
  if (!user.email || !emailDomainAllowed(user.email, allowedDomains)) return null;
  return user.email;
}

export type Audience =
  | {
      ok: true;
      emails: string[];
      slackUserIds: string[];
      slackMembers: SlackAudienceMember[];
      workspaceMembers: SlackAudienceMember[];
      members: number;
      public: boolean;
    }
  | { ok: false; reason: SlackUnfurlDenial; members: number | null };

export interface LinkSharedEvent {
  channel: string;
  user: string;
  messageTs: string;
  source: string | null;
  links: string[];
}

export interface SlackThreadReplyEvent {
  channel: string;
  user: string;
  threadTs: string;
  messageTs: string;
  text: string;
}

export interface SlackEventsOptions {
  config: Config;
  db: Db;
  api: SlackApi;
  verifier: SlackSignatureVerifier;
  log?: Partial<Log>;
  /** Test seam: milliseconds. */
  now?: () => number;
  /** Called after an inbound Slack thread reply creates a Hub comment (wires `slackPosts.kick()`). */
  onInboundComment?: () => void;
  /** Test seam: retry delays (ms) for transient `users.info` failures during inbound reply ingestion. */
  ingestRetryDelaysMs?: readonly number[];
  /** Test seam: custom timer scheduler for verifying long `Retry-After` deadlines without sleeping. */
  scheduleTimer?: (fn: () => void, delayMs: number) => void;
}

export interface SlackEvents {
  /** Answers one request to `/slack/events`. */
  handle(req: Request): Promise<Response>;
  /** Resolves when no unfurl job is running or waiting (tests). */
  idle(): Promise<void>;
  /** Loads persisted pending inbound replies from Postgres and schedules/enqueues them. */
  resumePendingReplies(): Promise<number>;
  /** Starts periodic recovery of persisted pending inbound replies (called at server boot). */
  start(): void;
  /** Stops periodic recovery and cancels in-memory retry timers (persisted rows remain in DB). */
  stop(): void;
  readonly directory: SlackDirectory;
  /**
   * The S3 audience of a conversation: every human member's Nutrient email, or why not. With
   * `poster`, that member must be in the conversation. Also used by posts and thread replies.
   */
  resolveAudience(channel: string, poster: string | null): Promise<Audience>;
  /** The organisation this hub serves (ORG_NAME). */
  orgId(): Promise<string>;
  /** The member's Nutrient email, or null. */
  nutrientEmail(user: SlackUser): string | null;
}

export function createSlackEvents(opts: SlackEventsOptions): SlackEvents {
  const { config, db, api, verifier } = opts;
  if (!config.slack) throw new Error("Slack is not configured");
  const slack: NonNullable<Config["slack"]> = config.slack;
  const restrictedCard = restrictedUnfurl(config.brandName);
  const log: Log = {
    log: opts.log?.log ?? console.log,
    warn: opts.log?.warn ?? console.warn,
    error: opts.log?.error ?? console.error,
  };
  const now = opts.now ?? Date.now;
  const directory = new SlackDirectory(api, log, now);
  let orgPromise: Promise<string> | null = null;
  const orgId = () => {
    orgPromise ??= ensureOrg(db, { name: config.orgName }).then(
      (o) => o.id,
      (err) => {
        orgPromise = null;
        throw err;
      },
    );
    return orgPromise;
  };

  // ---- the queue ----
  const waiting: { label: string; run: () => Promise<void> }[] = [];
  let running = 0;
  let scheduledRetries = 0;
  let idleWaiters: (() => void)[] = [];
  const checkIdle = () => {
    if (running === 0 && waiting.length === 0 && scheduledRetries === 0) {
      const w = idleWaiters;
      idleWaiters = [];
      for (const r of w) r();
    }
  };
  const pump = () => {
    while (running < SLACK_QUEUE_RUNNING && waiting.length > 0) {
      const job = waiting.shift() as { label: string; run: () => Promise<void> };
      running++;
      void job
        .run()
        .catch((err) =>
          log.error(`hub: slack: ${job.label} failed: ${api.redact(String((err as Error).message))}`),
        )
        .finally(() => {
          running--;
          pump();
        });
    }
    checkIdle();
  };
  /** False when the ready-work waiting queue is full (delayed durable retries are tracked separately). */
  const enqueue = (label: string, run: () => Promise<void>): boolean => {
    if (waiting.length >= SLACK_QUEUE_WAITING) return false;
    waiting.push({ label, run });
    pump();
    return true;
  };
  const ingestRetryDelays = opts.ingestRetryDelaysMs ?? [250, 1_000, 3_000, 10_000, 30_000];
  // Cap persistent post-schedule backoff at 5 minutes so prolonged outages keep durable rows
  // alive and replayable without ever dropping an already-acknowledged Slack reply.
  const MAX_PERSISTENT_RETRY_MS = 300_000;
  // JavaScript's `setTimeout` clamps delays above 2^31 - 1 ms to 1 ms; cap only at that limit so
  // Slack's full `Retry-After` cooldown (including >120s rate limits) is always respected.
  const MAX_SET_TIMEOUT_MS = 2_147_483_647;
  // Total simultaneously acknowledged in-flight events cannot exceed `SLACK_QUEUE_RUNNING +
  // SLACK_QUEUE_WAITING`, so reserving that exact ceiling guarantees every acknowledged reply
  // (including the `SLACK_QUEUE_RUNNING` active workers) can schedule its retry under a 429 burst.
  const MAX_SCHEDULED_RETRIES = SLACK_QUEUE_WAITING + SLACK_QUEUE_RUNNING;
  let stopped = false;
  let sweepInterval: ReturnType<typeof setInterval> | null = null;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const trackedQueueIds = new Set<string>();
  const scheduleTimer =
    opts.scheduleTimer ??
    ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        if (!stopped) fn();
      }, delayMs);
      timer.unref?.();
      activeTimers.add(timer);
    });
  const scheduleRetry = (label: string, delayMs: number, run: () => Promise<void>): boolean => {
    if (stopped || scheduledRetries >= MAX_SCHEDULED_RETRIES) return false;
    scheduledRetries++;
    const boundedDelay = Math.max(0, Math.min(Math.ceil(delayMs), MAX_SET_TIMEOUT_MS));
    scheduleTimer(() => {
      scheduledRetries--;
      if (stopped) {
        checkIdle();
        return;
      }
      waiting.push({ label, run });
      pump();
      checkIdle();
    }, boundedDelay);
    return true;
  };
  const seen = new Set<string>();
  const remember = (eventId: string) => {
    seen.add(eventId);
    if (seen.size > SEEN_EVENTS) seen.delete(seen.values().next().value as string);
  };

  // One line for the first refusal, then at most one a minute, which also says how many were
  // refused in between. The count is written with the next line, so a burst that stops is
  // counted only when another refusal follows it.
  let refusalLoggedAt = Number.NEGATIVE_INFINITY;
  let refusalsNotLogged = 0;
  const logRefusal = (reason: string) => {
    const at = now();
    if (at - refusalLoggedAt < SLACK_REFUSAL_LOG_INTERVAL_MS) {
      refusalsNotLogged++;
      return;
    }
    const more = refusalsNotLogged > 0 ? `; ${refusalsNotLogged} more refused since the last line` : "";
    log.warn(`hub: slack: request refused (${reason})${more}`);
    refusalLoggedAt = at;
    refusalsNotLogged = 0;
  };

  const requireBinding = config.authMode === "oidc";
  const expectedOidcIssuer = activeOidcIssuer(config);

  // ---- the audience ----
  // Bound fresh per-member `users.info` concurrency and enforce ONE shared absolute deadline and
  // AbortSignal across every audience API call (`conversations.info`, `conversations.members`,
  // `users.list`, and `users.info`) so a stalled page or slow sibling never outlives the 60s
  // Slack post claim window or worker lease.
  const AUDIENCE_LOOKUP_CONCURRENCY = 8;
  const AUDIENCE_RESOLVE_BUDGET_MS = 45_000;

  function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      promise.catch(() => {});
      return Promise.reject(new SlackApiError("slack", "unavailable", null, null, "slack: aborted"));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        promise.catch(() => {});
        reject(new SlackApiError("slack", "unavailable", null, null, "slack: aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function resolveAudience(channel: string, poster: string | null): Promise<Audience> {
    const resolveStartedAt = now();
    const deadlineMs = resolveStartedAt + AUDIENCE_RESOLVE_BUDGET_MS;
    const abortController = new AbortController();
    const callOpts = { signal: abortController.signal, deadlineMs };
    const budgetTimer = setTimeout(() => {
      abortController.abort(new Error("audience_budget_exceeded"));
    }, AUDIENCE_RESOLVE_BUDGET_MS);
    budgetTimer.unref?.();
    try {
      let members: string[];
      let numMembers: number | null = null;
      let isPublic = true;
      try {
        const info = await raceAbort(api.conversationInfo(channel, callOpts), abortController.signal);
        numMembers = info.numMembers;
        isPublic = info.isPublic;
        if (info.shared) return { ok: false, reason: "channel_shared", members: numMembers };
        if (numMembers !== null && numMembers > slack.unfurlMaxMembers) {
          return { ok: false, reason: "audience_too_large", members: numMembers };
        }
        if (now() >= deadlineMs) {
          abortController.abort();
          return { ok: false, reason: "audience_unknown", members: numMembers };
        }
        const listed = await raceAbort(
          api.conversationMembers(channel, slack.unfurlMaxMembers, callOpts),
          abortController.signal,
        );
        if (!listed.complete) return { ok: false, reason: "audience_too_large", members: numMembers };
        if (numMembers !== null && listed.members.length < numMembers) {
          return { ok: false, reason: "audience_unknown", members: numMembers };
        }
        members = listed.members;
      } catch (err) {
        log.warn(`hub: slack: could not read conversation ${channel}: ${api.redact((err as Error).message)}`);
        return { ok: false, reason: "audience_unknown", members: numMembers };
      }
      if (poster !== null && !members.includes(poster))
        return { ok: false, reason: "audience_unknown", members: members.length };
      if (now() >= deadlineMs || abortController.signal.aborted) {
        abortController.abort();
        return { ok: false, reason: "audience_unknown", members: members.length };
      }
      // Always verify CURRENT live member eligibility (deleted, guest/restricted, stranger, teamId,
      // email) for disclosure decisions so a member converted to a guest or reactivated within the
      // 1-hour people-picker cache TTL can never slip past audience authorization.
      // For public channels, any full workspace member can read the channel without joining it, so
      // require a complete live `users.list` sweep and verify every active full workspace member too.
      const budget = { left: USER_LOOKUP_BUDGET };
      const needSweep = isPublic || members.length > USER_LOOKUP_BUDGET;
      const sweep = needSweep
        ? await raceAbort(directory.refreshSweep(callOpts), abortController.signal).catch(() => null)
        : null;
      if (needSweep && !sweep) {
        return { ok: false, reason: "audience_unknown", members: members.length };
      }
      if (isPublic && !sweep?.complete) {
        return { ok: false, reason: "audience_too_large", members: members.length };
      }
      if (now() >= deadlineMs || abortController.signal.aborted) {
        abortController.abort();
        return { ok: false, reason: "audience_unknown", members: members.length };
      }
      const freshSweep = sweep?.users ?? null;
      const resolvedUsers: Array<SlackUser | null | undefined> = new Array(members.length);
      const fromSweepFlags: boolean[] = new Array(members.length).fill(false);
      const missingIndices: number[] = [];
      for (let i = 0; i < members.length; i++) {
        const id = members[i] as string;
        const fromSweep = freshSweep?.get(id);
        if (fromSweep !== undefined) {
          resolvedUsers[i] = fromSweep;
          fromSweepFlags[i] = true;
        } else {
          missingIndices.push(i);
        }
      }
      let cursor = 0;
      const workerCount = Math.min(AUDIENCE_LOOKUP_CONCURRENCY, missingIndices.length);
      const runWorker = async () => {
        while (!abortController.signal.aborted) {
          const pos = cursor++;
          if (pos >= missingIndices.length) return;
          if (now() >= deadlineMs) {
            abortController.abort();
            return;
          }
          const memberIdx = missingIndices[pos] as number;
          const id = members[memberIdx] as string;
          let user: SlackUser | null | undefined;
          try {
            user = await raceAbort(
              directory.get(id, budget, {
                fresh: true,
                signal: abortController.signal,
                deadlineMs,
              }),
              abortController.signal,
            );
          } catch {
            user = undefined;
          }
          resolvedUsers[memberIdx] = user;
          if (user === undefined || user === null || now() >= deadlineMs) {
            // Immediately abort any still-in-flight sibling lookups so a slow sibling cannot
            // hold up the resolver after another lookup already failed or timed out.
            abortController.abort();
            return;
          }
        }
      };
      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      }
      if (now() >= deadlineMs) {
        return { ok: false, reason: "audience_unknown", members: members.length };
      }
      const emails: string[] = [];
      const slackUserIds: string[] = [];
      const checkedIds = new Set<string>();
      for (let i = 0; i < members.length; i++) {
        const id = members[i] as string;
        checkedIds.add(id);
        const user = resolvedUsers[i];
        const fromSweep = fromSweepFlags[i];
        if (user === undefined) return { ok: false, reason: "audience_unknown", members: members.length };
        if (user === null) return { ok: false, reason: "audience_unverified", members: members.length };
        // If a purportedly complete public-channel `users.list` sweep omitted a confirmed active
        // local full workspace member, the sweep cannot be trusted as exhaustive for non-joined readers.
        if (
          isPublic &&
          !fromSweep &&
          !user.deleted &&
          !user.isBot &&
          !user.isGuest &&
          !user.isStranger &&
          user.teamId === slack.teamId
        ) {
          return { ok: false, reason: "audience_unknown", members: members.length };
        }
        // A deactivated member cannot read the conversation; this workspace's bots are not people.
        // Never skip the poster themselves if they are deactivated or a bot.
        if (user.deleted || (user.isBot && user.teamId === slack.teamId)) {
          if (poster !== null && id === poster) {
            return { ok: false, reason: "audience_unverified", members: members.length };
          }
          continue;
        }
        const email = nutrientEmail(user, slack.teamId, config.allowedEmailDomains);
        if (!email) return { ok: false, reason: "audience_unverified", members: members.length };
        emails.push(email);
        slackUserIds.push(user.id);
      }
      const workspaceMembers: SlackAudienceMember[] = [];
      if (isPublic && freshSweep) {
        for (const user of freshSweep.values()) {
          if (checkedIds.has(user.id)) continue;
          if (user.deleted || (user.isBot && user.teamId === slack.teamId)) continue;
          // Slack guests (`is_restricted`/`is_ultra_restricted`) and external Slack Connect users
          // (`is_stranger`) cannot read public channels they have not been added to.
          if (user.isGuest || user.isStranger) continue;
          const email = nutrientEmail(user, slack.teamId, config.allowedEmailDomains);
          if (!email) {
            return { ok: false, reason: "audience_unverified", members: members.length };
          }
          workspaceMembers.push({ slackUserId: user.id, email });
          if (emails.length + workspaceMembers.length > slack.unfurlMaxMembers) {
            return {
              ok: false,
              reason: "audience_too_large",
              members: emails.length + workspaceMembers.length,
            };
          }
        }
      }
      if (emails.length === 0) return { ok: false, reason: "audience_unknown", members: members.length };
      const slackMembers: SlackAudienceMember[] = slackUserIds.map((sid, idx) => ({
        slackUserId: sid,
        email: emails[idx] as string,
      }));
      return {
        ok: true,
        emails,
        slackUserIds,
        slackMembers,
        workspaceMembers,
        members: members.length,
        public: isPublic,
      };
    } finally {
      clearTimeout(budgetTimer);
      abortController.abort();
    }
  }

  async function posterUserId(org: string, poster: string): Promise<string | null> {
    const bound = await findUserBySlackId(db, org, slack.teamId, poster);
    if (bound) {
      return emailDomainAllowed(bound.email, config.allowedEmailDomains) ? bound.id : null;
    }
    if (requireBinding) return null;
    const user = await directory.get(poster, { left: 1 });
    if (!user) return null;
    const email = nutrientEmail(user, slack.teamId, config.allowedEmailDomains);
    if (!email) return null;
    const unbound = await findUnboundUserByEmailForSlack(db, org, slack.teamId, email, poster);
    return unbound?.id ?? null;
  }

  async function unfurl(ev: LinkSharedEvent): Promise<void> {
    const links: { url: string; itemId: string }[] = [];
    for (const url of ev.links) {
      const itemId = itemIdFromLink(config.appOrigin, url);
      if (itemId && !links.some((l) => l.url === url)) links.push({ url, itemId });
      if (links.length >= MAX_LINKS_PER_EVENT) break;
    }
    if (links.length === 0) return;
    const org = await orgId();
    // Members first, for every link alike: the time to answer must not depend on the item.
    const audience = await resolveAudience(ev.channel, ev.user);
    const decisions: {
      url: string;
      itemId: string;
      unfurl: SlackUnfurl;
      reason: SlackUnfurlDenial | null;
      actorUserId: string | null;
    }[] = [];
    let fallbackPosterUserId: string | null | undefined;
    const resolveFallbackPoster = async (): Promise<string | null> => {
      if (fallbackPosterUserId === undefined) {
        fallbackPosterUserId = await posterUserId(org, ev.user);
      }
      return fallbackPosterUserId;
    };
    for (const link of links) {
      let reason: SlackUnfurlDenial | null = audience.ok ? null : audience.reason;
      let card = restrictedCard;
      let actorUserId: string | null = null;
      if (audience.ok) {
        const check = await checkItemAudience(db, {
          orgId: org,
          itemId: link.itemId,
          slackMembers: {
            slackTeamId: slack.teamId,
            requireBinding,
            expectedOidcIssuer,
            members: audience.slackMembers,
            workspaceMembers: audience.workspaceMembers,
            isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
            posterSlackUserId: ev.user,
          },
        });
        if (!check.found) {
          reason = "not_found";
          actorUserId = await resolveFallbackPoster();
        } else {
          actorUserId = check.posterUserId ?? null;
          if (check.unverifiedMember) reason = "audience_unverified";
          else if (check.item.dataClass !== "working") reason = "data_class";
          else if (!check.everyoneCanView) reason = "audience_no_access";
          // Anyone in the workspace can read a public channel without joining it.
          else if (audience.public && !check.openToOrganisation) reason = "channel_public";
          // The card links to the item's own address, not to what was pasted: a pasted query would
          // sit inside `<address|title>`, where a `|` in it becomes part of the label.
          else card = detailsUnfurl(`${config.appOrigin}/i/${link.itemId}`, check.item);
        }
      } else {
        actorUserId = await resolveFallbackPoster();
      }
      decisions.push({ ...link, unfurl: card, reason, actorUserId });
    }
    await api.unfurl(
      { channel: ev.channel, ts: ev.messageTs },
      Object.fromEntries(decisions.map((d) => [d.url, d.unfurl])),
    );
    // Audited once delivered: what Slack was given, using the poster identity resolved at
    // decision time rather than re-reading bindings after awaiting Slack delivery.
    for (const d of decisions) {
      await auditSlackUnfurl(db, {
        orgId: org,
        itemId: d.itemId,
        actorUserId: d.actorUserId,
        outcome: d.reason ? "denied" : "allowed",
        ...(d.reason ? { reason: d.reason } : {}),
        detail: {
          slackChannel: ev.channel,
          slackUser: ev.user,
          members: audience.members,
          source: ev.source,
        },
      });
    }
  }

  const hasTemporallyValidSlackProfile = (
    slackUser: { updated?: number | null } | null | undefined,
    messageTs: string,
  ): boolean => {
    const tsMatch = /^(\d+)(?:\.\d+)?$/.exec(messageTs);
    const messageEpochSec = tsMatch ? Number(tsMatch[1]) : Number.NaN;
    const profileUpdatedSec = slackUser?.updated;
    return (
      typeof profileUpdatedSec === "number" &&
      Number.isFinite(profileUpdatedSec) &&
      Number.isSafeInteger(messageEpochSec) &&
      messageEpochSec > 0 &&
      profileUpdatedSec < messageEpochSec
    );
  };

  const extractPgSqlState = (err: unknown): string => {
    let cur: unknown = err;
    for (let depth = 0; depth < 8 && cur && typeof cur === "object"; depth++) {
      const rec = cur as { code?: unknown; cause?: unknown };
      if (typeof rec.code === "string" && rec.code.length > 0) return rec.code;
      cur = rec.cause;
    }
    return "";
  };

  /**
   * Classifies ingest errors without exposing Drizzle query parameters:
   * - `22xxx` PostgreSQL data-exception SQLSTATEs (e.g. `22P02`, `22021`) are terminal record errors.
   * - `42xxx` schema/deployment SQLSTATEs (e.g. `42P01`, `42703` during rolling migrations) are
   *   recoverable and stay queued with backoff.
   */
  const classifyIngestError = (err: unknown): { permanent: boolean; reason: string } => {
    if (
      err instanceof HttpError ||
      err instanceof TypeError ||
      err instanceof RangeError ||
      err instanceof SyntaxError
    ) {
      return { permanent: true, reason: err.name };
    }
    const sqlState = extractPgSqlState(err);
    if (sqlState.startsWith("22")) {
      return { permanent: true, reason: `pg_${sqlState}` };
    }
    if (sqlState.startsWith("42")) {
      return { permanent: false, reason: `pg_${sqlState}` };
    }
    return { permanent: false, reason: sqlState ? `pg_${sqlState}` : "database" };
  };

  async function ingestReply(
    ev: SlackThreadReplyEvent & {
      eventId?: string;
      queueId?: string;
      acceptedUserId?: string | null;
      acceptedBindingMode?: "bound" | "unbound" | "legacy_unverified" | null;
    },
    attempt = 0,
  ): Promise<void> {
    const leaseId = ev.queueId ? randomUUID() : undefined;
    let leaseAcquired = false;
    let currentAttempt = attempt;
    let acceptedUserId: string | null = ev.acceptedUserId ?? null;
    let acceptedBindingMode: "bound" | "unbound" | "legacy_unverified" | null =
      ev.acceptedBindingMode ?? null;
    let deferredFallbackCreatedAt: Date | null = null;
    let deferredAuthUserIds: string[] | null = null;
    const finishQueueRow = async (): Promise<void> => {
      if (!ev.queueId) return;
      trackedQueueIds.delete(ev.queueId);
      if (leaseAcquired) {
        await completeSlackInboundReply(db, ev.queueId, leaseId).catch(() => {});
      }
    };
    const retryIngest = async (reason: string, retryAfterMs: number | null = null): Promise<void> => {
      const scheduledBase = ingestRetryDelays[currentAttempt];
      if (ev.queueId) {
        const lastDelay = ingestRetryDelays[ingestRetryDelays.length - 1] ?? 30_000;
        const overflowSteps = Math.min(Math.max(1, currentAttempt - ingestRetryDelays.length + 1), 6);
        const baseDelay =
          scheduledBase !== undefined
            ? scheduledBase
            : Math.min(Math.max(1, lastDelay) * 2 ** overflowSteps, MAX_PERSISTENT_RETRY_MS);
        const delayMs = retryAfterMs !== null ? Math.max(baseDelay, retryAfterMs) : baseDelay;
        const boundedDelay = Math.max(0, Math.min(Math.ceil(delayMs), MAX_SET_TIMEOUT_MS));
        if (leaseAcquired && leaseId) {
          await rescheduleSlackInboundReply(db, {
            id: ev.queueId,
            leaseId,
            attempts: currentAttempt + 1,
            nextAttemptAt: new Date(now() + boundedDelay),
            lastError: reason,
          }).catch(() => {});
        }
        if (scheduledBase === undefined) {
          log.warn(
            `hub: slack: transient ${reason} failure ingesting inbound reply after ${currentAttempt + 1} attempts; retaining durable queue row with ${boundedDelay}ms backoff`,
          );
        }
        if (scheduleRetry("reply ingest retry", boundedDelay, () => ingestReply(ev, currentAttempt + 1))) {
          return;
        }
        // Persisted row remains in Postgres with its updated `nextAttemptAt` for resume/sweep.
        trackedQueueIds.delete(ev.queueId);
        return;
      }
      if (scheduledBase !== undefined) {
        const delayMs = retryAfterMs !== null ? Math.max(scheduledBase, retryAfterMs) : scheduledBase;
        const boundedDelay = Math.max(0, Math.min(Math.ceil(delayMs), MAX_SET_TIMEOUT_MS));
        if (scheduleRetry("reply ingest retry", boundedDelay, () => ingestReply(ev, currentAttempt + 1))) {
          return;
        }
      }
      if (ev.eventId) seen.delete(ev.eventId);
      log.warn(
        `hub: slack: transient ${reason} failure ingesting inbound reply after ${currentAttempt + 1} attempts; released event ${ev.eventId ?? "unknown"}`,
      );
    };

    if (ev.queueId && leaseId) {
      let claimed: Awaited<ReturnType<typeof claimSlackInboundReply>>;
      try {
        claimed = await claimSlackInboundReply(db, {
          id: ev.queueId,
          leaseId,
          slackTeamId: slack.teamId,
          now: new Date(now()),
        });
      } catch (err) {
        const cls = classifyIngestError(err);
        if (cls.permanent) {
          trackedQueueIds.delete(ev.queueId);
          log.warn(`hub: slack: permanent ${cls.reason} error claiming queued reply; aborting claim`);
          return;
        }
        await retryIngest(cls.reason);
        return;
      }
      if (!claimed) {
        trackedQueueIds.delete(ev.queueId);
        return;
      }
      leaseAcquired = true;
      currentAttempt = claimed.attempts;
      acceptedUserId = claimed.acceptedUserId;
      acceptedBindingMode = claimed.acceptedBindingMode;
      deferredFallbackCreatedAt =
        claimed.acceptedBindingMode === "unbound" && claimed.acceptedUserId === null
          ? claimed.createdAt
          : null;
      deferredAuthUserIds =
        claimed.acceptedBindingMode === "unbound" && claimed.acceptedUserId === null
          ? claimed.deferredAuthUserIds
          : null;
    }

    const bot = await api.botUserId().catch(() => null);
    if (bot && ev.user === bot) {
      await finishQueueRow();
      return;
    }
    let org: string;
    let post: Awaited<ReturnType<typeof findSlackPostByMessageTs>>;
    try {
      org = await orgId();
      // Fast indexed lookup before touching Slack's users API: unrelated Slack threads exit immediately.
      post = await findSlackPostByMessageTs(db, org, ev.channel, ev.threadTs);
    } catch (err) {
      const cls = classifyIngestError(err);
      if (cls.permanent) {
        log.warn(`hub: slack: permanent ${cls.reason} error looking up tracked post; dropping queued reply`);
        await finishQueueRow();
        return;
      }
      await retryIngest(cls.reason);
      return;
    }
    if (!post) {
      await finishQueueRow();
      return;
    }

    const queueLease = ev.queueId && leaseId ? { id: ev.queueId, leaseId, now: new Date(now()) } : undefined;
    // Legacy pre-0045 queue rows carry unknown original attribution (`legacy_unverified`): quarantine
    // them immediately with a durable denial receipt without depending on live `users.info`.
    if (acceptedBindingMode === "legacy_unverified") {
      let legacyResult: Awaited<ReturnType<typeof ingestSlackThreadReply>>;
      try {
        legacyResult = await ingestSlackThreadReply(db, {
          orgId: org,
          channelId: ev.channel,
          threadTs: ev.threadTs,
          messageTs: ev.messageTs,
          authorEmail: "",
          slackTeamId: slack.teamId,
          slackUserId: ev.user,
          requireSlackBinding: requireBinding,
          expectedOidcIssuer,
          isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
          acceptedBindingMode: "legacy_unverified",
          expectedBoundUserId: null,
          body: ev.text.trim() || "(unverified legacy reply)",
          ...(queueLease ? { queueLease } : {}),
        });
      } catch (err) {
        const cls = classifyIngestError(err);
        if (cls.permanent) {
          log.warn(`hub: slack: permanent ${cls.reason} error quarantining legacy reply; dropping row`);
          await finishQueueRow();
          return;
        }
        await retryIngest(cls.reason);
        return;
      }
      if (legacyResult.status === "ignored" && legacyResult.reason === "lease_lost") {
        if (ev.queueId) trackedQueueIds.delete(ev.queueId);
        return;
      }
      await finishQueueRow();
      return;
    }

    // Always verify live Slack member eligibility (not cached) so a user downgraded to a Slack
    // guest or deactivated within the 1-hour directory TTL cannot author inbound Hub comments.
    // Because the webhook already persisted the reply and returned HTTP 200, transient `users.info`
    // or DB failures update `next_attempt_at` in Postgres and schedule bounded retries so restarts
    // during a 429 cooldown never lose the reply.
    const lookup = await directory.getDetailed(ev.user, { left: 1 }, { fresh: true });
    if (lookup.status === "error") {
      await retryIngest("users.info", lookup.retryAfterMs);
      return;
    }
    const slackUser = lookup.user;
    let email = slackUser ? nutrientEmail(slackUser, slack.teamId, config.allowedEmailDomains) : null;
    // For deferred unbound email-fallback replies (accepted during a `users.info` outage), require
    // strict temporally valid Slack profile evidence (`user.updated < floor(message_ts)`) so a
    // same-second or mid-outage profile-email change can never misattribute the queued reply to a
    // different Hub user.
    if (email && acceptedBindingMode === "unbound" && acceptedUserId === null) {
      if (!hasTemporallyValidSlackProfile(slackUser, ev.messageTs)) {
        email = null;
      }
    }
    if (!email) {
      let denialOutcome: Awaited<ReturnType<typeof recordSlackInboundDenialReceipt>>;
      try {
        denialOutcome = await recordSlackInboundDenialReceipt(db, {
          orgId: org,
          itemId: post.itemId,
          channelId: ev.channel,
          messageTs: ev.messageTs,
          slackUserId: ev.user,
          reason: "unverified_user",
          ...(ev.queueId && leaseId ? { queueLease: { id: ev.queueId, leaseId, now: new Date(now()) } } : {}),
        });
      } catch (err) {
        const cls = classifyIngestError(err);
        if (cls.permanent) {
          log.warn(
            `hub: slack: permanent ${cls.reason} error auditing unverified Slack user; dropping queued reply`,
          );
          await finishQueueRow();
          return;
        }
        await retryIngest(cls.reason);
        return;
      }
      if (denialOutcome === "lease_lost") {
        if (ev.queueId) trackedQueueIds.delete(ev.queueId);
        return;
      }
      await finishQueueRow();
      return;
    }

    const body = formatSlackReplyText(ev.text, (id) => directory.cachedUserName(id));
    if (!body) {
      await finishQueueRow();
      return;
    }

    let result: Awaited<ReturnType<typeof ingestSlackThreadReply>>;
    try {
      result = await ingestSlackThreadReply(db, {
        orgId: org,
        channelId: ev.channel,
        threadTs: ev.threadTs,
        messageTs: ev.messageTs,
        authorEmail: email,
        slackTeamId: slack.teamId,
        slackUserId: ev.user,
        requireSlackBinding: requireBinding,
        expectedOidcIssuer,
        isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
        acceptedBindingMode,
        expectedBoundUserId: acceptedUserId,
        ...(deferredFallbackCreatedAt ? { deferredFallbackCreatedAt, deferredAuthUserIds } : {}),
        body,
        ...(ev.queueId && leaseId ? { queueLease: { id: ev.queueId, leaseId, now: new Date(now()) } } : {}),
      });
    } catch (err) {
      const cls = classifyIngestError(err);
      if (cls.permanent) {
        log.warn(`hub: slack: permanent ${cls.reason} error ingesting queued reply; dropping row`);
        await finishQueueRow();
        return;
      }
      await retryIngest(cls.reason);
      return;
    }
    if (result.status === "ignored" && result.reason === "lease_lost") {
      if (ev.queueId) trackedQueueIds.delete(ev.queueId);
      return;
    }
    await finishQueueRow();
    if (result.status === "created") {
      opts.onInboundComment?.();
    }
  }

  async function resumePendingReplies(): Promise<number> {
    if (stopped) return 0;
    const org = await orgId();
    const rows = await listPendingSlackInboundReplies(db, org, {
      slackTeamId: slack.teamId,
      now: new Date(now()),
    });
    let resumed = 0;
    for (const row of rows) {
      if (stopped) break;
      if (trackedQueueIds.has(row.id)) continue;
      const ev: SlackThreadReplyEvent & {
        eventId?: string;
        queueId: string;
        acceptedUserId: string | null;
        acceptedBindingMode: "bound" | "unbound" | "legacy_unverified" | null;
      } = {
        channel: row.channelId,
        user: row.slackUserId,
        threadTs: row.threadTs,
        messageTs: row.messageTs,
        text: row.bodyText,
        queueId: row.id,
        acceptedUserId: row.acceptedUserId,
        acceptedBindingMode: row.acceptedBindingMode,
        ...(row.eventId ? { eventId: row.eventId } : {}),
      };
      const delayMs = row.nextAttemptAt.getTime() - now();
      if (delayMs <= 0) {
        trackedQueueIds.add(row.id);
        if (enqueue("reply ingest resume", () => ingestReply(ev, row.attempts))) {
          resumed++;
        } else {
          trackedQueueIds.delete(row.id);
        }
      } else {
        trackedQueueIds.add(row.id);
        if (scheduleRetry("reply ingest resume", delayMs, () => ingestReply(ev, row.attempts))) {
          resumed++;
        } else {
          trackedQueueIds.delete(row.id);
        }
      }
    }
    return resumed;
  }

  function start(): void {
    if (stopped || sweepInterval !== null) return;
    void resumePendingReplies().catch((err) =>
      log.warn(
        `hub: slack: initial inbound reply recovery failed: ${api.redact(String((err as Error).message))}`,
      ),
    );
    sweepInterval = setInterval(() => {
      void resumePendingReplies().catch((err) =>
        log.warn(
          `hub: slack: inbound reply recovery sweep failed: ${api.redact(String((err as Error).message))}`,
        ),
      );
    }, 30_000);
    sweepInterval.unref?.();
  }

  function stop(): void {
    stopped = true;
    if (sweepInterval !== null) {
      clearInterval(sweepInterval);
      sweepInterval = null;
    }
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    trackedQueueIds.clear();
  }

  const ok = () => new Response(null, { status: 200 });

  async function handle(req: Request): Promise<Response> {
    let body: Uint8Array;
    try {
      body = await readBodyLimited(req, SLACK_EVENT_MAX_BYTES);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, "invalid", "could not read the request body");
    }
    const verdict = verifier.check(
      {
        signature: req.headers.get("x-slack-signature"),
        timestamp: req.headers.get("x-slack-request-timestamp"),
      },
      body,
    );
    if (!verdict.ok) {
      logRefusal(verdict.reason);
      throw new HttpError(401, "unauthenticated", "request signature refused");
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
      if (!payload || typeof payload !== "object") throw new Error();
    } catch {
      throw new HttpError(400, "invalid", "expected a JSON event");
    }
    if (payload.type === "url_verification") {
      const challenge = typeof payload.challenge === "string" ? payload.challenge.slice(0, 200) : "";
      return new Response(JSON.stringify({ challenge }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (payload.type !== "event_callback") return ok();
    if (payload.team_id !== slack.teamId) {
      log.warn("hub: slack: event from another workspace dropped");
      return ok();
    }
    const eventId = typeof payload.event_id === "string" ? payload.event_id : null;
    if (eventId && seen.has(eventId)) return ok();
    const e = (payload.event ?? {}) as Record<string, unknown>;
    if (e.type === "link_shared") {
      const source = typeof e.source === "string" ? e.source : null;
      const channel = typeof e.channel === "string" ? e.channel : "";
      // A composer preview has no audience yet; Slack sends the event again once it is posted.
      if (source === "composer" || channel === "COMPOSER") return ok();
      const user = typeof e.user === "string" ? e.user : "";
      const messageTs = typeof e.message_ts === "string" ? e.message_ts : "";
      const links = Array.isArray(e.links)
        ? e.links
            .map((l) =>
              l && typeof (l as { url?: unknown }).url === "string" ? (l as { url: string }).url : null,
            )
            .filter((u): u is string => u !== null)
        : [];
      if (!channel || !user || !messageTs || links.length === 0) return ok();
      if (!enqueue("unfurl", () => unfurl({ channel, user, messageTs, source, links }))) {
        // Not taken and not remembered: the answer is an error, so Slack sends the event again
        // (it retries an event that did not get a 2xx), and the retry is not mistaken for a repeat.
        log.warn("hub: slack: unfurl queue full, event refused for Slack to send again");
        throw new HttpError(503, "unavailable", "busy; send the event again");
      }
      // Remembered only once taken, so a retry of an event this process is handling is dropped.
      if (eventId) remember(eventId);
      return ok();
    }
    if (e.type === "message") {
      // Only human replies inside a thread: drop bots, edits/deletes, and top-level messages.
      if (e.bot_id || e.app_id || e.bot_profile) return ok();
      if (e.subtype !== undefined && e.subtype !== "thread_broadcast") return ok();
      const channel = typeof e.channel === "string" ? e.channel : "";
      const user = typeof e.user === "string" ? e.user : "";
      const ts = typeof e.ts === "string" ? e.ts : "";
      const threadTs = typeof e.thread_ts === "string" ? e.thread_ts : "";
      const text = typeof e.text === "string" ? e.text : "";
      if (!channel || !user || !ts || !threadTs || threadTs === ts || !text.trim()) return ok();
      if (waiting.length >= SLACK_QUEUE_WAITING) {
        log.warn("hub: slack: event queue full, reply refused for Slack to send again");
        throw new HttpError(503, "unavailable", "busy; send the event again");
      }
      // Atomically check tracked post + live item status (`items FOR SHARE`), consult durable
      // receipts, snapshot the Slack user's current Hub binding (or verified fallback identity on
      // non-OIDC deployments), and persist accepted replies BEFORE acknowledging HTTP 200 so
      // neither a 429/restart drops the reply nor a deleted item or mid-outage rebind/email-change
      // misattributes it.
      let org: string;
      let queued: Awaited<ReturnType<typeof enqueueSlackInboundReply>>;
      try {
        org = await orgId();
        queued = await enqueueSlackInboundReply(db, {
          orgId: org,
          slackTeamId: slack.teamId,
          channelId: channel,
          threadTs,
          messageTs: ts,
          slackUserId: user,
          bodyText: text,
          eventId,
          requireBinding,
          expectedOidcIssuer,
          isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
          now: new Date(now()),
        });
      } catch {
        throw new HttpError(503, "unavailable", "temporarily unavailable; send the event again");
      }
      if (queued.needsFallbackIdentity) {
        // Unbound sender in Cloudflare Access / dev email-fallback mode: establish and pin the
        // sender's live verified Slack profile email at acceptance so a later profile-email change
        // during a cooldown cannot credit this message to a different Hub commenter.
        // If `users.info` is temporarily unavailable/rate-limited, persist the reply durably in
        // `slack_inbound_queue` BEFORE acknowledging HTTP 200 (so Slack's finite retry window
        // cannot drop it) and require temporally valid `user.updated <= message_ts` + pre-existing
        // Hub user evidence when the background worker retries.
        const lookup = await directory.getDetailed(user, { left: 1 }, { fresh: true });
        if (lookup.status === "error") {
          const baseDelay = ingestRetryDelays[0] ?? 1_000;
          const retryDelayMs =
            lookup.retryAfterMs !== null ? Math.max(baseDelay, lookup.retryAfterMs) : baseDelay;
          try {
            queued = await enqueueSlackInboundReply(db, {
              orgId: org,
              slackTeamId: slack.teamId,
              channelId: channel,
              threadTs,
              messageTs: ts,
              slackUserId: user,
              bodyText: text,
              eventId,
              requireBinding,
              expectedOidcIssuer,
              isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
              deferFallbackIdentity: true,
              initialNextAttemptAt: new Date(now() + retryDelayMs),
              now: new Date(now()),
            });
          } catch {
            throw new HttpError(503, "unavailable", "temporarily unavailable; send the event again");
          }
          if (queued.tracked && queued.id && queued.inserted) {
            const deferredId = queued.id;
            const boundedDelay = Math.max(0, Math.min(Math.ceil(retryDelayMs), MAX_SET_TIMEOUT_MS));
            trackedQueueIds.add(deferredId);
            if (
              !scheduleRetry("reply ingest deferred fallback", boundedDelay, () =>
                ingestReply({
                  channel,
                  user,
                  threadTs,
                  messageTs: ts,
                  text,
                  queueId: deferredId,
                  acceptedUserId: null,
                  acceptedBindingMode: "unbound",
                  ...(eventId ? { eventId } : {}),
                }),
              )
            ) {
              trackedQueueIds.delete(deferredId);
            }
          }
          if (eventId) remember(eventId);
          return ok();
        }
        const rawVerifiedEmail = lookup.user
          ? nutrientEmail(lookup.user, slack.teamId, config.allowedEmailDomains)
          : null;
        // Enforce the exact same strict `user.updated < floor(message_ts)` profile-timestamp gate
        // before pinning an unbound fallback identity on a successful first `users.info` lookup so
        // an older or redelivered reply can never be attributed to a newer profile email.
        const verifiedEmail =
          rawVerifiedEmail && hasTemporallyValidSlackProfile(lookup.user, ts) ? rawVerifiedEmail : null;
        if (!verifiedEmail) {
          try {
            await recordSlackInboundDenialReceipt(db, {
              orgId: org,
              itemId: queued.itemId,
              channelId: channel,
              messageTs: ts,
              slackUserId: user,
              reason: "unverified_user",
            });
          } catch {
            throw new HttpError(503, "unavailable", "temporarily unavailable; send the event again");
          }
          if (eventId) remember(eventId);
          return ok();
        }
        try {
          queued = await enqueueSlackInboundReply(db, {
            orgId: org,
            slackTeamId: slack.teamId,
            channelId: channel,
            threadTs,
            messageTs: ts,
            slackUserId: user,
            bodyText: text,
            eventId,
            requireBinding,
            expectedOidcIssuer,
            isEmailAllowed: (e) => emailDomainAllowed(e, config.allowedEmailDomains),
            acceptedFallbackEmail: verifiedEmail,
            now: new Date(now()),
          });
        } catch {
          throw new HttpError(503, "unavailable", "temporarily unavailable; send the event again");
        }
      }
      if (!queued.tracked || !queued.id) {
        if (eventId) remember(eventId);
        return ok();
      }
      const queuedId = queued.id;
      if (queued.inserted) {
        trackedQueueIds.add(queuedId);
        if (
          !enqueue("reply ingest", () =>
            ingestReply({
              channel,
              user,
              threadTs,
              messageTs: ts,
              text,
              queueId: queuedId,
              acceptedUserId: queued.acceptedUserId,
              acceptedBindingMode: queued.acceptedBindingMode,
              ...(eventId ? { eventId } : {}),
            }),
          )
        ) {
          // Persisted durably in Postgres; release local tracking so recovery sweep picks it up.
          trackedQueueIds.delete(queuedId);
        }
      }
      if (eventId) remember(eventId);
      return ok();
    }
    return ok();
  }

  return {
    handle,
    resumePendingReplies,
    start,
    stop,
    directory,
    resolveAudience,
    orgId,
    nutrientEmail: (user) => nutrientEmail(user, slack.teamId, config.allowedEmailDomains),
    idle: () =>
      running === 0 && waiting.length === 0 && scheduledRetries === 0
        ? Promise.resolve()
        : new Promise<void>((r) => idleWaiters.push(r)),
  };
}
