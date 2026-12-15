// A small fake of the Slack Web API for tests (CI never calls Slack). It runs a
// node:http server in the test process on 127.0.0.1 and implements the methods the hub calls,
// shaped as docs.slack.dev describes them (read 2026-11-23; not compared with live Slack):
//   POST /api/conversations.info     {ok, channel: {id, is_shared, is_ext_shared, is_org_shared,
//                                     is_pending_ext_shared, is_im, is_mpim, is_channel, is_private,
//                                     is_archived, num_members}}; a channel is public unless
//                                     `is_private` is set on it
//   POST /api/conversations.members  {ok, members: [...], response_metadata: {next_cursor}}, paged
//                                     by `limit` and `cursor`
//   POST /api/users.info             {ok, user: {...}} or {ok: false, error: "user_not_found"}
//   POST /api/users.list             {ok, members: [...], response_metadata: {next_cursor}}, paged
//   POST /api/chat.unfurl            {ok}; records the target and the parsed `unfurls`
//   POST /api/users.lookupByEmail    {ok, user} or {ok: false, error: "users_not_found"}
//   POST /api/auth.test              {ok, user_id: the bot, team_id}
//   POST /api/chat.postMessage       {ok, ts}; refuses with not_in_channel unless the bot (`botId`)
//                                     is among the channel's members; records `messages`
//   POST /api/chat.update            {ok}; replaces a recorded message, keeping its `history`
// Arguments are form-encoded, as the client sends them. Every request is recorded with whether the
// bearer token matched; a wrong token answers {ok: false, error: "invalid_auth"}. `failNext` makes
// the next calls of a method answer with an error code or an HTTP status (with `afterEffect`, after
// carrying the call out). With `echoSecrets` set,
// error codes include the caller's Authorization header (to test that the hub never passes them on).

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { signSlackRequest } from "../src/slack/signature.js";

export type FakeSlackMethod =
  | "conversations.info"
  | "conversations.members"
  | "conversations.replies"
  | "users.info"
  | "users.list"
  | "chat.unfurl"
  | "auth.test"
  | "users.lookupByEmail"
  | "chat.postMessage"
  | "chat.update";

export interface FakeSlackUser {
  id: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
  real_name?: string;
  updated?: number;
  profile?: { email?: string; real_name?: string; display_name?: string };
}

export interface FakeSlackChannel {
  id: string;
  members: string[];
  is_shared?: boolean;
  is_ext_shared?: boolean;
  is_org_shared?: boolean;
  is_pending_ext_shared?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
  /** A private channel. Default false: a public channel, as `conversations.create` makes one. */
  is_private?: boolean;
  /** chat.postMessage and chat.update answer `is_archived`. */
  is_archived?: boolean;
  /** Leave out num_members in conversations.info (as Slack may for direct messages). */
  hideNumMembers?: boolean;
}

export interface FakeSlackRequest {
  method: string;
  args: Record<string, string>;
  tokenOk: boolean;
}

export interface FakeSlackFailure {
  /** Slack error code, answered as HTTP 200 {ok: false, error}. */
  error?: string;
  /** An HTTP status instead (429 sends Retry-After: 1). */
  status?: number;
  times?: number;
  /**
   * Carry the call out first (a chat.postMessage stores its message), then answer with the error
   * or status: Slack failing after it acted, as its method reference allows for `internal_error`.
   */
  afterEffect?: boolean;
}

export interface FakeSlackUnfurl {
  channel: string | null;
  ts: string | null;
  unfurls: Record<string, { blocks: unknown[] }>;
}

export interface FakeSlackMessage {
  channel: string;
  ts: string;
  threadTs: string | null;
  text: string;
  blocks: unknown[];
  args: Record<string, string>;
  user?: string | null;
  botId?: string | null;
  metadata?: { event_type: string; event_payload: Record<string, unknown> } | null;
  /** Earlier versions, oldest first, when chat.update replaced it. */
  history: { text: string; blocks: unknown[] }[];
}

export class FakeSlack {
  readonly token: string;
  readonly signingSecret: string;
  readonly teamId: string;
  readonly users = new Map<string, FakeSlackUser>();
  readonly channels = new Map<string, FakeSlackChannel>();
  readonly requests: FakeSlackRequest[] = [];
  readonly unfurls: FakeSlackUnfurl[] = [];
  /** Messages the bot posted, in order. chat.postMessage needs the bot in the channel's members. */
  readonly messages: FakeSlackMessage[] = [];
  /** The bot's own user (a member of this workspace, is_bot). Add it to a channel to "invite" it. */
  readonly botId: string;
  #nextTs = 1;
  echoSecrets = false;
  #failures = new Map<string, FakeSlackFailure[]>();
  #server: Server | null = null;
  #nextUser = 1;
  #nextChannel = 1;
  url = "";

  constructor(opts: { teamId?: string } = {}) {
    this.token = `xoxb-fake-${randomBytes(12).toString("hex")}`;
    this.signingSecret = `fake_signing_${randomBytes(16).toString("hex")}`;
    this.teamId = opts.teamId ?? `T${randomBytes(4).toString("hex").toUpperCase()}`;
    this.botId = "UBOT00001";
    this.users.set(this.botId, {
      id: this.botId,
      team_id: this.teamId,
      is_bot: true,
      real_name: "Artifact Hub",
      profile: { real_name: "Artifact Hub" },
    });
  }

  /** Thread replies under one message. */
  replies(channel: string, threadTs: string): FakeSlackMessage[] {
    return this.messages.filter((m) => m.channel === channel && m.threadTs === threadTs);
  }

  /** The environment the hub reads for this fake. */
  env(): Record<string, string> {
    return {
      SLACK_BOT_TOKEN: this.token,
      SLACK_SIGNING_SECRET: this.signingSecret,
      SLACK_API_URL: `${this.url}/api`,
      SLACK_TEAM_ID: this.teamId,
    };
  }

  /** A Nutrient member of this workspace unless `extra` says otherwise. */
  addUser(email: string | null, extra: Partial<FakeSlackUser> = {}): string {
    const id = extra.id ?? `U${String(this.#nextUser++).padStart(8, "0")}`;
    const local = email?.split("@")[0] ?? id;
    this.users.set(id, {
      id,
      team_id: this.teamId,
      real_name: local,
      updated: 1_600_000_000,
      ...extra,
      profile: { real_name: local, display_name: local, ...(email ? { email } : {}), ...extra.profile },
    });
    return id;
  }

  addChannel(members: string[], extra: Partial<FakeSlackChannel> = {}): string {
    const id = extra.id ?? `C${String(this.#nextChannel++).padStart(8, "0")}`;
    this.channels.set(id, { id, members: [...members], ...extra });
    return id;
  }

  calls(method: FakeSlackMethod): FakeSlackRequest[] {
    return this.requests.filter((r) => r.method === method);
  }

  failNext(method: FakeSlackMethod, failure: FakeSlackFailure) {
    const list = this.#failures.get(method) ?? [];
    list.push({ times: 1, ...failure });
    this.#failures.set(method, list);
  }

  /** Headers Slack would send for this body (signed with this fake's signing secret). */
  sign(body: string, timestampSeconds?: number) {
    return signSlackRequest(this.signingSecret, body, timestampSeconds);
  }

  /** A link_shared event_callback body, as Slack would send it. */
  linkShared(input: {
    channel: string;
    user: string;
    urls: string[];
    messageTs?: string;
    source?: string;
    teamId?: string;
    eventId?: string;
  }): string {
    return JSON.stringify({
      token: "legacy-verification-token-unused",
      team_id: input.teamId ?? this.teamId,
      api_app_id: "A0FAKEAPP",
      type: "event_callback",
      event_id: input.eventId ?? `Ev${randomBytes(6).toString("hex").toUpperCase()}`,
      event_time: Math.floor(Date.now() / 1000),
      event: {
        type: "link_shared",
        channel: input.channel,
        user: input.user,
        message_ts: input.messageTs ?? `${Math.floor(Date.now() / 1000)}.000100`,
        links: input.urls.map((url) => ({ domain: new URL(url).hostname, url })),
        source: input.source ?? "conversations_history",
        unfurl_id: `unfurl_${randomBytes(4).toString("hex")}`,
        is_bot_user_member: true,
        event_ts: `${Math.floor(Date.now() / 1000)}.000200`,
      },
    });
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      void this.#handle(req).then(
        ({ status, body, headers }) => {
          res.writeHead(status, { "Content-Type": "application/json", ...headers });
          res.end(JSON.stringify(body));
        },
        () => {
          res.writeHead(500);
          res.end();
        },
      );
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.#server ? this.#server.close(() => resolve()) : resolve()));
  }

  async #handle(
    req: IncomingMessage,
  ): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const args = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    const method = (req.url ?? "").replace(/^\/api\//, "").split("?")[0] as string;
    const auth = req.headers.authorization ?? "";
    const tokenOk = auth === `Bearer ${this.token}`;
    this.requests.push({ method, args, tokenOk });
    const fail = (error: string) => ({
      status: 200,
      body: { ok: false, error: this.echoSecrets ? `${error} ${auth}` : error },
    });
    if (!tokenOk) return fail("invalid_auth");
    const queued = this.#failures.get(method);
    const next = queued?.[0];
    if (next) {
      next.times = (next.times ?? 1) - 1;
      if (next.times <= 0) queued.shift();
      if (next.afterEffect) this.#method(method, args, fail);
      if (next.status) {
        return {
          status: next.status,
          body: { ok: false, error: this.echoSecrets ? `http ${auth}` : "http" },
          ...(next.status === 429 ? { headers: { "Retry-After": "1" } } : {}),
        };
      }
      return fail(next.error ?? "internal_error");
    }
    return this.#method(method, args, fail);
  }

  #method(
    method: string,
    args: Record<string, string>,
    fail: (error: string) => { status: number; body: unknown },
  ): { status: number; body: unknown; headers?: Record<string, string> } {
    switch (method) {
      case "conversations.info": {
        const c = this.channels.get(args.channel ?? "");
        if (!c) return fail("channel_not_found");
        return {
          status: 200,
          body: {
            ok: true,
            channel: {
              id: c.id,
              is_shared: c.is_shared ?? false,
              is_ext_shared: c.is_ext_shared ?? false,
              is_org_shared: c.is_org_shared ?? false,
              is_pending_ext_shared: c.is_pending_ext_shared ?? false,
              is_im: c.is_im ?? false,
              is_mpim: c.is_mpim ?? false,
              is_channel: !(c.is_im ?? false) && !(c.is_mpim ?? false),
              is_private: (c.is_private ?? false) || (c.is_im ?? false) || (c.is_mpim ?? false),
              is_archived: c.is_archived ?? false,
              ...(args.include_num_members === "true" && !c.hideNumMembers
                ? { num_members: c.members.length }
                : {}),
            },
          },
        };
      }
      case "conversations.members": {
        const c = this.channels.get(args.channel ?? "");
        if (!c) return fail("channel_not_found");
        return { status: 200, body: { ok: true, ...this.#page(c.members, args, "members") } };
      }
      case "conversations.replies": {
        const c = this.channels.get(args.channel ?? "");
        if (!c) return fail("channel_not_found");
        const threadTs = args.ts ?? "";
        const parent = this.messages.find((m) => m.channel === c.id && m.ts === threadTs && !m.threadTs);
        if (!parent) return fail("thread_not_found");
        const oldest = args.oldest ?? "";
        const oldestNum = oldest ? Number(oldest) : Number.NaN;
        const inclusive = args.inclusive !== "false";
        const all = this.messages
          .filter(
            (m) =>
              m.channel === c.id &&
              (m.ts === threadTs || m.threadTs === threadTs) &&
              (!oldest ||
                (Number.isFinite(oldestNum)
                  ? inclusive
                    ? Number(m.ts) >= oldestNum
                    : Number(m.ts) > oldestNum
                  : inclusive
                    ? m.ts >= oldest
                    : m.ts > oldest)),
          )
          .map((m) => ({
            ts: m.ts,
            thread_ts: m.threadTs ?? m.ts,
            user: m.user === undefined ? this.botId : m.user,
            ...(m.botId ? { bot_id: m.botId } : {}),
            text: m.text,
            blocks: m.blocks,
            ...(args.include_all_metadata === "true" && m.metadata ? { metadata: m.metadata } : {}),
          }));
        return { status: 200, body: { ok: true, ...this.#page(all, args, "messages") } };
      }
      case "users.info": {
        const u = this.users.get(args.user ?? "");
        if (!u) return fail("user_not_found");
        return { status: 200, body: { ok: true, user: u } };
      }
      case "users.lookupByEmail": {
        const e = (args.email ?? "").toLowerCase();
        const u = [...this.users.values()].find((x) => x.profile?.email?.toLowerCase() === e);
        if (!u) return fail("users_not_found");
        return { status: 200, body: { ok: true, user: u } };
      }
      case "users.list":
        return { status: 200, body: { ok: true, ...this.#page([...this.users.values()], args, "members") } };
      case "chat.unfurl": {
        let unfurls: FakeSlackUnfurl["unfurls"];
        try {
          unfurls = JSON.parse(args.unfurls ?? "");
        } catch {
          return fail("invalid_unfurls_format");
        }
        this.unfurls.push({ channel: args.channel ?? null, ts: args.ts ?? null, unfurls });
        return { status: 200, body: { ok: true } };
      }
      case "auth.test":
        return { status: 200, body: { ok: true, user_id: this.botId, team_id: this.teamId } };
      case "chat.postMessage": {
        const c = this.channels.get(args.channel ?? "");
        if (!c) return fail("channel_not_found");
        if (c.is_archived) return fail("is_archived");
        if (!c.members.includes(this.botId)) return fail("not_in_channel");
        const threadTs = args.thread_ts ?? null;
        if (threadTs && !this.messages.some((m) => m.channel === c.id && m.ts === threadTs && !m.threadTs)) {
          return fail("thread_not_found");
        }
        const baseSec = Math.max(1_800_000_000, Math.floor(Date.now() / 1000));
        const ts = `${baseSec + this.#nextTs++}.000100`;
        let parsedMetadata: FakeSlackMessage["metadata"] = null;
        if (args.metadata) {
          try {
            const m = JSON.parse(args.metadata) as {
              event_type?: unknown;
              event_payload?: unknown;
            };
            if (
              typeof m.event_type === "string" &&
              m.event_payload &&
              typeof m.event_payload === "object" &&
              !Array.isArray(m.event_payload)
            ) {
              parsedMetadata = {
                event_type: m.event_type,
                event_payload: m.event_payload as Record<string, unknown>,
              };
            }
          } catch {
            return fail("invalid_metadata_format");
          }
        }
        this.messages.push({
          channel: c.id,
          ts,
          threadTs,
          text: args.text ?? "",
          blocks: JSON.parse(args.blocks ?? "[]"),
          args,
          user: this.botId,
          metadata: parsedMetadata,
          history: [],
        });
        return { status: 200, body: { ok: true, channel: c.id, ts } };
      }
      case "chat.update": {
        const m = this.messages.find((x) => x.channel === args.channel && x.ts === args.ts);
        if (!m) return fail("message_not_found");
        if (this.channels.get(m.channel)?.is_archived) return fail("is_archived");
        m.history.push({ text: m.text, blocks: m.blocks });
        m.text = args.text ?? "";
        m.blocks = JSON.parse(args.blocks ?? "[]");
        return { status: 200, body: { ok: true, channel: m.channel, ts: m.ts } };
      }
      default:
        return fail("unknown_method");
    }
  }

  #page<T>(all: T[], args: Record<string, string>, key: string) {
    const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 100) || 100));
    const offset = args.cursor ? Number(Buffer.from(args.cursor, "base64").toString("utf8")) : 0;
    const page = all.slice(offset, offset + limit);
    const next = offset + limit < all.length ? Buffer.from(String(offset + limit)).toString("base64") : "";
    return { [key]: page, response_metadata: { next_cursor: next } };
  }
}
