// Post-on-publish and thread replies for comments (piece 2), end
// to end through the app against real Postgres and a fake Slack. Nothing here calls Slack.

import {
  claimSlackPost,
  type Db,
  findSlackPost,
  leasedSlackPosts,
  listSlackReplies,
  MemoryBlobStore,
  markSlackReplyClaimUnconfirmed,
  recordSlackPost,
  recordSlackReplyClaimMessageTs,
  releaseSlackPost,
  renewSlackPostLease,
  type SlackApi,
  SlackApiError,
  schema,
  slackFromEnv,
  slackPostsNeedingRedaction,
  slackRepliesGivenUp,
} from "@artifact-hub/core";
import { FakeSlack } from "@artifact-hub/core/testing/slack";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createSlackEvents } from "../src/slack.js";
import { createSlackPosts, DELETED_REPLY, type SlackPosts } from "../src/slack-posts.js";
import { baseEnv, devAgent, email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

// A record whose answer is lost: `recordSlackPost` runs for real (its row commits), and then the
// hub is told it failed, as when the connection drops after COMMIT. Armed per channel by a test.
const lostRecordAnswer = vi.hoisted(() => ({ channels: new Set<string>() }));
vi.mock("@artifact-hub/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@artifact-hub/core")>();
  return {
    ...core,
    recordSlackPost: async (...args: Parameters<typeof core.recordSlackPost>) => {
      const row = await core.recordSlackPost(...args);
      if (lostRecordAnswer.channels.delete(args[1].channelId)) {
        throw new Error("test: the answer to the record was lost after it committed");
      }
      return row;
    },
  };
});

const t = useTestDatabase();
let slack: FakeSlack;

beforeAll(async () => {
  slack = await new FakeSlack().start();
});
afterAll(async () => {
  await slack?.stop();
});

interface Rig {
  hub: Hub;
  posts: SlackPosts;
  lines: string[];
  /** How often the hub asked for a run soon (after a comment or a delete). */
  kicks: () => number;
}

// Every run in these tests is one the test asks for. The hub's kick (a run 250 ms after a comment
// or a delete) is counted, not carried out: a kicked run that got there first did the work, and
// the test's own `runOnce()` then reported 0, on and off under load. Rigs are stopped after each
// test for the same reason, since they all work the same database.
const rigs: SlackPosts[] = [];
afterEach(async () => {
  await Promise.all(rigs.splice(0).map((p) => p.stop()));
});

/** The client with some methods replaced; the rest go to the real one. */
function withMethods(api: SlackApi, methods: Partial<SlackApi>): SlackApi {
  return new Proxy(api, {
    get(target, prop) {
      if (prop in methods) return methods[prop as keyof SlackApi];
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

function rig(
  wrapApi?: (api: SlackApi) => SlackApi,
  wrapPosts?: (posts: SlackPosts) => SlackPosts,
  postsDb?: Db,
  brandName?: string,
): Rig {
  const lines: string[] = [];
  const log = {
    log: (l: string) => lines.push(l),
    warn: (l: string) => lines.push(l),
    error: (l: string) => lines.push(l),
  };
  const env = { ...slack.env(), BRAND_NAME: brandName };
  const config = loadConfig(baseEnv(env));
  const made = slackFromEnv(env);
  const verifier = made.verifier;
  const api = wrapApi ? wrapApi(made.api) : made.api;
  const events = createSlackEvents({ config, db: t.db, api, verifier, log });
  const posts = createSlackPosts({
    config,
    db: postsDb ?? t.db,
    deps: { db: t.db, blobs: new MemoryBlobStore() },
    api,
    events,
    log,
  });
  let kicks = 0;
  const hub = makeHub(
    t.db,
    { ...env, ORG_NAME: config.orgName },
    {
      slackEvents: events,
      slackPosts: { ...(wrapPosts ? wrapPosts(posts) : posts), kick: () => void kicks++ },
      log,
    },
  );
  rigs.push(posts);
  return { hub, posts, lines, kicks: () => kicks };
}

const slackIds = new Map<string, string>();
/** One Slack account per email. */
function slackUser(address: string): string {
  let id = slackIds.get(address);
  if (!id) {
    id = slack.addUser(address);
    slackIds.set(address, id);
  }
  return id;
}

/** A channel with the bot invited and these people in it. */
function channel(people: string[], extra: Parameters<FakeSlack["addChannel"]>[1] = {}) {
  return slack.addChannel([slack.botId, ...people.map(slackUser)], extra);
}

async function publish(
  r: Rig,
  owner: string,
  share: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  headers = session(owner),
) {
  const path = "X-Dev-Agent" in headers ? "/api/cli/items" : "/api/items";
  const res = await r.hub.app.request(
    path,
    json(
      "POST",
      { kind: "html", title: "Launch plan <!channel>", html: "<p>x</p>", share, ...extra },
      headers,
    ),
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function comment(r: Rig, who: string, itemId: string, body: string) {
  const res = await r.hub.app.request(`/api/items/${itemId}/comments`, json("POST", { body }, session(who)));
  expect(res.status).toBe(201);
  return (await res.json()) as { thread: { id: string }; comment: { id: string } };
}

async function audits(itemId: string, action: string) {
  return t.handle.sql<{ outcome: string; reason: string | null; detail: Record<string, unknown> }[]>`
    SELECT outcome, reason, detail FROM audit_events WHERE item_id = ${itemId} AND action = ${action} ORDER BY at, id`;
}

const replyText = (m: { blocks: unknown[] }) => JSON.stringify(m.blocks);

describe("a committed publish always reports its item, whatever happens to the Slack post", () => {
  /** Makes recording a post fail (a database error after Slack accepted it), for this channel only. */
  async function failRecording(ch: string) {
    await t.handle.sql.unsafe(`CREATE OR REPLACE FUNCTION test_fail_slack_post() RETURNS trigger AS $$
      BEGIN IF NEW.channel_id = '${ch}' THEN RAISE EXCEPTION 'test: recording the post failed'; END IF;
      RETURN NEW; END $$ LANGUAGE plpgsql`);
    await t.handle.sql.unsafe(`CREATE TRIGGER test_fail_slack_post BEFORE INSERT ON slack_posts
      FOR EACH ROW EXECUTE FUNCTION test_fail_slack_post()`);
    return async () => {
      await t.handle.sql.unsafe("DROP TRIGGER IF EXISTS test_fail_slack_post ON slack_posts");
    };
  }

  it("publish: Slack accepted the post and recording it failed: 201 with the item and its URL, and the post as posted, not recorded", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const undo = await failRecording(ch);
    try {
      const pub = await publish(r, owner, { organisation: "commenter", slack_channel: ch });
      expect(pub.status, JSON.stringify(pub.body)).toBe(201);
      expect(pub.body.url).toEqual(expect.any(String));
      expect(pub.body.item.id).toEqual(expect.any(String));
      expect(pub.body.slack).toMatchObject({
        posted: true,
        recorded: false,
        channel: ch,
        reason: "not_recorded",
      });
      // The card is in Slack: that is why the answer must not invite a second post.
      expect(slack.messages.some((m) => m.ts === pub.body.slack.ts)).toBe(true);
      expect(pub.body.slack.message).toMatch(/do not post it again/i);
      expect(r.lines.join("\n")).toContain("not recorded");
    } finally {
      await undo();
    }
  });

  it("slack-post: Slack accepted the post and recording it failed: 201 posted, not recorded (not a 500 that invites a retry)", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    expect(pub.status).toBe(201);
    const undo = await failRecording(ch);
    try {
      const res = await r.hub.app.request(
        `/api/items/${pub.body.item.id}/slack-posts`,
        json("POST", { channel: ch }, session(owner)),
      );
      const body = (await res.json()) as Record<string, any>;
      expect(res.status, JSON.stringify(body)).toBe(201);
      expect(body.slack).toMatchObject({
        posted: true,
        recorded: false,
        channel: ch,
        reason: "not_recorded",
      });
    } finally {
      await undo();
    }
  });

  it("slack-post: the record committed and its answer was lost: answered recorded, and audited so (R5)", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    lostRecordAnswer.channels.add(ch);
    try {
      const res = await r.hub.app.request(
        `/api/items/${itemId}/slack-posts`,
        json("POST", { channel: ch }, session(owner)),
      );
      const body = (await res.json()) as Record<string, any>;
      expect(res.status, JSON.stringify(body)).toBe(201);
      expect(lostRecordAnswer.channels.has(ch), "the record ran and its answer was lost").toBe(false);
      const [row] = await t.handle.sql<{ message_ts: string }[]>`
        SELECT message_ts FROM slack_posts WHERE item_id = ${itemId} AND channel_id = ${ch}`;
      expect(row?.message_ts, "the row committed with this post's ts").toBe(body.slack.ts);
      expect(body.slack, "the database holds this post's row").toEqual({
        posted: true,
        recorded: true,
        channel: ch,
        ts: body.slack.ts,
      });
      expect((await audits(itemId, "slack.post")).at(-1)?.detail).toMatchObject({
        recorded: true,
        slack_ts: body.slack.ts,
      });
      // And the row is the one replies go to.
      await comment(r, owner, itemId, "after a lost answer");
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
      expect(slack.replies(ch, body.slack.ts)).toHaveLength(1);
    } finally {
      lostRecordAnswer.channels.delete(ch);
    }
  });

  it("two posts of one item to one channel at once: the one whose record lost says not recorded, with its own ts", async () => {
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    let competingTs: string | null = null;
    let itemId = "";
    // Another request's post lands between this one's Slack call and its record.
    const r = rig((api) =>
      withMethods(api, {
        async postMessage(channelId, message) {
          const ts = await api.postMessage(channelId, message);
          if (channelId === ch && itemId && competingTs === null) {
            competingTs = `${ts}9`;
            const [org] = await t.handle.sql<{ org_id: string; owner_user_id: string }[]>`
              SELECT org_id, owner_user_id FROM items WHERE id = ${itemId}`;
            await recordSlackPost(t.db, {
              orgId: org?.org_id as string,
              itemId,
              channelId: ch,
              messageTs: competingTs,
              postedByUserId: org?.owner_user_id as string,
              postedByAgentId: null,
              notifiedThrough: 0,
            });
          }
          return ts;
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "commenter" });
    itemId = pub.body.item.id as string;
    const res = await r.hub.app.request(
      `/api/items/${itemId}/slack-posts`,
      json("POST", { channel: ch }, session(owner)),
    );
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.slack).toMatchObject({ posted: true, recorded: false, channel: ch });
    expect(body.slack.ts).not.toBe(competingTs);
    const [row] = await t.handle.sql<{ message_ts: string }[]>`
      SELECT message_ts FROM slack_posts WHERE item_id = ${itemId} AND channel_id = ${ch}`;
    expect(row?.message_ts, "the record is the other post's").toBe(competingTs);
    const audit = await audits(itemId, "slack.post");
    expect(audit.at(-1)?.detail).toMatchObject({ recorded: false, slack_ts: body.slack.ts });
  });

  it("publish: an unexpected hub error before anything reached Slack: 201 with the item, and the post as not posted", async () => {
    const owner = email("owner");
    const ch = channel([owner]);
    const r = rig(undefined, (posts) => ({
      ...posts,
      post: async () => {
        throw new Error("test: the database went away before the post");
      },
    }));
    const pub = await publish(r, owner, { slack_channel: ch });
    expect(pub.status, JSON.stringify(pub.body)).toBe(201);
    expect(pub.body.url).toEqual(expect.any(String));
    expect(pub.body.slack).toMatchObject({ posted: false, channel: ch, reason: "hub_error" });
    expect(slack.messages.some((m) => m.channel === ch)).toBe(false);
  });
});

describe("one card per item and channel: the post is claimed before Slack is called (R4)", () => {
  /** Rejects with `label` unless `p` settles within `ms`, so a broken rule fails an assertion, not the test timeout. */
  function within<T>(p: Promise<T>, label: string, ms = 10_000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`not within ${ms} ms: ${label}`)), ms);
    });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }
  const cards = (ch: string) => slack.messages.filter((m) => m.channel === ch && m.threadTs === null);
  const postItem = (r: Rig, owner: string, itemId: string, ch: string): Promise<Response> =>
    Promise.resolve(
      r.hub.app.request(`/api/items/${itemId}/slack-posts`, json("POST", { channel: ch }, session(owner))),
    );
  async function answer(res: Response) {
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }
  async function claimRow(itemId: string, ch: string) {
    const [row] = await t.handle.sql<{ state: string; message_ts: string | null }[]>`
      SELECT state, message_ts FROM slack_post_claims WHERE item_id = ${itemId} AND channel_id = ${ch}`;
    return row ?? null;
  }

  it("two requests at once: Slack is asked once, and the second is refused while the first is under way", async () => {
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstCalled = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      firstCalled = resolve;
    });
    let secondCalled = () => {};
    const secondStarted = new Promise<void>((resolve) => {
      secondCalled = resolve;
    });
    let calls = 0;
    // The first post is held inside its Slack call until the second request has been answered.
    const r = rig((api) =>
      withMethods(api, {
        async postMessage(channelId, message, threadTs) {
          if (channelId === ch && threadTs === undefined) {
            calls++;
            if (calls === 1) firstCalled();
            else secondCalled();
            await gate;
          }
          return api.postMessage(channelId, message, threadTs);
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    let first: Promise<Response> | null = null;
    try {
      first = postItem(r, owner, itemId, ch);
      await within(firstStarted, "the first request reached Slack");
      const second = postItem(r, owner, itemId, ch);
      const outcome = await within(
        Promise.race([
          second.then((res) => ({ kind: "answered" as const, res })),
          secondStarted.then(() => ({ kind: "a second Slack call" as const, res: null })),
        ]),
        "the second request was answered or reached Slack",
      );
      expect(calls, "Slack was asked to post the card once").toBe(1);
      expect(outcome.kind).toBe("answered");
      const refused = await answer(outcome.res as Response);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toMatchObject({ code: "slack_post_refused" });
      expect((await audits(itemId, "slack.post")).map((a) => [a.outcome, a.reason])).toEqual([
        ["denied", "post_in_progress"],
      ]);
    } finally {
      release();
    }
    const done = await answer(await within(first as Promise<Response>, "the first request was answered"));
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.slack).toMatchObject({ posted: true, recorded: true });
    expect(cards(ch)).toHaveLength(1);
    expect(await claimRow(itemId, ch)).toEqual({ state: "posted", message_ts: done.body.slack.ts });
  });

  it("a repeat after an answer of recorded: false is refused, and Slack gets no second card", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    await t.handle.sql.unsafe(`CREATE OR REPLACE FUNCTION test_fail_slack_post_r4() RETURNS trigger AS $$
      BEGIN IF NEW.channel_id = '${ch}' THEN RAISE EXCEPTION 'test: recording the post failed'; END IF;
      RETURN NEW; END $$ LANGUAGE plpgsql`);
    await t.handle.sql.unsafe(`CREATE TRIGGER test_fail_slack_post_r4 BEFORE INSERT ON slack_posts
      FOR EACH ROW EXECUTE FUNCTION test_fail_slack_post_r4()`);
    let firstAnswer: { status: number; body: Record<string, any> };
    try {
      firstAnswer = await answer(await postItem(r, owner, itemId, ch));
    } finally {
      await t.handle.sql.unsafe("DROP TRIGGER IF EXISTS test_fail_slack_post_r4 ON slack_posts");
    }
    expect(firstAnswer.body.slack).toMatchObject({ posted: true, recorded: false, reason: "not_recorded" });
    // The database works again; the caller posts again although told not to.
    const again = await answer(await postItem(r, owner, itemId, ch));
    expect(cards(ch), "one card in the channel").toHaveLength(1);
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect((await audits(itemId, "slack.post")).at(-1)).toMatchObject({
      outcome: "denied",
      reason: "already_posted",
    });
  });

  it("a repeat after a Slack call that timed out although Slack took the post is refused, and the claim stays unconfirmed", async () => {
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    let timeOutOnce = true;
    // Slack takes the post, and its answer never reaches the hub: the client reports a timeout.
    const r = rig((api) =>
      withMethods(api, {
        async postMessage(channelId, message, threadTs) {
          const ts = await api.postMessage(channelId, message, threadTs);
          if (channelId === ch && threadTs === undefined && timeOutOnce) {
            timeOutOnce = false;
            throw new SlackApiError(
              "chat.postMessage",
              "unavailable",
              null,
              null,
              "slack chat.postMessage: timed out",
            );
          }
          return ts;
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    const first = await answer(await postItem(r, owner, itemId, ch));
    const again = await answer(await postItem(r, owner, itemId, ch));
    expect(cards(ch), "one card in the channel").toHaveLength(1);
    expect(first.status, JSON.stringify(first.body)).toBe(504);
    expect(first.body.error).toMatchObject({ code: "slack_unconfirmed" });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(
      (await audits(itemId, "slack.post")).map((a) => [a.outcome, a.reason, a.detail.delivered]),
    ).toEqual([
      ["allowed", null, "unknown"],
      ["denied", "post_unconfirmed", undefined],
    ]);
    expect(await claimRow(itemId, ch)).toEqual({ state: "unconfirmed", message_ts: null });
  });

  // The statements docs/SLACK.md, "Posts the hub could not confirm", gives the operator, word for
  // word but for the placeholder.
  const CLEARABLE = `state = 'unconfirmed' OR (state = 'posting' AND created_at < now() - interval '2 minutes')`;
  const listClearable = () =>
    t.handle.sql.unsafe<{ id: string; item_id: string; channel_id: string; state: string }[]>(
      `SELECT id, item_id, channel_id, state, created_at, claimed_by_user_id, claimed_by_agent_id
FROM slack_post_claims
WHERE ${CLEARABLE}
ORDER BY created_at`,
    );
  const clearClaim = (id: string) =>
    t.handle.sql.unsafe(
      `DELETE FROM slack_post_claims
WHERE id = $1
  AND (${CLEARABLE})
RETURNING id`,
      [id],
    );

  it("an operator clears the claim of a post Slack did not take, by the documented statements, and the next request posts one card", async () => {
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    let failOnce = true;
    // The connection fails before Slack has the request: nothing is posted, and the hub cannot tell.
    const r = rig((api) =>
      withMethods(api, {
        async postMessage(channelId, message, threadTs) {
          if (channelId === ch && threadTs === undefined && failOnce) {
            failOnce = false;
            throw new SlackApiError(
              "chat.postMessage",
              "unavailable",
              null,
              null,
              "slack chat.postMessage: network error",
            );
          }
          return api.postMessage(channelId, message, threadTs);
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    const first = await answer(await postItem(r, owner, itemId, ch));
    expect(first.status, JSON.stringify(first.body)).toBe(504);
    expect(cards(ch), "Slack took nothing").toHaveLength(0);
    const listed = (await listClearable()).filter((c) => c.item_id === itemId && c.channel_id === ch);
    expect(listed.map((c) => c.state)).toEqual(["unconfirmed"]);
    // The operator looked in the channel and found no card.
    expect(await clearClaim(listed[0]?.id as string)).toHaveLength(1);
    const cleared = await answer(await postItem(r, owner, itemId, ch));
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(201);
    expect(cleared.body.slack).toMatchObject({ posted: true, recorded: true });
    expect(cards(ch)).toHaveLength(1);
  });

  it("the documented statements leave alone the claim of a request still waiting for Slack", async () => {
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let called = () => {};
    const started = new Promise<void>((resolve) => {
      called = resolve;
    });
    const r = rig((api) =>
      withMethods(api, {
        async postMessage(channelId, message, threadTs) {
          if (channelId === ch && threadTs === undefined) {
            called();
            await gate;
          }
          return api.postMessage(channelId, message, threadTs);
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    let posting: Promise<Response> | null = null;
    try {
      posting = postItem(r, owner, itemId, ch);
      await within(started, "the request reached Slack");
      const [held] = await t.handle.sql<{ id: string; state: string }[]>`
        SELECT id, state FROM slack_post_claims WHERE item_id = ${itemId} AND channel_id = ${ch}`;
      expect(held?.state).toBe("posting");
      expect(
        (await listClearable()).some((c) => c.id === held?.id),
        "not listed",
      ).toBe(false);
      expect(await clearClaim(held?.id as string), "nothing deleted").toHaveLength(0);
    } finally {
      release();
    }
    const done = await answer(await within(posting as Promise<Response>, "the request was answered"));
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(cards(ch)).toHaveLength(1);
    expect(await claimRow(itemId, ch)).toEqual({ state: "posted", message_ts: done.body.slack.ts });
  });

  it("a holder whose claim got older than the bound before it called Slack does not post", async () => {
    // At the holder's last look at its claim, the claim is made an hour old: a holder that
    // stalled, whose claim an operator may now clear.
    let armed = true;
    const atLastLook = <T extends object>(b: T, hook: () => Promise<unknown>): T =>
      new Proxy(b, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target) as unknown;
          if (prop === "then" && typeof v === "function") {
            return (ok: (x: unknown) => unknown, bad: (e: unknown) => unknown) =>
              hook().then(() => (v as (a: unknown, b: unknown) => unknown).call(target, ok, bad), bad);
          }
          if (typeof v !== "function") return v;
          return (...args: unknown[]) => {
            const out = (v as (...a: unknown[]) => unknown).apply(target, args);
            return out && typeof out === "object" ? atLastLook(out, hook) : out;
          };
        },
      });
    const wrapSelect = <T extends object>(exec: T): T =>
      new Proxy(exec, {
        get(target, prop) {
          if (prop === "select") {
            return (...cols: unknown[]) => {
              const b = (target as unknown as { select: (...a: unknown[]) => object }).select(...cols);
              return new Proxy(b, {
                get(bt, bp) {
                  const v = Reflect.get(bt, bp, bt) as unknown;
                  if (bp === "from" && typeof v === "function") {
                    return (table: unknown) => {
                      const out = (v as (x: unknown) => object).call(bt, table);
                      // The claim is read by its holder only in the freshness check.
                      if (table !== schema.slackPostClaims || !armed) return out;
                      armed = false;
                      return atLastLook(
                        out,
                        () =>
                          t.handle.sql`UPDATE slack_post_claims SET created_at = now() - interval '1 hour'
                          WHERE state = 'posting'`,
                      );
                    };
                  }
                  return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(bt) : v;
                },
              });
            };
          }
          if (prop === "transaction") {
            return (fn: (tx: object) => Promise<unknown>, ...rest: unknown[]) =>
              (
                target as unknown as {
                  transaction: (cb: (tx: object) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>;
                }
              ).transaction((tx) => fn(wrapSelect(tx)), ...rest);
          }
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    const stalling = wrapSelect(t.db) as Db;
    const r = rig(undefined, undefined, stalling);
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    const res = await answer(await postItem(r, owner, itemId, ch));
    expect(cards(ch), "no card from a holder past the bound").toHaveLength(0);
    expect(armed, "the holder looked at its claim").toBe(false);
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(await claimRow(itemId, ch)).toBeNull();
  });

  it("a Slack refusal that took nothing gives the claim back, so asking again posts", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    slack.failNext("chat.postMessage", { status: 429 });
    const limited = await answer(await postItem(r, owner, itemId, ch));
    expect(limited.status, JSON.stringify(limited.body)).toBe(503);
    expect(limited.body.error).toMatchObject({ code: "slack_unavailable" });
    expect(await claimRow(itemId, ch)).toBeNull();
    // During the 1s `Retry-After` cooldown, the shared client blocks another HTTP call to `chat.postMessage`:
    const duringCooldown = await answer(await postItem(r, owner, itemId, ch));
    expect(duringCooldown.status, JSON.stringify(duringCooldown.body)).toBe(503);
    expect(await claimRow(itemId, ch)).toBeNull();
    // Once the 1s `Retry-After` cooldown expires, asking again posts cleanly:
    await new Promise((res) => setTimeout(res, 1_050));
    const again = await answer(await postItem(r, owner, itemId, ch));
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(cards(ch)).toHaveLength(1);
  });

  it("Slack stored the card and answered ok: false internal_error: unconfirmed, the claim kept, a repeat refused", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    // The real client parses this answer: HTTP 200, {ok: false, error: "internal_error"}.
    slack.failNext("chat.postMessage", { error: "internal_error", afterEffect: true });
    const first = await answer(await postItem(r, owner, itemId, ch));
    const again = await answer(await postItem(r, owner, itemId, ch));
    expect(cards(ch), "one card in the channel").toHaveLength(1);
    expect(first.status, JSON.stringify(first.body)).toBe(504);
    expect(first.body.error).toMatchObject({ code: "slack_unconfirmed" });
    expect(await claimRow(itemId, ch)).toEqual({ state: "unconfirmed", message_ts: null });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect((await audits(itemId, "slack.post")).at(-1)).toMatchObject({
      outcome: "denied",
      reason: "post_unconfirmed",
    });
  });

  /**
   * Holds the item's row (FOR UPDATE, as a delete or a sharing change does) in a transaction of the
   * test, starts the post, waits until its claim insert waits on that row, then runs `change` in
   * the same transaction and commits. Returns the post's answer.
   */
  async function postBehindItemLock(
    r: Rig,
    owner: string,
    itemId: string,
    ch: string,
    change: (tx: typeof t.handle.sql) => Promise<unknown>,
  ) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = t.handle.sql.begin(async (tx) => {
      await tx`SELECT id FROM items WHERE id = ${itemId} FOR UPDATE`;
      locked();
      await gate;
      await change(tx as unknown as typeof t.handle.sql);
    });
    let posting: Promise<Response> | null = null;
    try {
      await within(isLocked, "the test holds the item's row");
      posting = postItem(r, owner, itemId, ch);
      // Bounded: the claim insert shows up waiting on a lock, by the statement's shape.
      let waiting = false;
      for (let i = 0; i < 500 && !waiting; i++) {
        const rows = await t.handle.sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query ILIKE 'insert into "slack_post_claims"%'`;
        waiting = rows.length > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting, "the post's claim insert waits behind the item's row lock").toBe(true);
    } finally {
      release();
    }
    await within(holder, "the change under the item's lock committed");
    return answer(await within(posting as Promise<Response>, "the post was answered"));
  }

  it("a grant removed while the claim waited for the item's row: refused, no card, no claim left", async () => {
    const r = rig();
    const owner = email("owner");
    const colleague = email("colleague");
    const ch = channel([owner, colleague], { is_private: true });
    const pub = await publish(r, owner, { people: [{ email: colleague, role: "viewer" }] });
    const itemId = pub.body.item.id as string;
    const res = await postBehindItemLock(r, owner, itemId, ch, async (tx) => {
      const removed = await tx`DELETE FROM grants WHERE item_id = ${itemId} RETURNING id`;
      expect(removed).toHaveLength(1);
    });
    expect(cards(ch), "no card for an audience that may no longer view it").toHaveLength(0);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(await claimRow(itemId, ch)).toBeNull();
    expect((await audits(itemId, "slack.post")).at(-1)).toMatchObject({
      outcome: "denied",
      reason: "audience_no_access",
    });
  });

  it("an item deleted while the claim waited for its row: not found, no card, no claim left", async () => {
    const r = rig();
    const owner = email("owner");
    const colleague = email("colleague");
    const ch = channel([owner, colleague], { is_private: true });
    const pub = await publish(r, owner, { people: [{ email: colleague, role: "viewer" }] });
    const itemId = pub.body.item.id as string;
    const res = await postBehindItemLock(r, owner, itemId, ch, async (tx) => {
      await tx`UPDATE items SET deleted_at = now() WHERE id = ${itemId}`;
    });
    expect(cards(ch), "no card for a deleted item").toHaveLength(0);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await claimRow(itemId, ch)).toBeNull();
  });

  it("the claim's insert committed and its answer was lost: this request holds it and posts", async () => {
    // A database whose next insert into slack_post_claims commits and then answers an error.
    let armed = true;
    const loseAnswer = <T extends object>(b: T): T =>
      new Proxy(b, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target) as unknown;
          if (prop === "then" && typeof v === "function") {
            return (ok: (x: unknown) => unknown, bad: (e: unknown) => unknown) =>
              (v as (a: () => never) => Promise<unknown>)
                .call(target, () => {
                  throw new Error("test: the answer to the claim was lost after it committed");
                })
                .then(ok, bad);
          }
          if (typeof v !== "function") return v;
          return (...args: unknown[]) => {
            const out = (v as (...a: unknown[]) => unknown).apply(target, args);
            return out && typeof out === "object" ? loseAnswer(out) : out;
          };
        },
      });
    const lossy = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "insert") {
          return (table: unknown) => {
            const b = target.insert(table as never);
            if (table !== schema.slackPostClaims || !armed) return b;
            armed = false;
            return loseAnswer(b);
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as Db;
    const r = rig(undefined, undefined, lossy);
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    const res = await answer(await postItem(r, owner, itemId, ch));
    expect(armed, "the claim's insert ran and its answer was lost").toBe(false);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.slack).toMatchObject({ posted: true, recorded: true });
    expect(cards(ch)).toHaveLength(1);
    expect(await claimRow(itemId, ch)).toEqual({ state: "posted", message_ts: res.body.slack.ts });
  });

  it("a claim whose holder never came back is reported as unconfirmed, not as under way, and is not posted over", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    // A holder that died between its claim and its record, long enough ago that it cannot still be
    // waiting for Slack.
    await t.handle.sql`INSERT INTO slack_post_claims
        (id, org_id, item_id, channel_id, state, claimed_by_user_id, created_at)
      SELECT gen_random_uuid(), org_id, id, ${ch}, 'posting', owner_user_id, now() - interval '1 hour'
      FROM items WHERE id = ${itemId}`;
    const res = await answer(await postItem(r, owner, itemId, ch));
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(cards(ch)).toHaveLength(0);
    expect((await audits(itemId, "slack.post")).at(-1)).toMatchObject({
      outcome: "denied",
      reason: "post_unconfirmed",
    });
  });

  it("publish: a Slack call that timed out says the post is unconfirmed, with the item created", async () => {
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const r = rig((api) =>
      withMethods(api, {
        async postMessage(channelId, message, threadTs) {
          await api.postMessage(channelId, message, threadTs);
          throw new SlackApiError(
            "chat.postMessage",
            "unavailable",
            null,
            null,
            "slack chat.postMessage: timed out",
          );
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "commenter", slack_channel: ch });
    expect(pub.status, JSON.stringify(pub.body)).toBe(201);
    expect(pub.body.url).toEqual(expect.any(String));
    expect(pub.body.slack).toMatchObject({ posted: false, channel: ch, reason: "slack_unconfirmed" });
    expect(pub.body.slack.message).toMatch(/may be in the channel/i);
  });
});

describe("post on publish (S7, D27)", () => {
  it("posts the card to a channel where everyone can open the item, and a comment becomes a thread reply", async () => {
    const r = rig(undefined, undefined, undefined, "R&D Hub");
    const owner = email("owner");
    const ch = channel([owner, email("colleague")]);
    const pub = await publish(r, owner, { organisation: "commenter", slack_channel: ch });
    expect(pub.status).toBe(201);
    expect(pub.body.slack).toMatchObject({ posted: true, channel: ch });
    const itemId = pub.body.item.id as string;
    const top = slack.messages.find((m) => m.ts === pub.body.slack.ts);
    expect(top?.threadTs).toBeNull();
    expect(replyText(top as never)).toContain("Launch plan &lt;!channel&gt;"); // escaped title
    expect(top?.args).toMatchObject({ parse: "none", link_names: "false", unfurl_links: "false" });
    expect((await audits(itemId, "slack.post")).map((a) => a.outcome)).toEqual(["allowed"]);

    await comment(r, owner, itemId, "Please check <!here> the numbers & <@U123>");
    expect(r.kicks()).toBe(1); // the hub asks for a run when a comment is written
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    const replies = slack.replies(ch, pub.body.slack.ts);
    expect(replies).toHaveLength(1);
    const blocks = replies[0]?.blocks as { type: string; text?: { type: string; text: string } }[];
    expect(replyText(replies[0] as never)).toContain("open in R&amp;D Hub");
    expect(blocks[1]).toEqual({
      type: "section",
      text: { type: "plain_text", text: "Please check <!here> the numbers & <@U123>", emoji: false },
    });
    expect(replies[0]?.text).not.toContain("numbers"); // the notification text carries no comment text
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 }); // nothing sent twice
    const notify = await audits(itemId, "slack.notify");
    expect(notify.map((a) => a.detail)).toEqual([{ slack_channel: ch, comment_number: 1, with_text: true }]);
  });

  it("cuts a long comment to 500 characters and does not replay comments made before the post", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "commenter" });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "before the post");
    const posted = await r.hub.app.request(
      `/api/items/${itemId}/slack-posts`,
      json("POST", { channel: ch }, session(owner)),
    );
    expect(posted.status).toBe(201);
    const ts = ((await posted.json()) as { slack: { ts: string } }).slack.ts;
    await comment(r, owner, itemId, "x".repeat(600));
    await r.posts.runOnce();
    const replies = slack.replies(ch, ts);
    expect(replies).toHaveLength(1);
    const blocks = (replies[0]?.blocks ?? []) as { text?: { text: string } }[];
    const text = blocks[1]?.text?.text ?? "";
    expect(text.length).toBe(500);
    expect(text.endsWith("…")).toBe(true);

    // The cut falls inside a character of two UTF-16 units: it is dropped whole, never halved.
    await comment(r, owner, itemId, `${"x".repeat(498)}😀${"y".repeat(50)}`);
    await r.posts.runOnce();
    const cut = ((slack.replies(ch, ts)[1]?.blocks ?? []) as { text?: { text: string } }[])[1]?.text?.text;
    expect(cut).toBe(`${"x".repeat(498)}😀…`);
    await comment(r, owner, itemId, `${"x".repeat(499)}😀${"y".repeat(50)}`);
    await r.posts.runOnce();
    const cut2 = ((slack.replies(ch, ts)[2]?.blocks ?? []) as { text?: { text: string } }[])[1]?.text?.text;
    expect(cut2).toBe(`${"x".repeat(499)}…`);
  });

  it("refuses channels the bot is not in or the person is not in, audiences that cannot open it, and confidential items", async () => {
    const r = rig(undefined, undefined, undefined, "R&D Hub");
    const owner = email("owner");
    const outsider = email("outsider");
    const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [
        { organisation: "viewer", slack_channel: slack.addChannel([slackUser(owner)]) },
        {},
        "bot_not_in_channel",
      ],
      [{ organisation: "viewer", slack_channel: channel([email("someone")]) }, {}, "not_a_member"],
      [{ people: [], slack_channel: channel([owner, outsider]) }, {}, "audience_no_access"],
      // Everyone in it can open the item, but the channel is public: anyone at the workspace can read it.
      [
        { people: [{ email: outsider, role: "viewer" }], slack_channel: channel([owner, outsider]) },
        {},
        "channel_public",
      ],
      [
        { organisation: "viewer", slack_channel: channel([owner], { is_ext_shared: true }) },
        {},
        "channel_shared",
      ],
      [
        { organisation: "viewer", slack_channel: channel([owner]) },
        { data_class: "confidential" },
        "data_class",
      ],
    ];
    for (const [share, extra, reason] of cases) {
      const pub = await publish(r, owner, share, extra);
      expect(pub.status).toBe(201); // the item is published whatever Slack says
      expect(pub.body.slack).toMatchObject({ posted: false, reason });
      if (reason === "bot_not_in_channel") {
        expect(pub.body.slack.message).toContain("invite the R&D Hub app");
      }
      expect((await audits(pub.body.item.id, "slack.post")).map((a) => [a.outcome, a.reason])).toEqual([
        ["denied", reason],
      ]);
    }
    const privately = await publish(r, owner, {
      people: [{ email: outsider, role: "viewer" }],
      slack_channel: channel([owner, outsider], { is_private: true }),
    });
    expect(privately.body.slack).toMatchObject({ posted: true });
    const again = await publish(r, owner, { organisation: "viewer", slack_channel: channel([owner]) });
    expect(again.body.slack.posted).toBe(true);
    const twice = await r.hub.app.request(
      `/api/items/${again.body.item.id}/slack-posts`,
      json("POST", { channel: again.body.slack.channel }, session(owner)),
    );
    expect(twice.status).toBe(409);
    expect(await twice.json()).toMatchObject({ error: { code: "slack_post_refused" } });
  });

  it("a person who is not in the channel is told not_a_member, not whether the item was posted there", async () => {
    const r = rig();
    const owner = email("owner");
    const outsider = email("outsider");
    slackUser(outsider); // in the workspace, not in the channel
    const ch = channel([owner, email("colleague")], { is_private: true });
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    expect(pub.body.slack).toMatchObject({ posted: true, recorded: true });
    const itemId = pub.body.item.id as string;
    const res = await r.hub.app.request(
      `/api/items/${itemId}/slack-posts`,
      json("POST", { channel: ch }, session(outsider)),
    );
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect((await audits(itemId, "slack.post")).at(-1)?.reason, "the refusal says nothing of the post").toBe(
      "not_a_member",
    );
    expect(body.error.message).not.toMatch(/already posted/);
  });

  it("refuses an agent without the share scope before publishing, and posts for one with it", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const weak = devAgent(owner, ["publish"]);
    const before = await t.handle.sql`SELECT count(*)::int AS n FROM items`;
    // Only slack_channel, so core's own share-scope check (for people and organisation) is not
    // what refuses it: the Slack precheck is.
    const refused = await publish(r, owner, { slack_channel: ch }, {}, weak);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: "slack_post_refused" } });
    const after = await t.handle.sql`SELECT count(*)::int AS n FROM items`;
    expect(after[0]?.n).toBe(before[0]?.n); // nothing was created

    const strong = devAgent(owner, ["publish", "share"]);
    const ok = await publish(r, owner, { organisation: "viewer", slack_channel: ch }, {}, strong);
    expect(ok.status).toBe(201);
    expect(ok.body.slack).toMatchObject({ posted: true });
    const bad = await publish(r, owner, { slack_channel: "#general" }, {}, strong);
    expect(bad.status).toBe(400);
  });
});

describe("thread replies (S8, D26)", () => {
  it("withholds the text once someone in the channel can no longer open the item", async () => {
    const r = rig();
    const owner = email("owner");
    const colleague = email("colleague");
    const ch = channel([owner, colleague]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const off = await r.hub.app.request(
      `/api/items/${itemId}/link`,
      json("PUT", { mode: "restricted" }, session(owner)),
    );
    expect(off.status).toBe(200);
    await comment(r, owner, itemId, "secret detail");
    await r.posts.runOnce();
    const replies = slack.replies(ch, pub.body.slack.ts);
    expect(replies).toHaveLength(1);
    expect(replyText(replies[0] as never)).not.toContain("secret detail");
    expect(replyText(replies[0] as never)).toContain("Open it in NuDocs Hub");
    expect((await audits(itemId, "slack.notify"))[0]?.detail).toMatchObject({
      with_text: false,
      text_withheld: "audience_no_access",
    });
  });

  it("withholds the text in a public channel once the item is no longer open to the organisation", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]); // public; its one member, the owner, can always open the item
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "for everyone");
    await r.posts.runOnce();
    await r.hub.app.request(`/api/items/${itemId}/link`, json("PUT", { mode: "restricted" }, session(owner)));
    await comment(r, owner, itemId, "owner only now");
    await r.posts.runOnce();
    const replies = slack.replies(ch, pub.body.slack.ts);
    expect(replies).toHaveLength(2);
    expect(replyText(replies[0] as never)).toContain("for everyone");
    expect(replyText(replies[1] as never)).not.toContain("owner only now");
    expect((await audits(itemId, "slack.notify")).map((a) => a.detail.text_withheld)).toEqual([
      undefined,
      "channel_public",
    ]);
  });

  it("gives up on an archived channel instead of asking Slack on every run, and resumes when it is back", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const fake = slack.channels.get(ch) as { is_archived?: boolean };
    fake.is_archived = true;
    await comment(r, owner, itemId, "into the archive 1");
    await comment(r, owner, itemId, "into the archive 2");
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(r.lines.some((l) => l.includes("given up through comment 2") && l.includes("is_archived"))).toBe(
      true,
    );
    expect((await audits(itemId, "slack.notify")).map((a) => [a.outcome, a.reason, a.detail])).toEqual([
      ["denied", "is_archived", { slack_channel: ch, comment_number: 1, skipped_through: 2 }],
    ]);
    // Nothing is left to do: the next runs do not call Slack for this post at all.
    const asked = slack.calls("chat.postMessage").length;
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.calls("chat.postMessage").length).toBe(asked);

    fake.is_archived = false;
    await comment(r, owner, itemId, "after it came back");
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    const replies = slack.replies(ch, pub.body.slack.ts);
    expect(replies).toHaveLength(1); // the two written while it was archived are not replayed
    expect(replyText(replies[0] as never)).toContain("after it came back");
  });

  it("passes over one reply Slack will not take and sends the next", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "refused by Slack");
    await comment(r, owner, itemId, "taken by Slack");
    slack.failNext("chat.postMessage", { error: "invalid_blocks" });
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    const replies = slack.replies(ch, pub.body.slack.ts);
    expect(replies).toHaveLength(1);
    expect(replyText(replies[0] as never)).toContain("taken by Slack");
    expect((await audits(itemId, "slack.notify")).map((a) => [a.outcome, a.reason])).toEqual([
      ["denied", "invalid_blocks"],
      ["allowed", null],
    ]);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
  });

  it("does not let a reply that was deleted in Slack block the thread when its comment is deleted", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const first = await comment(r, owner, itemId, "removed by hand in Slack");
    await r.posts.runOnce();
    const sent = slack.replies(ch, pub.body.slack.ts)[0];
    slack.messages.splice(slack.messages.indexOf(sent as never), 1); // someone deleted it in Slack
    const del = await r.hub.app.request(
      `/api/items/${itemId}/comments/${first.thread.id}/comments/${first.comment.id}`,
      { method: "DELETE", headers: session(owner) },
    );
    expect(del.status).toBe(200);
    await comment(r, owner, itemId, "the thread goes on");
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    expect(replyText(slack.replies(ch, pub.body.slack.ts)[0] as never)).toContain("the thread goes on");
    expect((await audits(itemId, "slack.redact")).map((a) => [a.outcome, a.reason])).toEqual([
      ["denied", "message_not_found"],
    ]);
    // Given up, not asked again.
    const asked = slack.calls("chat.update").length;
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.calls("chat.update").length).toBe(asked);
    // And listed, so that a person can look for it in Slack (`slack:given-up`).
    const givenUp = (await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === itemId);
    expect(givenUp.map((g) => [g.channelId, g.messageTs, g.reason])).toEqual([
      [ch, sent?.ts, "message_not_found"],
    ]);
  });

  it("replaces a sent reply when its comment is deleted, and never sends one deleted first", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const first = await comment(r, owner, itemId, "wrong paste");
    await r.posts.runOnce();
    const del = (c: { thread: { id: string }; comment: { id: string } }) =>
      r.hub.app.request(`/api/items/${itemId}/comments/${c.thread.id}/comments/${c.comment.id}`, {
        method: "DELETE",
        headers: session(owner),
      });
    expect((await del(first)).status).toBe(200);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
    const [sent] = slack.replies(ch, pub.body.slack.ts);
    expect(sent?.blocks).toEqual(DELETED_REPLY.blocks);
    expect(JSON.stringify(sent?.history)).toContain("wrong paste");

    const second = await comment(r, owner, itemId, "never seen");
    expect((await del(second)).status).toBe(200);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.replies(ch, pub.body.slack.ts)).toHaveLength(1);
    expect(await audits(itemId, "slack.redact")).toHaveLength(1);
  });

  it("replaces every reply with text when the item is deleted", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "one");
    await comment(r, owner, itemId, "two");
    await r.posts.runOnce();
    expect(
      (await r.hub.app.request(`/api/items/${itemId}`, { method: "DELETE", headers: session(owner) })).status,
    ).toBe(200);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 2 });
    for (const m of slack.replies(ch, pub.body.slack.ts)) expect(m.blocks).toEqual(DELETED_REPLY.blocks);
  });

  it("keeps the cursor when Slack refuses a reply, and sends it on the next run; two workers send it once", async () => {
    const r = rig();
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "retry me");
    slack.failNext("chat.postMessage", { error: "ratelimited" });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(r.lines.some((l) => l.includes("thread replies for post") && l.includes("ratelimited"))).toBe(
      true,
    );
    const other = rig();
    const results = await Promise.all([r.posts.runOnce(), other.posts.runOnce()]);
    expect(results.reduce((n, x) => n + x.replies, 0)).toBe(1);
    expect(slack.replies(ch, pub.body.slack.ts)).toHaveLength(1);
    for (const l of [...r.lines, ...other.lines]) expect(l).not.toContain(slack.token);
  });

  it("ends and extends only its own lease", async () => {
    const r = rig();
    const owner = email("owner");
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: channel([owner]) });
    const [row] = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM slack_posts WHERE item_id = ${pub.body.item.id as string}`;
    const postId = row?.id as string;
    const first = await claimSlackPost(t.db, postId, 40);
    expect(first).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 120)); // the first worker stalls past its lease
    const second = await claimSlackPost(t.db, postId, 60_000);
    expect(second).not.toBeNull();
    expect(second?.lease).not.toBe(first?.lease);

    // The first worker comes back: it can neither end nor extend the lease the second now holds.
    expect(await releaseSlackPost(t.db, first as never)).toBe(false);
    expect(await leasedSlackPosts(t.db)).toContain(postId);
    expect(await renewSlackPostLease(t.db, first as never, 60_000)).toBeNull();
    expect(await claimSlackPost(t.db, postId, 60_000)).toBeNull();

    const renewed = await renewSlackPostLease(t.db, second as never, 60_000);
    expect(renewed).not.toBeNull();
    expect(await releaseSlackPost(t.db, second as never)).toBe(false); // the lease it had before renewing
    expect(await releaseSlackPost(t.db, renewed as never)).toBe(true);
    expect(await leasedSlackPosts(t.db)).not.toContain(postId);
  });

  // A worker sends a reply, then stalls for longer than its lease before recording it. A second
  // worker takes the post and sends the same comment.
  async function takenOverMidReply(failWithdrawal: false | "transient" | "permanent") {
    const other = rig();
    let stalled = false;
    let firstTs = "";
    const r = rig((api) =>
      withMethods(api, {
        postMessage: async (ch, message, threadTs) => {
          if (threadTs && !stalled) {
            stalled = true;
            // Worker A stalls while its request is in flight to Slack (past its lease): Worker B
            // Simulate a pre-0046 replica takeover (where the second worker ignores
            // `slack_reply_claims` and posts both comments directly) so we still exercise the
            // duplicate-withdrawal & `slack_duplicate_redactions` durable retry path!
            await t.handle.sql`DELETE FROM slack_reply_claims
                               WHERE post_id IN (SELECT id FROM slack_posts WHERE message_ts = ${threadTs})`;
            await t.handle.sql`UPDATE slack_posts SET lease_until = now() - interval '1 second'
                               WHERE message_ts = ${threadTs}`;
            expect(await other.posts.runOnce()).toEqual({ replies: 2, redactions: 0 });
            const ts = await api.postMessage(ch, message, threadTs);
            firstTs = ts;
            if (failWithdrawal === "transient") slack.failNext("chat.update", { status: 429 });
            if (failWithdrawal === "permanent")
              slack.failNext("chat.update", { error: "cant_update_message" });
            return ts;
          }
          return api.postMessage(ch, message, threadTs);
        },
      }),
    );
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "sent by both workers");
    await comment(r, owner, itemId, "sent by the second only");
    const result = await r.posts.runOnce();
    const [row] = await t.handle.sql<{ id: string }[]>`SELECT id FROM slack_posts WHERE item_id = ${itemId}`;
    return {
      r,
      other,
      ch,
      itemId,
      result,
      firstTs,
      threadTs: pub.body.slack.ts as string,
      postId: row?.id as string,
    };
  }

  it("stops when another worker took its post, and takes the text out of a reply both sent", async () => {
    const x = await takenOverMidReply(false);
    expect(x.result).toEqual({ replies: 0, redactions: 0 });
    const replies = slack.replies(x.ch, x.threadTs);
    // Three, not four: the first worker did not go on to the second comment.
    expect(replies).toHaveLength(3);
    const mine = replies.find((m) => m.ts === x.firstTs);
    expect(replyText(mine as never)).not.toContain("sent by both workers");
    expect(replyText(mine as never)).toContain("commented");
    const theirs = replies.filter((m) => m.ts !== x.firstTs);
    expect(replyText(theirs[0] as never)).toContain("sent by both workers");
    expect(replyText(theirs[1] as never)).toContain("sent by the second only");
    // Every reply that still carries text is recorded, so a deleted comment can be replaced.
    const recorded = await listSlackReplies(t.db, x.postId);
    expect(recorded.map((m) => m.messageTs)).toEqual(theirs.map((m) => m.ts));
    expect(x.r.lines.some((l) => l.includes("was sent twice"))).toBe(true);
    expect(x.r.lines.some((l) => l.includes("was taken by another worker"))).toBe(true);
    expect((await audits(x.itemId, "slack.redact")).map((a) => [a.outcome, a.detail])).toEqual([
      [
        "allowed",
        { slack_channel: x.ch, slack_ts: x.firstTs, duplicate_of: theirs[0]?.ts, comment_number: 1 },
      ],
    ]);
    expect(await leasedSlackPosts(t.db)).not.toContain(x.postId);
    expect((await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === x.itemId)).toEqual([]);
  });

  it("sends nothing more once another worker holds its post", async () => {
    const other = rig();
    let armed = false;
    const r = rig((api) =>
      withMethods(api, {
        // The audience check of a reply run: the worker stalls in it for longer than its lease.
        conversationInfo: async (ch) => {
          const info = await api.conversationInfo(ch);
          if (armed) {
            armed = false;
            await t.handle.sql`UPDATE slack_posts SET lease_until = now() - interval '1 second'
                               WHERE channel_id = ${ch}`;
            expect(await other.posts.runOnce()).toEqual({ replies: 2, redactions: 0 });
          }
          return info;
        },
      }),
    );
    const owner = email("owner");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    await comment(r, owner, itemId, "one");
    await comment(r, owner, itemId, "two");
    armed = true;
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.replies(ch, pub.body.slack.ts)).toHaveLength(2); // each comment once
    expect(r.lines.some((l) => l.includes("was taken by another worker"))).toBe(true);
    expect(r.lines.some((l) => l.includes("was sent twice"))).toBe(false);
    expect(await audits(itemId, "slack.redact")).toEqual([]);
  });

  it("lists a reply both workers sent when its text is permanently refused by Slack", async () => {
    const x = await takenOverMidReply("permanent");
    const mine = slack.replies(x.ch, x.threadTs).find((m) => m.ts === x.firstTs);
    expect(replyText(mine as never)).toContain("sent by both workers"); // permanently refused
    expect((await listSlackReplies(t.db, x.postId)).map((m) => m.messageTs)).not.toContain(x.firstTs);
    const givenUp = (await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === x.itemId);
    expect(givenUp.map((g) => [g.channelId, g.messageTs, g.reason])).toEqual([
      [x.ch, x.firstTs, "cant_update_message"],
    ]);
  });

  it("durably retries stripping a duplicate reply after a transient 429 rate limit", async () => {
    const x = await takenOverMidReply("transient");
    const mineBefore = slack.replies(x.ch, x.threadTs).find((m) => m.ts === x.firstTs);
    expect(replyText(mineBefore as never)).toContain("sent by both workers");
    // Transient 429 MUST NOT write a terminal denied audit or give up permanently.
    expect((await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === x.itemId)).toEqual([]);
    expect(await audits(x.itemId, "slack.redact")).toEqual([]);
    // Next sweep MUST pick up the durable duplicate redaction row and strip the duplicate text!
    expect(await x.other.posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
    const mineAfter = slack.replies(x.ch, x.threadTs).find((m) => m.ts === x.firstTs);
    expect(replyText(mineAfter as never)).not.toContain("sent by both workers");
    expect(replyText(mineAfter as never)).toContain("Comment text withheld");
    const primaryRecorded = await listSlackReplies(t.db, x.postId);
    expect(primaryRecorded.map((m) => m.messageTs)).not.toContain(x.firstTs);
    expect((await audits(x.itemId, "slack.redact")).map((a) => [a.outcome, a.detail])).toEqual([
      [
        "allowed",
        {
          slack_channel: x.ch,
          slack_ts: x.firstTs,
          duplicate_of: primaryRecorded[0]?.messageTs,
          comment_number: 1,
        },
      ],
    ]);
    // Nothing left to redact on subsequent sweeps.
    expect(await x.other.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
  });

  it("durably retries stripping comment text when audience is revoked mid-send and Slack rate-limits immediate updateMessage", async () => {
    const owner = email("owner-revoke-retry");
    const viewer = email("viewer-revoke-retry");
    const ch = channel([owner, viewer], { is_private: true });
    let revokeOnReplySend = false;
    let rateLimitNextUpdate = true;
    let targetItemId = "";
    const r = rig((api) =>
      withMethods(api, {
        postMessage: async (channelId, message, threadTs) => {
          const ts = await api.postMessage(channelId, message, threadTs);
          if (revokeOnReplySend && threadTs) {
            revokeOnReplySend = false;
            // Revoke the viewer's grant while `api.postMessage` is in flight so the post-send check
            // detects the audience loss right before recording the reply.
            await t.handle.sql`DELETE FROM grants WHERE item_id = ${targetItemId}`;
          }
          return ts;
        },
        updateMessage: async (channelId, ts, message) => {
          if (rateLimitNextUpdate) {
            rateLimitNextUpdate = false;
            throw new SlackApiError(
              "chat.update",
              "rate_limited",
              null,
              5,
              "slack chat.update: rate limited",
            );
          }
          return api.updateMessage(channelId, ts, message);
        },
      }),
    );
    const pub = await publish(r, owner, {
      people: [{ email: viewer, role: "viewer" }],
      slack_channel: ch,
    });
    targetItemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const postRow = await findSlackPost(t.db, targetItemId, ch);
    expect(postRow).toBeTruthy();

    await comment(r, owner, targetItemId, "secret-after-revoke-body");
    await comment(r, owner, targetItemId, "second-pending-comment-after-revoke");
    revokeOnReplySend = true;

    // First run posts comment #1, detects audience loss, persists `redact_requested_at`, hits a
    // transient 429 on immediate `updateMessage` — MUST NOT mark redacted, MUST NOT write a
    // terminal denied `slack.redact` audit, MUST count BOTH completed sends (`replies: 2`), and
    // MUST continue delivering comment #2 via healthy `chat.postMessage` (Loop 51 P2 #2)!
    const firstRun = await r.posts.runOnce();
    expect(firstRun).toEqual({ replies: 2, redactions: 0 });
    const afterFirst = await listSlackReplies(t.db, postRow?.id as string);
    expect(afterFirst).toHaveLength(2);
    expect(afterFirst[0]?.redactRequestedAt).toBeTruthy();
    expect(afterFirst[0]?.redactedAt).toBeNull();
    expect(await audits(targetItemId, "slack.redact")).toEqual([]);
    expect((await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === targetItemId)).toEqual([]);
    // Loop 62 P2 #1: Post-send 429 persisted `redact_next_attempt_at` backoff onto the post so
    // immediate sweeps respect backoff; once backoff elapses, the next sweep redacts it.
    const [backoffRow] = await t.handle.sql<Array<{ backed_off: boolean }>>`
      SELECT (redact_next_attempt_at IS NOT NULL AND redact_next_attempt_at > clock_timestamp()) AS backed_off
      FROM slack_posts WHERE id = ${postRow?.id as string}
    `;
    expect(backoffRow?.backed_off).toBe(true);
    await t.handle.sql`
      UPDATE slack_posts SET redact_next_attempt_at = clock_timestamp() - interval '1 second'
      WHERE id = ${postRow?.id as string}
    `;

    // Next sweep MUST pick up the durable redaction request, strip comment #1's text from Slack,
    // mark `redacted_at`, and audit `slack.redact` allowed (`cause: "audience_revoked_in_flight"`).
    const secondRun = await r.posts.runOnce();
    expect(secondRun).toEqual({ replies: 0, redactions: 1 });
    const afterSecond = await listSlackReplies(t.db, postRow?.id as string);
    expect(afterSecond[0]?.redactedAt).toBeTruthy();
    const replies = slack.replies(ch, threadTs);
    expect(replies).toHaveLength(2);
    expect(replyText(replies[0] as never)).not.toContain("secret-after-revoke-body");
    expect(replyText(replies[1] as never)).not.toContain("second-pending-comment-after-revoke");
    expect(replyText(replies[0] as never)).toContain("Comment text withheld");
    expect((await audits(targetItemId, "slack.redact")).map((a) => [a.outcome, a.detail])).toEqual([
      [
        "allowed",
        {
          slack_channel: ch,
          slack_ts: replies[0]?.ts,
          comment_number: 1,
          cause: "audience_revoked_in_flight",
        },
      ],
    ]);
    // Third sweep has nothing left to do.
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
  });

  it("recovers an accepted reply before advanceSlackPost committed instead of resending, so deleting the comment redacts it", async () => {
    const r = rig();
    const owner = email("owner-uncertain-reply");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "uncertain-send-secret-text");

    // Slack accepts `chat.postMessage` (afterEffect: true) and returns `internal_error` before
    // `advanceSlackPost` ever runs.
    slack.failNext("chat.postMessage", { error: "internal_error", afterEffect: true });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.replies(ch, threadTs)).toHaveLength(1);

    // Next sweep MUST recover that exact reply via `conversations.replies` instead of posting a
    // second copy!
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    expect(slack.replies(ch, threadTs)).toHaveLength(1);

    // Deleting the Hub comment MUST redact the recovered reply so no copy keeps its text in Slack.
    const del = await r.hub.app.request(
      `/api/items/${itemId}/comments/${posted.thread.id}/comments/${posted.comment.id}`,
      {
        method: "DELETE",
        headers: session(owner),
      },
    );
    expect(del.status).toBe(200);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
    expect(slack.replies(ch, threadTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
  });

  it("strips reply text when an unauthorized member joins a private channel while postMessage is in flight", async () => {
    const owner = email("owner-mid-join");
    const viewer = email("viewer-mid-join");
    const intruder = email("intruder-mid-join");
    const intruderSlackId = slackUser(intruder);
    const ch = channel([owner, viewer], { is_private: true });
    let joinInFlight = false;
    const r = rig((api) =>
      withMethods(api, {
        postMessage: async (channelId, message, threadTs) => {
          const ts = await api.postMessage(channelId, message, threadTs);
          if (joinInFlight && threadTs) {
            joinInFlight = false;
            slack.channels.get(channelId)?.members.push(intruderSlackId);
          }
          return ts;
        },
      }),
    );
    const pub = await publish(r, owner, {
      people: [{ email: viewer, role: "viewer" }],
      slack_channel: ch,
    });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    await comment(r, owner, itemId, "private-before-intruder-joined");
    joinInFlight = true;

    const run = await r.posts.runOnce();
    expect(run).toEqual({ replies: 1, redactions: 1 });
    const replies = slack.replies(ch, threadTs);
    expect(replies).toHaveLength(1);
    expect(replyText(replies[0] as never)).not.toContain("private-before-intruder-joined");
    expect(replyText(replies[0] as never)).toContain("commented");
  });

  it("Loop 44 P1 #1: recovery matches Hub's reply by bot user + claim metadata and ignores other bots' replies", async () => {
    const r = rig();
    const owner = email("owner-other-bot");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "hub-secret-comment-behind-other-bot");

    // Another bot posts in the thread BEFORE Hub's reply lands:
    const otherBotTs = "1799999999.000100";
    slack.messages.push({
      channel: ch,
      ts: otherBotTs,
      threadTs,
      text: "Unrelated third-party bot reply",
      blocks: [],
      args: {},
      user: "UOTHERBOT",
      botId: "BOTHER001",
      history: [],
    });

    // Hub's `chat.postMessage` lands in Slack (`afterEffect: true`) and returns `internal_error`.
    slack.failNext("chat.postMessage", { error: "internal_error", afterEffect: true });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.replies(ch, threadTs)).toHaveLength(2);

    // Recovery MUST record Hub's own reply (matching bot user + claim_id metadata), NOT otherBotTs!
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    const postRow = await findSlackPost(t.db, itemId, ch);
    const recorded = await listSlackReplies(t.db, postRow?.id as string);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.messageTs).not.toBe(otherBotTs);

    // Deleting the Hub comment MUST redact Hub's reply and leave the unrelated bot's reply untouched.
    const del = await r.hub.app.request(
      `/api/items/${itemId}/comments/${posted.thread.id}/comments/${posted.comment.id}`,
      { method: "DELETE", headers: session(owner) },
    );
    expect(del.status).toBe(200);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
    const after = slack.replies(ch, threadTs);
    expect(after.find((m) => m.ts === otherBotTs)?.text).toBe("Unrelated third-party bot reply");
    expect(after.find((m) => m.ts === recorded[0]?.messageTs)?.blocks).toEqual(DELETED_REPLY.blocks);
  });

  it("Loop 44 P1 #2: does not resend after an empty history snapshot following an uncertain error, and reconciles + redacts a late-visible copy", async () => {
    const r = rig();
    const owner = email("owner-late-copy");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "late-arriving-secret-comment");

    // Capture the claim_id sent in chat.postMessage metadata while simulating a 500 timeout where
    // Slack has NOT yet surfaced the message during the first recovery snapshot.
    slack.failNext("chat.postMessage", { status: 500 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    const postCall = slack.calls("chat.postMessage").at(-1);
    const sentMeta = JSON.parse(postCall?.args.metadata ?? "{}") as {
      event_type: string;
      event_payload: { claim_id: string; comment_id: string };
    };
    expect(sentMeta.event_type).toBe("artifact_hub_comment_reply");
    expect(sentMeta.event_payload.comment_id).toBe(posted.comment.id);
    expect(slack.replies(ch, threadTs)).toHaveLength(0);

    // First recovery sweep sees `complete: true` with 0 messages: MUST NOT resend!
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.replies(ch, threadTs)).toHaveLength(0);

    // Now the original delayed Slack request finishes and surfaces in the thread!
    const lateTs = "1800009999.000100";
    slack.messages.push({
      channel: ch,
      ts: lateTs,
      threadTs,
      text: "late-arriving-secret-comment",
      blocks: [],
      args: {},
      user: slack.botId,
      metadata: sentMeta,
      history: [],
    });

    // Delete the comment, then run a sweep: Hub MUST discover the late message via its preserved
    // `unconfirmed` claim, record `lateTs`, and redact it in the same sweep without ever resending.
    const del = await r.hub.app.request(
      `/api/items/${itemId}/comments/${posted.thread.id}/comments/${posted.comment.id}`,
      { method: "DELETE", headers: session(owner) },
    );
    expect(del.status).toBe(200);
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 1 });
    expect(slack.replies(ch, threadTs)).toHaveLength(1);
    expect(slack.replies(ch, threadTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
  });

  it("Loop 44 P2 #1: missing_scope on conversations.replies does not block known-timestamp redactions or spin indefinitely", async () => {
    const r = rig();
    const owner = email("owner-missing-scope");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const c1 = await comment(r, owner, itemId, "first-known-comment");
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });

    // Second comment hits an uncertain 500 -> leaves a `sending` claim.
    await comment(r, owner, itemId, "second-uncertain-comment");
    slack.failNext("chat.postMessage", { status: 500 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });

    // Delete comment 1 (already has a known timestamp) AND fail `conversations.replies` with
    // `missing_scope` (`kind: "auth"`).
    const del1 = await r.hub.app.request(
      `/api/items/${itemId}/comments/${c1.thread.id}/comments/${c1.comment.id}`,
      { method: "DELETE", headers: session(owner) },
    );
    expect(del1.status).toBe(200);
    const repliesCallsBefore = slack.calls("conversations.replies").length;
    slack.failNext("conversations.replies", { error: "missing_scope" });

    // Sweep MUST still redact comment 1 AND transition comment 2's claim to auditable `recovery_failed`!
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
    expect(slack.replies(ch, threadTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
    expect(
      (await audits(itemId, "slack.notify")).some(
        (a) => a.outcome === "denied" && a.reason === "missing_scope",
      ),
    ).toBe(true);

    // Subsequent sweep MUST NOT spin calling `conversations.replies` again for the `recovery_failed` claim!
    const repliesCallsAfterFirst = slack.calls("conversations.replies").length;
    expect(repliesCallsAfterFirst).toBe(repliesCallsBefore + 1);
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.calls("conversations.replies").length).toBe(repliesCallsAfterFirst);

    // Loop 45 P2 #3: A subsequent comment (#3) MUST still deliver cleanly, AND `access_denied` /
    // `method_not_supported_for_channel_type` on `conversations.replies` MUST ALSO transition to
    // `recovery_failed` without stalling later replies!
    await comment(r, owner, itemId, "third-comment-progresses-after-missing-scope");
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    expect(
      slack.replies(ch, threadTs).some((m) => replyText(m as never).includes("third-comment-progresses")),
    ).toBe(true);

    await comment(r, owner, itemId, "fourth-uncertain-access-denied");
    slack.failNext("chat.postMessage", { status: 500 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    slack.failNext("conversations.replies", { error: "method_not_supported_for_channel_type" });
    await comment(r, owner, itemId, "fifth-comment-progresses-after-channel-type-refusal");
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    expect(
      (await audits(itemId, "slack.notify")).some(
        (a) => a.outcome === "denied" && a.reason === "method_not_supported_for_channel_type",
      ),
    ).toBe(true);
    expect(
      slack.replies(ch, threadTs).some((m) => replyText(m as never).includes("fifth-comment-progresses")),
    ).toBe(true);
  });

  it("Loop 45 P1 #1: hard-deleting an item after all 5 unconfirmed sweeps still triggers final reconciliation and redacts a late-visible reply", async () => {
    const r = rig();
    const owner = email("owner-hard-del-late");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "hard-deleted-late-secret");

    slack.failNext("chat.postMessage", { status: 500 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
      event_type: string;
      event_payload: { claim_id: string; comment_id: string };
    };
    expect(sentMeta.event_payload.comment_id).toBe(posted.comment.id);

    // Exhaust all 5 normal bounded reconciliation sweeps (`recovery_attempts` reaches 5):
    for (let i = 0; i < 5; i++) {
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    }
    const callsAfterExhausted = slack.calls("conversations.replies").length;
    // 6th idle sweep does ZERO `conversations.replies` calls while item & comment remain live:
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.calls("conversations.replies").length).toBe(callsAfterExhausted);

    // Now the late reply becomes visible AND the item is HARD-DELETED (physically removing its comments row)!
    const lateTs = `${Math.max(1_800_050_000, Math.floor(Date.now() / 1000) + 100)}.000100`;
    slack.messages.push({
      channel: ch,
      ts: lateTs,
      threadTs,
      text: "hard-deleted-late-secret",
      blocks: [],
      args: {},
      user: slack.botId,
      metadata: sentMeta,
      history: [],
    });
    const delItem = await r.hub.app.request(`/api/items/${itemId}`, {
      method: "DELETE",
      headers: session(owner),
    });
    expect(delItem.status).toBe(200);

    // Final deletion reconciliation MUST run despite the missing `comments` row and redact `lateTs`!
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 1 });
    expect(slack.replies(ch, threadTs)).toHaveLength(1);
    expect(slack.replies(ch, threadTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
  });

  it("Loop 45 P2 #1: paginates across multiple sweeps using oldest + persisted recovery_cursor without exhausting attempts on a long thread", async () => {
    const r = rig();
    const owner = email("owner-long-thread");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "reply-on-page-11");

    // Simulate a 500 timeout where the reply actually landed AFTER 10 pages (2,050 newer replies in the window):
    slack.failNext("chat.postMessage", { status: 500 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
      event_type: string;
      event_payload: { claim_id: string; comment_id: string };
    };
    expect(sentMeta.event_payload.comment_id).toBe(posted.comment.id);
    const baseSec = Math.max(1_800_100_000, Math.floor(Date.now() / 1000) + 10);
    for (let i = 0; i < 2050; i++) {
      slack.messages.push({
        channel: ch,
        ts: `${baseSec + i}.000100`,
        threadTs,
        text: `chatter ${i}`,
        blocks: [],
        args: {},
        user: "UOTHERUSER",
        history: [],
      });
    }
    const page11Ts = `${baseSec + 2050}.000100`;
    slack.messages.push({
      channel: ch,
      ts: page11Ts,
      threadTs,
      text: "reply-on-page-11",
      blocks: [],
      args: {},
      user: slack.botId,
      metadata: sentMeta,
      history: [],
    });

    // Sweep 1 covers pages 1..10 (2000 messages) and persists `recovery_cursor` without marking unconfirmed:
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    // Sweep 2 resumes from persisted `recovery_cursor` (page 11) and recovers `page11Ts`!
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    const postRow = await findSlackPost(t.db, itemId, ch);
    const recorded = await listSlackReplies(t.db, postRow?.id as string);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.messageTs).toBe(page11Ts);
  });

  it("Loop 45 P2 #2: claimSlackReply verifies lease ownership and skips duplicate send when another upgraded worker takes over after prepareSlackReplyDelivery", async () => {
    const other = rig();
    const owner = email("owner-lease-claim");
    const ch = channel([owner]);
    let armed = false;
    const r = rig((api) =>
      withMethods(api, {
        conversationInfo: async (channelId) => {
          const info = await api.conversationInfo(channelId);
          if (armed) {
            armed = false;
            await t.handle.sql`UPDATE slack_posts SET lease_until = now() - interval '1 second'
                               WHERE channel_id = ${channelId}`;
            expect(await other.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
          }
          return info;
        },
      }),
    );
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "delivered-once-only");
    armed = true;
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.replies(ch, threadTs)).toHaveLength(1);

    // Also test `claimSlackReply` directly with a stale lease after Worker B delivered & deleted its claim:
    const postRow = await findSlackPost(t.db, itemId, ch);
    const staleClaim = await claimSlackPost(t.db, postRow?.id as string, 60_000);
    expect(staleClaim).not.toBeNull();
    const alreadyDelivered = await (await import("@artifact-hub/core")).claimSlackReply(t.db, {
      post: staleClaim as NonNullable<typeof staleClaim>,
      commentId: posted.comment.id,
      commentNumber: 1,
      withText: true,
    });
    expect(alreadyDelivered.status).toBe("already_delivered");
    // Now expire `staleClaim`, let another worker take a fresh lease, and verify stale lease fails `lease_lost`:
    await t.handle
      .sql`UPDATE slack_posts SET lease_until = now() - interval '1 second' WHERE id = ${postRow?.id as string}`;
    const freshClaim = await claimSlackPost(t.db, postRow?.id as string, 60_000);
    expect(freshClaim).not.toBeNull();
    const lost = await (await import("@artifact-hub/core")).claimSlackReply(t.db, {
      post: staleClaim as NonNullable<typeof staleClaim>,
      commentId: posted.comment.id,
      commentNumber: 2,
      withText: true,
    });
    expect(lost.status).toBe("lease_lost");
    expect(slack.replies(ch, threadTs)).toHaveLength(1);
  });

  it("Loop 46 P1 #1/#2 & P2 #1: handles invalid_cursor expiry cleanly, persists genuine claim rows on conflict retry, and avoids claim/advance deadlocks", async () => {
    const r = rig();
    const owner = email("owner-l46");
    const ch = channel([owner]);
    const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
    const itemId = pub.body.item.id as string;
    const threadTs = pub.body.slack.ts as string;
    const posted = await comment(r, owner, itemId, "l46-expired-cursor-secret");

    // 1. P1 #2: Persist a pagination cursor on sweep 1, expire it with `invalid_cursor` on sweep 2,
    //    verify Hub clears the cursor, restarts from `oldest`, discovers + redacts the reply, AND
    //    delivers the subsequent comment!
    slack.failNext("chat.postMessage", { status: 500 });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
      event_type: string;
      event_payload: { claim_id: string; comment_id: string };
    };
    const baseSec = Math.max(1_800_200_000, Math.floor(Date.now() / 1000) + 10);
    for (let i = 0; i < 2050; i++) {
      slack.messages.push({
        channel: ch,
        ts: `${baseSec + i}.000100`,
        threadTs,
        text: `noise ${i}`,
        blocks: [],
        args: {},
        user: "UOTHERUSER",
        history: [],
      });
    }
    // Sweep 1 hits page bound (2000 messages) and stores `recovery_cursor`:
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    const postRow = await findSlackPost(t.db, itemId, ch);
    const [storedClaim] = await t.handle.sql<Array<{ recovery_cursor: string | null }>>`
      SELECT recovery_cursor FROM slack_reply_claims WHERE post_id = ${postRow?.id as string}
    `;
    expect(storedClaim?.recovery_cursor).toBeTruthy();

    // Now remove the chatter so restart from `oldest` fits in 1 page, surface the reply, delete the
    // comment, post a second comment, AND fail the stored cursor call with `invalid_cursor`!
    slack.messages.splice(
      0,
      slack.messages.length,
      ...slack.messages.filter((m) => !m.text.startsWith("noise ")),
    );
    const recoveredTs = `${baseSec + 3000}.000100`;
    slack.messages.push({
      channel: ch,
      ts: recoveredTs,
      threadTs,
      text: "l46-expired-cursor-secret",
      blocks: [],
      args: {},
      user: slack.botId,
      metadata: sentMeta,
      history: [],
    });
    const del = await r.hub.app.request(
      `/api/items/${itemId}/comments/${posted.thread.id}/comments/${posted.comment.id}`,
      { method: "DELETE", headers: session(owner) },
    );
    expect(del.status).toBe(200);
    await comment(r, owner, itemId, "l46-second-comment-after-invalid-cursor");
    slack.failNext("conversations.replies", { error: "invalid_cursor" });

    // Sweep 2 clears `invalid_cursor`, restarts from `oldest`, recovers & redacts comment 1, AND
    // delivers comment 2 cleanly!
    expect(await r.posts.runOnce()).toEqual({ replies: 2, redactions: 1 });
    expect(slack.replies(ch, threadTs).find((m) => m.ts === recoveredTs)?.blocks).toEqual(
      DELETED_REPLY.blocks,
    );
    expect(
      slack.replies(ch, threadTs).some((m) => replyText(m as never).includes("l46-second-comment")),
    ).toBe(true);

    // 2. P1 #1 & P2 #1: Concurrent `claimSlackReply` vs `advanceSlackPost` on a fresh comment
    //    must share canonical `slack_posts` -> `slack_reply_claims` lock order (zero deadlocks) and
    //    only ever return `claimed` when a row actually exists in `slack_reply_claims`!
    const c3 = await comment(r, owner, itemId, "l46-concurrent-claim-advance");
    const core = await import("@artifact-hub/core");
    const lease1 = await claimSlackPost(t.db, postRow?.id as string, 60_000);
    expect(lease1).not.toBeNull();
    const firstClaim = await core.claimSlackReply(t.db, {
      post: lease1 as NonNullable<typeof lease1>,
      commentId: c3.comment.id,
      commentNumber: 3,
      withText: true,
    });
    expect(firstClaim.status).toBe("claimed");
    const racePost =
      firstClaim.status === "claimed" ? firstClaim.post : (lease1 as NonNullable<typeof lease1>);
    const [advRes, claimRes] = await Promise.all([
      core.advanceSlackPost(t.db, racePost, 3, {
        commentId: c3.comment.id,
        commentNumber: 3,
        messageTs: `${baseSec + 4000}.000100`,
        withText: true,
      }),
      core.claimSlackReply(t.db, {
        post: racePost,
        commentId: c3.comment.id,
        commentNumber: 3,
        withText: true,
      }),
    ]);
    expect(advRes.duplicateOf).toBeNull();
    expect(["already_delivered", "existing", "lease_lost"]).toContain(claimRes.status);
  });

  it("Loop 47 P1 #1/#2 & P2 #1/#8: atomic revoke-vs-claim, repairable missing_scope recovery + given-up report, page-2 429 cursor progress, and controlled disappearing-conflict retry", async () => {
    const core = await import("@artifact-hub/core");

    // 1. P1 #1: Two-connection race — Connection 2 holds `items FOR UPDATE` while Connection 1
    //    finishes `resolveAudience` (seeing Bob still granted) and blocks inside the combined
    //    `prepareSlackReplyDelivery` transaction; Connection 2 revokes Bob's grant and commits;
    //    Connection 1 MUST withhold comment text on its VERY FIRST outbound `chat.postMessage`!
    {
      const r = rig();
      const owner = email("owner-l47-race");
      const bob = email("bob-l47-race");
      const ch = channel([owner, bob], { is_private: true });
      const pub = await publish(r, owner, {
        people: [{ email: bob, role: "viewer" }],
        slack_channel: ch,
      });
      const itemId = pub.body.item.id as string;
      const threadTs = pub.body.slack.ts as string;
      const secretBody = "L47_SUPER_SECRET_BEFORE_REVOKE";
      await comment(r, owner, itemId, secretBody);

      let releaseRevoke!: () => void;
      const lockedReady = new Promise<void>((resolveReady) => {
        void t.handle.sql.begin(async (tx) => {
          await tx`SELECT id FROM items WHERE id = ${itemId} FOR UPDATE`;
          resolveReady();
          await new Promise<void>((resolveWait) => {
            releaseRevoke = resolveWait;
          });
          // Wait until Connection 1's `prepareSlackReplyDelivery` is actively waiting on our `items` row lock:
          for (let tries = 0; tries < 200; tries++) {
            const waiters = await tx<Array<{ pid: number }>>`
              SELECT a.pid FROM pg_stat_activity a
              WHERE a.pid <> pg_backend_pid()
                AND a.wait_event_type = 'Lock'
                AND a.query LIKE '%slack_posts%' OR (a.pid <> pg_backend_pid() AND a.wait_event_type = 'Lock' AND a.query LIKE '%items%')
            `;
            if (waiters.length > 0) break;
            await new Promise((res) => setTimeout(res, 10));
          }
          await tx`DELETE FROM grants WHERE item_id = ${itemId}`;
        });
      });
      await lockedReady;
      const runPromise = r.posts.runOnce();
      // Give Connection 1 a moment to finish `resolveAudience` and hit `items FOR SHARE`, then release:
      releaseRevoke();
      expect(await runPromise).toEqual({ replies: 1, redactions: 0 });
      const firstReplies = slack.replies(ch, threadTs);
      expect(firstReplies).toHaveLength(1);
      // Inspect the FIRST outbound `chat.postMessage` payload itself (not just post-redaction state):
      const postCalls = slack
        .calls("chat.postMessage")
        .filter((c) => c.args.channel === ch && c.args.thread_ts === threadTs);
      expect(postCalls).toHaveLength(1);
      expect(JSON.stringify(postCalls[0]?.args)).not.toContain(secretBody);
      expect(replyText(firstReplies[0] as never)).not.toContain(secretBody);
    }

    // 2. P1 #2: Accepted-then-timeout -> `missing_scope` puts claim in `recovery_failed` ->
    //    `slackRepliesGivenUp` lists the unresolved full-text claim -> scopes repaired + comment
    //    deleted -> next `runOnce()` discovers & redacts the Slack reply and clears it from given-up!
    {
      const r = rig();
      const owner = email("owner-l47-repair");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const threadTs = pub.body.slack.ts as string;
      const c1 = await comment(r, owner, itemId, "l47-secret-stranded-under-missing-scope");

      slack.failNext("chat.postMessage", { status: 500 });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
        event_type: string;
        event_payload: { claim_id: string; comment_id: string };
      };
      const landedTs = `${Math.max(1_800_300_000, Math.floor(Date.now() / 1000) + 10)}.000100`;
      slack.messages.push({
        channel: ch,
        ts: landedTs,
        threadTs,
        text: "l47-secret-stranded-under-missing-scope",
        blocks: [],
        args: {},
        user: slack.botId,
        metadata: sentMeta,
        history: [],
      });

      // Sweep 1 hits repairable `missing_scope`: transitions to `recovery_failed`.
      slack.failNext("conversations.replies", { error: "missing_scope" });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      // Unresolved full-text claim MUST appear in `slackRepliesGivenUp` (`slack:given-up`)!
      const givenUpBefore = (await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === itemId);
      expect(givenUpBefore).toHaveLength(1);
      expect(givenUpBefore[0]?.channelId).toBe(ch);
      expect(givenUpBefore[0]?.messageTs).toBeNull();
      expect(givenUpBefore[0]?.threadTs).toBe(threadTs);
      expect(givenUpBefore[0]?.reason).toBe("recovery_failed");

      // Scopes are now repaired AND the Hub comment is deleted -> next sweep discovers & redacts!
      const del = await r.hub.app.request(
        `/api/items/${itemId}/comments/${c1.thread.id}/comments/${c1.comment.id}`,
        { method: "DELETE", headers: session(owner) },
      );
      expect(del.status).toBe(200);
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 1 });
      expect(slack.replies(ch, threadTs).find((m) => m.ts === landedTs)?.blocks).toEqual(
        DELETED_REPLY.blocks,
      );
      expect((await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === itemId)).toEqual([]);
    }

    // 3. P2 #1: Older post hits page-2 `conversations.replies` HTTP 429 -> real `SlackWebClient`
    //    preserves page 1 progress (`recovery_cursor` saved!), newer post's pending redaction STILL
    //    completes in the SAME sweep, and the next sweep resumes directly at page 2 (never re-fetches page 1)!
    {
      let failPage2Once = true;
      let fakeNow = Date.now();
      const repliesCursorsSeen: Array<string | null> = [];
      const page2Client = new core.SlackWebClient({
        token: slack.token,
        baseUrl: slack.env().SLACK_API_URL,
        now: () => fakeNow,
        fetch: async (input, init) => {
          const urlStr =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr.includes("/conversations.replies") && typeof init?.body === "string") {
            const params = new URLSearchParams(init.body);
            const cur = params.get("cursor");
            repliesCursorsSeen.push(cur);
            if (cur && failPage2Once) {
              failPage2Once = false;
              return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
                status: 429,
                headers: { "Content-Type": "application/json", "Retry-After": "1" },
              });
            }
          }
          return globalThis.fetch(input, init);
        },
      });
      const r = rig(() => page2Client);
      const owner = email("owner-l47-page2-429");
      const chOld = channel([owner]);
      const chNew = channel([owner]);
      const pubOld = await publish(r, owner, { organisation: "viewer", slack_channel: chOld });
      const oldItemId = pubOld.body.item.id as string;
      const oldThreadTs = pubOld.body.slack.ts as string;
      await comment(r, owner, oldItemId, "l47-page2-reply");

      // Leave a `sending` claim on the older post and place its landed message on page 2 (after 210 chatter rows):
      slack.failNext("chat.postMessage", { status: 500 });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
        event_type: string;
        event_payload: { claim_id: string; comment_id: string };
      };
      const baseSec = Math.max(1_800_400_000, Math.floor(Date.now() / 1000) + 10);
      for (let i = 0; i < 210; i++) {
        slack.messages.push({
          channel: chOld,
          ts: `${baseSec + i}.000100`,
          threadTs: oldThreadTs,
          text: `p2-chatter-${i}`,
          blocks: [],
          args: {},
          user: "UOTHERUSER",
          history: [],
        });
      }
      const page2Ts = `${baseSec + 250}.000100`;
      slack.messages.push({
        channel: chOld,
        ts: page2Ts,
        threadTs: oldThreadTs,
        text: "l47-page2-reply",
        blocks: [],
        args: {},
        user: slack.botId,
        metadata: sentMeta,
        history: [],
      });

      // Publish a newer post, deliver a comment, then delete it so it has a pending `chat.update` redaction:
      const pubNew = await publish(r, owner, { organisation: "viewer", slack_channel: chNew });
      const newItemId = pubNew.body.item.id as string;
      const newThreadTs = pubNew.body.slack.ts as string;
      const cNew = await comment(r, owner, newItemId, "l47-newer-post-to-redact");
      // Temporarily pause older post lease so newer post delivers its comment first:
      const oldPostRow = await findSlackPost(t.db, oldItemId, chOld);
      await t.handle
        .sql`UPDATE slack_posts SET lease_until = now() + interval '5 minutes' WHERE id = ${oldPostRow?.id as string}`;
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
      await t.handle.sql`UPDATE slack_posts SET lease_until = NULL WHERE id = ${oldPostRow?.id as string}`;
      const delNew = await r.hub.app.request(
        `/api/items/${newItemId}/comments/${cNew.thread.id}/comments/${cNew.comment.id}`,
        { method: "DELETE", headers: session(owner) },
      );
      expect(delNew.status).toBe(200);

      // Sweep 1: older post fetches page 1 (cursor=null), hits 429 on page 2 (cursor!=null), saves
      // `recovery_cursor`, AND newer post's pending redaction STILL completes in the same sweep!
      repliesCursorsSeen.length = 0;
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
      expect(slack.replies(chNew, newThreadTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
      expect(repliesCursorsSeen).toHaveLength(2);
      expect(repliesCursorsSeen[0]).toBeNull();
      expect(repliesCursorsSeen[1]).toBeTruthy();
      const savedCursor = repliesCursorsSeen[1];
      const [claimAfterSweep1] = await t.handle.sql<Array<{ recovery_cursor: string | null }>>`
        SELECT recovery_cursor FROM slack_reply_claims WHERE post_id = ${oldPostRow?.id as string}
      `;
      expect(claimAfterSweep1?.recovery_cursor).toBe(savedCursor);

      // Sweep 2 (after Retry-After cooldown expires): resumes DIRECTLY from `savedCursor` (never restarts from page 1!) and recovers `page2Ts`!
      fakeNow += 2_000;
      repliesCursorsSeen.length = 0;
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
      expect(repliesCursorsSeen).toEqual([savedCursor]);
      const recordedOld = await listSlackReplies(t.db, oldPostRow?.id as string);
      expect(recordedOld.map((m) => m.messageTs)).toEqual([page2Ts]);
    }

    // 4. P2 #8: Controlled disappearing-conflict regression for `claimSlackReply`:
    //    Pre-insert a conflicting claim row, install an `AFTER INSERT FOR EACH STATEMENT` trigger
    //    that deletes the conflicting row right after turn 1's `ON CONFLICT DO NOTHING` inserts 0
    //    rows, so the follow-up `SELECT` finds nothing and turn 2's retry inserts a verified DB row!
    {
      const r = rig();
      const owner = email("owner-l47-disappear");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const c1 = await comment(r, owner, itemId, "disappearing-conflict-comment");
      const postRow = await findSlackPost(t.db, itemId, ch);
      const conflictClaimId = "00000000-0000-4000-8000-000000004708";
      await t.handle.sql`
        INSERT INTO slack_reply_claims (id, org_id, post_id, comment_id, comment_number, with_text, state)
        VALUES (${conflictClaimId}, ${postRow?.orgId as string}, ${postRow?.id as string}, ${c1.comment.id}, 1, true, 'sending')
      `;
      await t.handle.sql.unsafe(`
        CREATE OR REPLACE FUNCTION test_l47_delete_conflict_claim() RETURNS trigger AS $$
        BEGIN
          DELETE FROM slack_reply_claims WHERE id = '${conflictClaimId}';
          RETURN NULL;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER test_l47_delete_conflict_claim_trg
        AFTER INSERT ON slack_reply_claims
        FOR EACH STATEMENT EXECUTE FUNCTION test_l47_delete_conflict_claim();
      `);
      try {
        const lease = await claimSlackPost(t.db, postRow?.id as string, 60_000);
        expect(lease).not.toBeNull();
        const res = await core.claimSlackReply(t.db, {
          post: lease as NonNullable<typeof lease>,
          commentId: c1.comment.id,
          commentNumber: 1,
          withText: true,
        });
        expect(res.status).toBe("claimed");
        if (res.status === "claimed") {
          expect(res.claimId).not.toBe(conflictClaimId);
          const persisted = await t.handle.sql<Array<{ id: string }>>`
            SELECT id FROM slack_reply_claims WHERE id = ${res.claimId}
          `;
          expect(persisted).toHaveLength(1);
        }
      } finally {
        await t.handle.sql.unsafe(`
          DROP TRIGGER IF EXISTS test_l47_delete_conflict_claim_trg ON slack_reply_claims;
          DROP FUNCTION IF EXISTS test_l47_delete_conflict_claim();
        `);
      }
    }
  });

  it("Loop 48 P2 #3/#4/#5/#6: lease-checked recovery writes, deletion recovery after 10 cooldown tries, redaction priority past 20 stuck posts, and aged sending claims in given-up", async () => {
    const core = await import("@artifact-hub/core");

    // 1. P2 #3: Stale worker whose lease was lost MUST NOT overwrite a newer cursor or bump
    //    `recovery_attempts` from 5 -> 6!
    {
      const r = rig();
      const owner = email("owner-l48-lease");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const c1 = await comment(r, owner, itemId, "lease-checked-recovery-comment");
      const postRow = await findSlackPost(t.db, itemId, ch);
      const claimId = "00000000-0000-4000-8000-000000004803";
      await t.handle.sql`
        INSERT INTO slack_reply_claims (id, org_id, post_id, comment_id, comment_number, with_text, state, recovery_attempts, recovery_cursor)
        VALUES (${claimId}, ${postRow?.orgId as string}, ${postRow?.id as string}, ${c1.comment.id}, 1, true, 'unconfirmed', 4, 'cur-initial')
      `;
      const staleLease = await claimSlackPost(t.db, postRow?.id as string, 60_000);
      expect(staleLease).not.toBeNull();
      // Expire stale lease and let Worker B take a fresh lease and advance attempt 4 -> 5:
      await t.handle
        .sql`UPDATE slack_posts SET lease_until = now() - interval '1 second' WHERE id = ${postRow?.id as string}`;
      const freshLease = await claimSlackPost(t.db, postRow?.id as string, 60_000);
      expect(freshLease).not.toBeNull();
      const workerBMiss = await core.recordSlackReplyRecoveryMiss(t.db, {
        post: freshLease as NonNullable<typeof freshLease>,
        leaseMs: 60_000,
        claimId,
        expected: { state: "unconfirmed", recoveryAttempts: 4, recoveryCursor: "cur-initial" },
      });
      expect(workerBMiss.status).toBe("updated");
      // Stale Worker A now attempts both `saveSlackReplyRecoveryCursor` and `recordSlackReplyRecoveryMiss`:
      const staleSave = await core.saveSlackReplyRecoveryCursor(t.db, {
        post: staleLease as NonNullable<typeof staleLease>,
        leaseMs: 60_000,
        claimId,
        cursor: "cur-stale-overwrite",
        expected: { state: "unconfirmed", recoveryAttempts: 4, recoveryCursor: "cur-initial" },
      });
      expect(staleSave.status).toBe("lease_lost");
      const staleMiss = await core.recordSlackReplyRecoveryMiss(t.db, {
        post: staleLease as NonNullable<typeof staleLease>,
        leaseMs: 60_000,
        claimId,
        expected: { state: "unconfirmed", recoveryAttempts: 4, recoveryCursor: "cur-initial" },
      });
      expect(staleMiss.status).toBe("lease_lost");
      // Verify DB still has Worker B's exact state (`recovery_attempts = 5`, `recovery_cursor = NULL`):
      const [rowAfter] = await t.handle.sql<
        Array<{ recovery_attempts: number; recovery_cursor: string | null }>
      >`
        SELECT recovery_attempts, recovery_cursor FROM slack_reply_claims WHERE id = ${claimId}
      `;
      expect(rowAfter).toEqual({ recovery_attempts: 5, recovery_cursor: null });
      await t.handle.sql`DELETE FROM slack_reply_claims WHERE id = ${claimId}`;
      await t.handle
        .sql`UPDATE slack_posts SET lease_until = NULL, notified_through = 1 WHERE id = ${postRow?.id as string}`;
    }

    // 2. P2 #4: Repairable `recovery_failed` claim that already exhausted ALL 10 cooldown retries
    //    while the comment was live STILL triggers deletion recovery once scopes are repaired and
    //    the comment is deleted!
    {
      const r = rig();
      const owner = email("owner-l48-after10");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const threadTs = pub.body.slack.ts as string;
      const c1 = await comment(r, owner, itemId, "l48-after-10-cooldown-retries");

      slack.failNext("chat.postMessage", { status: 500 });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
        event_type: string;
        event_payload: { claim_id: string; comment_id: string };
      };
      const landedTs = `${Math.max(1_800_500_000, Math.floor(Date.now() / 1000) + 10)}.000100`;
      slack.messages.push({
        channel: ch,
        ts: landedTs,
        threadTs,
        text: "l48-after-10-cooldown-retries",
        blocks: [],
        args: {},
        user: slack.botId,
        metadata: sentMeta,
        history: [],
      });
      slack.failNext("conversations.replies", { error: "missing_scope" });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      // Fast-forward to all 10 cooldown retries exhausted while comment was still live:
      const postRow = await findSlackPost(t.db, itemId, ch);
      await t.handle.sql`
        UPDATE slack_reply_claims
        SET recovery_attempts = 10, deletion_retry_done = false, updated_at = clock_timestamp()
        WHERE post_id = ${postRow?.id as string}
      `;
      // Still live -> not eligible (0 spin):
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      // Now scopes are repaired AND comment is deleted -> dedicated deletion retry recovers & redacts!
      const del = await r.hub.app.request(
        `/api/items/${itemId}/comments/${c1.thread.id}/comments/${c1.comment.id}`,
        { method: "DELETE", headers: session(owner) },
      );
      expect(del.status).toBe(200);
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 1 });
      expect(slack.replies(ch, threadTs).find((m) => m.ts === landedTs)?.blocks).toEqual(
        DELETED_REPLY.blocks,
      );
    }

    // 3. P2 #6: `slackRepliesGivenUp` excludes an actively leased `sending` claim, and INCLUDES an
    //    aged unleased full-text `sending` claim stuck after repeated 429s/outages!
    {
      const r = rig();
      const owner = email("owner-l48-sending-givenup");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const threadTs = pub.body.slack.ts as string;
      const c1 = await comment(r, owner, itemId, "l48-aged-sending-claim");
      const postRow = await findSlackPost(t.db, itemId, ch);
      const claimId = "00000000-0000-4000-8000-000000004806";
      await t.handle.sql`
        INSERT INTO slack_reply_claims (id, org_id, post_id, comment_id, comment_number, with_text, state, created_at, updated_at)
        VALUES (${claimId}, ${postRow?.orgId as string}, ${postRow?.id as string}, ${c1.comment.id}, 1, true, 'sending', now() - interval '5 minutes', now() - interval '5 minutes')
      `;
      // Active lease held -> filtered out as active delivery:
      await t.handle
        .sql`UPDATE slack_posts SET lease_until = now() + interval '5 minutes' WHERE id = ${postRow?.id as string}`;
      expect((await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === itemId)).toEqual([]);
      // Unleased & aged -> exposed by `slackRepliesGivenUp` (`slack:given-up`)!
      await t.handle.sql`UPDATE slack_posts SET lease_until = NULL WHERE id = ${postRow?.id as string}`;
      const agedList = (await slackRepliesGivenUp(t.db)).filter((g) => g.itemId === itemId);
      expect(agedList).toHaveLength(1);
      expect(agedList[0]).toMatchObject({
        itemId,
        channelId: ch,
        messageTs: null,
        threadTs,
        reason: "reply_unconfirmed_sending",
      });
      await t.handle.sql`DELETE FROM slack_reply_claims WHERE id = ${claimId}`;
      await t.handle.sql`UPDATE slack_posts SET notified_through = 1 WHERE id = ${postRow?.id as string}`;
    }

    // 4. P2 #5: 21 older posts stuck in `sending` recovery MUST NOT starve a 22nd newer post's
    //    known-timestamp `chat.update` redaction!
    {
      const r = rig();
      const owner = email("owner-l48-starve");
      const stuckPostIds: string[] = [];
      for (let i = 0; i < 21; i++) {
        const chStuck = channel([owner]);
        const pubStuck = await publish(r, owner, { organisation: "viewer", slack_channel: chStuck });
        const stuckItemId = pubStuck.body.item.id as string;
        const cStuck = await comment(r, owner, stuckItemId, `stuck-sending-${i}`);
        const stuckPost = await findSlackPost(t.db, stuckItemId, chStuck);
        stuckPostIds.push(stuckPost?.id as string);
        await t.handle.sql`
          INSERT INTO slack_reply_claims (id, org_id, post_id, comment_id, comment_number, with_text, state)
          VALUES (${`00000000-0000-4000-8000-0000000048${String(20 + i).padStart(2, "0")}`}, ${stuckPost?.orgId as string}, ${stuckPost?.id as string}, ${cStuck.comment.id}, 1, true, 'sending')
        `;
        await t.handle.sql`UPDATE slack_posts SET notified_through = 1 WHERE id = ${stuckPost?.id as string}`;
      }
      // 22nd newer post delivers a comment, then deletes it so it has a known-timestamp redaction:
      const chTarget = channel([owner]);
      const pubTarget = await publish(r, owner, { organisation: "viewer", slack_channel: chTarget });
      const targetItemId = pubTarget.body.item.id as string;
      const targetThreadTs = pubTarget.body.slack.ts as string;
      const cTarget = await comment(r, owner, targetItemId, "l48-must-redact-past-21-stuck");
      // Temporarily lease stuck posts so 22nd post delivers its initial reply first:
      await t.handle
        .sql`UPDATE slack_posts SET lease_until = now() + interval '5 minutes' WHERE id = ANY(${stuckPostIds}::uuid[])`;
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
      const delTarget = await r.hub.app.request(
        `/api/items/${targetItemId}/comments/${cTarget.thread.id}/comments/${cTarget.comment.id}`,
        { method: "DELETE", headers: session(owner) },
      );
      expect(delTarget.status).toBe(200);
      // Unlease all 21 older stuck posts and simulate a `conversations.replies` 429 outage:
      await t.handle.sql`UPDATE slack_posts SET lease_until = NULL WHERE id = ANY(${stuckPostIds}::uuid[])`;
      slack.failNext("conversations.replies", { status: 429 });
      try {
        const sweep = await r.posts.runOnce();
        expect(sweep.redactions).toBe(1);
        expect(slack.replies(chTarget, targetThreadTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
      } finally {
        await t.handle.sql`DELETE FROM slack_reply_claims WHERE post_id = ANY(${stuckPostIds}::uuid[])`;
      }
    }

    // 5. Loop 49 P1 #1: A live cooldown retry at attempt 9 that hits `missing_scope` while the
    //    comment is deleted mid-scan MUST NOT consume `deletion_retry_done` (so once permissions
    //    are repaired, the dedicated deletion retry STILL recovers & redacts the reply)!
    {
      let deleteDuringScan: (() => Promise<void>) | null = null;
      const r = rig((api) =>
        withMethods(api, {
          conversationReplies: async (ch, threadTs, opts) => {
            if (deleteDuringScan) {
              const fn = deleteDuringScan;
              deleteDuringScan = null;
              await fn();
            }
            return (await api.conversationReplies?.(ch, threadTs, opts)) as Awaited<
              ReturnType<NonNullable<SlackApi["conversationReplies"]>>
            >;
          },
        }),
      );
      const owner = email("owner-l49-middelete");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const threadTs = pub.body.slack.ts as string;
      const c1 = await comment(r, owner, itemId, "l49-live-attempt9-middelete");

      slack.failNext("chat.postMessage", { status: 500 });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
        event_type: string;
        event_payload: { claim_id: string; comment_id: string };
      };
      const landedTs = `${Math.max(1_800_600_000, Math.floor(Date.now() / 1000) + 10)}.000100`;
      slack.messages.push({
        channel: ch,
        ts: landedTs,
        threadTs,
        text: "l49-live-attempt9-middelete",
        blocks: [],
        args: {},
        user: slack.botId,
        metadata: sentMeta,
        history: [],
      });
      const postRow = await findSlackPost(t.db, itemId, ch);
      // Place claim at `recovery_failed`, attempt 9, cooldown elapsed, comment STILL LIVE:
      await t.handle.sql`
        UPDATE slack_reply_claims
        SET state = 'recovery_failed', recovery_attempts = 9, deletion_retry_done = false,
            updated_at = clock_timestamp() - interval '10 minutes'
        WHERE post_id = ${postRow?.id as string}
      `;
      await t.handle.sql`UPDATE slack_posts SET notified_through = 1 WHERE id = ${postRow?.id as string}`;

      // Mid-scan (after `pendingSlackReplyClaims` observed comment live), delete the comment AND
      // fail `conversations.replies` with `missing_scope`!
      deleteDuringScan = async () => {
        const del = await r.hub.app.request(
          `/api/items/${itemId}/comments/${c1.thread.id}/comments/${c1.comment.id}`,
          { method: "DELETE", headers: session(owner) },
        );
        expect(del.status).toBe(200);
      };
      slack.failNext("conversations.replies", { error: "missing_scope" });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      // `recovery_attempts` reached 10, yet `deletion_retry_done` MUST remain `false`!
      const [claimMid] = await t.handle.sql<
        Array<{ recovery_attempts: number; deletion_retry_done: boolean }>
      >`
        SELECT recovery_attempts, deletion_retry_done FROM slack_reply_claims
        WHERE post_id = ${postRow?.id as string}
      `;
      expect(claimMid).toEqual({ recovery_attempts: 10, deletion_retry_done: false });

      // Permissions repaired -> next `runOnce()` runs the dedicated deletion retry and redacts!
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 1 });
      expect(slack.replies(ch, threadTs).find((m) => m.ts === landedTs)?.blocks).toEqual(
        DELETED_REPLY.blocks,
      );
    }

    // 6. Loop 49 P2 #5: Dedicated redaction phase completes ALL known-timestamp `chat.update`
    //    redactions BEFORE Phase 2 comment delivery, so a `chat.postMessage` 429 on Post 1 never
    //    interrupts Post 2's redaction!
    {
      const r = rig();
      const owner = email("owner-l49-redact-phase");
      const ch1 = channel([owner]);
      const ch2 = channel([owner]);
      const pub1 = await publish(r, owner, { organisation: "viewer", slack_channel: ch1 });
      const pub2 = await publish(r, owner, { organisation: "viewer", slack_channel: ch2 });
      const item1 = pub1.body.item.id as string;
      const item2 = pub2.body.item.id as string;
      const thread1 = pub1.body.slack.ts as string;
      const thread2 = pub2.body.slack.ts as string;
      const c1 = await comment(r, owner, item1, "l49-post1-to-redact");
      const c2 = await comment(r, owner, item2, "l49-post2-to-redact");
      expect(await r.posts.runOnce()).toEqual({ replies: 2, redactions: 0 });

      // Delete comments on BOTH Post 1 and Post 2, AND add a new pending comment on Post 1 whose
      // `chat.postMessage` will return HTTP 429:
      expect(
        (
          await r.hub.app.request(`/api/items/${item1}/comments/${c1.thread.id}/comments/${c1.comment.id}`, {
            method: "DELETE",
            headers: session(owner),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await r.hub.app.request(`/api/items/${item2}/comments/${c2.thread.id}/comments/${c2.comment.id}`, {
            method: "DELETE",
            headers: session(owner),
          })
        ).status,
      ).toBe(200);
      await comment(r, owner, item1, "l49-post1-rate-limited-comment");
      slack.failNext("chat.postMessage", { status: 429 });

      const sweep = await r.posts.runOnce();
      expect(sweep.redactions).toBe(2);
      expect(slack.replies(ch1, thread1)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
      expect(slack.replies(ch2, thread2)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
      // Drain the rate-limited pending comment with a fresh client (no 1s Retry-After cooldown)
      // so it does not leak into subtest 7:
      expect(await rig().posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    }

    // 7. Loop 50 P1 #1: A paginated scan that started at attempt 9 while the comment was LIVE,
    //    saved a page-2 cursor after a 429, and then hit `missing_scope` on the continuation AFTER
    //    the comment was deleted between sweeps MUST NOT consume `deletion_retry_done`!
    {
      let replyCall = 0;
      const r = rig((api) =>
        withMethods(api, {
          conversationReplies: async (ch, threadTs, opts) => {
            replyCall++;
            if (replyCall === 1) {
              // Page 1 returns partial results + nextCursor + rateLimited (simulating page-2 429):
              return { messages: [], complete: false, nextCursor: "l50-cursor-p2", rateLimited: true };
            }
            if (replyCall === 2) {
              expect(opts?.cursor).toBe("l50-cursor-p2");
              throw new SlackApiError(
                "conversations.replies",
                "auth",
                "missing_scope",
                200,
                "slack conversations.replies: missing_scope",
              );
            }
            return (await api.conversationReplies?.(ch, threadTs, opts)) as Awaited<
              ReturnType<NonNullable<SlackApi["conversationReplies"]>>
            >;
          },
        }),
      );
      const owner = email("owner-l50-paginated-del");
      const ch = channel([owner]);
      const pub = await publish(r, owner, { organisation: "viewer", slack_channel: ch });
      const itemId = pub.body.item.id as string;
      const threadTs = pub.body.slack.ts as string;
      const c1 = await comment(r, owner, itemId, "l50-paginated-attempt9-secret");

      slack.failNext("chat.postMessage", { status: 500 });
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const sentMeta = JSON.parse(slack.calls("chat.postMessage").at(-1)?.args.metadata ?? "{}") as {
        event_type: string;
        event_payload: { claim_id: string; comment_id: string };
      };
      const landedTs = `${Math.max(1_800_700_000, Math.floor(Date.now() / 1000) + 10)}.000100`;
      slack.messages.push({
        channel: ch,
        ts: landedTs,
        threadTs,
        text: "l50-paginated-attempt9-secret",
        blocks: [],
        args: {},
        user: slack.botId,
        metadata: sentMeta,
        history: [],
      });
      const postRow = await findSlackPost(t.db, itemId, ch);
      await t.handle.sql`
        UPDATE slack_reply_claims
        SET state = 'recovery_failed', recovery_attempts = 9, deletion_retry_done = false,
            recovery_cursor = NULL, recovery_started_after_deletion = false,
            updated_at = clock_timestamp() - interval '10 minutes'
        WHERE post_id = ${postRow?.id as string}
      `;
      await t.handle.sql`UPDATE slack_posts SET notified_through = 1 WHERE id = ${postRow?.id as string}`;

      // Sweep 1 (comment LIVE): page 1 saves cursor + `recovery_started_after_deletion = false`:
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const [afterPage1] = await t.handle.sql<
        Array<{ recovery_cursor: string | null; recovery_started_after_deletion: boolean }>
      >`
        SELECT recovery_cursor, recovery_started_after_deletion FROM slack_reply_claims
        WHERE post_id = ${postRow?.id as string}
      `;
      expect(afterPage1).toEqual({
        recovery_cursor: "l50-cursor-p2",
        recovery_started_after_deletion: false,
      });

      // Delete comment BETWEEN sweeps!
      expect(
        (
          await r.hub.app.request(`/api/items/${itemId}/comments/${c1.thread.id}/comments/${c1.comment.id}`, {
            method: "DELETE",
            headers: session(owner),
          })
        ).status,
      ).toBe(200);

      // Sweep 2 (continuation from `l50-cursor-p2`): hits `missing_scope` -> records attempt 10,
      // clears cursor, and MUST leave `deletion_retry_done = false`!
      expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
      const [afterPage2] = await t.handle.sql<
        Array<{
          recovery_attempts: number;
          deletion_retry_done: boolean;
          recovery_cursor: string | null;
        }>
      >`
        SELECT recovery_attempts, deletion_retry_done, recovery_cursor FROM slack_reply_claims
        WHERE post_id = ${postRow?.id as string}
      `;
      expect(afterPage2).toEqual({
        recovery_attempts: 10,
        deletion_retry_done: false,
        recovery_cursor: null,
      });

      // Sweep 3 (permissions repaired): fresh scan from `oldest` discovers & redacts the reply!
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 1 });
      expect(slack.replies(ch, threadTs).find((m) => m.ts === landedTs)?.blocks).toEqual(
        DELETED_REPLY.blocks,
      );
    }

    // 8. Loop 50 P2 #1: (a) A `chat.update` 429 in Phase 1 MUST NOT cause Phase 2 to retry the
    //    rate-limited update and abort healthy `chat.postMessage` delivery; (b) 20 older
    //    recovery-only posts MUST NOT crowd out a newer post's pending comment delivery!
    {
      const r = rig();
      const owner = email("owner-l50-isolation");
      const chRedact = channel([owner]);
      const pubRedact = await publish(r, owner, { organisation: "viewer", slack_channel: chRedact });
      const itemRedact = pubRedact.body.item.id as string;
      const cRedact = await comment(r, owner, itemRedact, "l50-redact-429-msg");
      expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
      expect(
        (
          await r.hub.app.request(
            `/api/items/${itemRedact}/comments/${cRedact.thread.id}/comments/${cRedact.comment.id}`,
            { method: "DELETE", headers: session(owner) },
          )
        ).status,
      ).toBe(200);
      // Also add a pending comment on the SAME post AND create 20 older recovery-only posts + 1 newer delivery post:
      await comment(r, owner, itemRedact, "l50-deliver-despite-update-429");

      const stuckPostIds: string[] = [];
      const stuckItemIds: string[] = [];
      try {
        // Loop 51 P2 #1: Create 20 older posts with REAL pending comments carrying `sending` claims
        // (i.e. `notified_through = 0` AND comment #1 has an active `sending` claim from an
        // ambiguous send): they MUST NOT crowd out Post 21 from the delivery batch!
        for (let i = 0; i < 20; i++) {
          const chStuck = channel([owner]);
          const pubStuck = await publish(r, owner, { organisation: "viewer", slack_channel: chStuck });
          const stuckItemId = pubStuck.body.item.id as string;
          stuckItemIds.push(stuckItemId);
          const stuckComment = await comment(r, owner, stuckItemId, `l51-sending-claim-${i}`);
          const stuckPost = await findSlackPost(t.db, stuckItemId, chStuck);
          const pid = stuckPost?.id as string;
          stuckPostIds.push(pid);
          await t.handle.sql`
            UPDATE slack_posts
            SET created_at = '2019-01-01T00:00:00Z'::timestamptz + make_interval(secs => ${i})
            WHERE id = ${pid}
          `;
          await t.handle.sql`
            INSERT INTO slack_reply_claims (id, org_id, post_id, comment_id, comment_number, with_text, state, recovery_attempts)
            VALUES (${crypto.randomUUID()}, ${stuckPost?.orgId as string}, ${pid}, ${stuckComment.comment.id}, 1, true, 'sending', 0)
          `;
        }
        const chDeliver = channel([owner]);
        const pubDeliver = await publish(r, owner, { organisation: "viewer", slack_channel: chDeliver });
        const itemDeliver = pubDeliver.body.item.id as string;
        await comment(r, owner, itemDeliver, "l50-newer-post-delivered-past-20-stuck");

        slack.failNext("chat.update", { status: 429 });
        slack.failNext("conversations.replies", { status: 429 });
        const sweep = await r.posts.runOnce();
        expect(sweep.replies).toBe(2);
        expect(sweep.redactions).toBe(0);
        expect(slack.replies(chDeliver, pubDeliver.body.slack.ts as string)).toHaveLength(1);
      } finally {
        await t.handle.sql`DELETE FROM slack_reply_claims WHERE post_id = ANY(${stuckPostIds}::uuid[])`;
        await t.handle
          .sql`UPDATE slack_posts SET notified_through = 1 WHERE id = ANY(${stuckPostIds}::uuid[])`;
      }
      // Expire the persisted 1s Retry-After backoff so the next sweep runs immediately:
      await t.handle.sql`
        UPDATE slack_posts SET redact_next_attempt_at = clock_timestamp() - interval '1 second'
        WHERE item_id = ${itemRedact}
      `;
      // Next sweep (fresh client without 1s Retry-After cooldown) finishes the deferred redaction cleanly:
      expect(await rig().posts.runOnce()).toEqual({ replies: 0, redactions: 1 });
    }
  }, 60_000);

  it("Loop 53 P2 #6 & Loop 54 P2 #3: bounds fresh 50-member concurrency, propagates shared deadline across pages, and aborts slow siblings on failure", async () => {
    const owner = email("owner-l53-50members");
    // 49 people + slack.botId = exact 50-member boundary (`<= USER_LOOKUP_BUDGET`, uses fresh `users.info`):
    const members = [owner, ...Array.from({ length: 48 }, (_, i) => email(`m53-${i}`))];
    const ch = channel(members, { is_private: true });
    const startMs = Date.now();
    let fakeNow = startMs;
    let inFlight = 0;
    let peakConcurrency = 0;
    let completed = 0;
    const env = slack.env();
    const config = loadConfig(baseEnv(env));
    const made = slackFromEnv(env);
    const wrappedApi = withMethods(made.api, {
      userInfo: async (userId: string, opts) => {
        expect(opts?.deadlineMs).toBe(startMs + 45_000);
        expect(opts?.signal).toBeDefined();
        inFlight++;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        const res = await made.api.userInfo(userId, opts);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        completed++;
        // Advance fake clock by 1.25s per wave of 8 (even while pool stays continuously occupied):
        fakeNow = startMs + Math.ceil(completed / 8) * 1_250;
        return res;
      },
    });
    const log = { log: () => {}, warn: () => {}, error: () => {} };
    const events = createSlackEvents({
      config,
      db: t.db,
      api: wrappedApi,
      verifier: made.verifier,
      log,
      now: () => fakeNow,
    });
    const aud = await events.resolveAudience(ch, null);
    const elapsedFakeMs = fakeNow - startMs;
    expect(aud.ok).toBe(true);
    if (aud.ok) {
      expect(aud.emails).toHaveLength(49);
    }
    expect(completed).toBe(50);
    expect(peakConcurrency).toBeGreaterThanOrEqual(4);
    expect(peakConcurrency).toBeLessThanOrEqual(8);
    expect(elapsedFakeMs).toBe(Math.ceil(50 / 8) * 1_250);
    expect(elapsedFakeMs).toBeLessThan(45_000);

    // Loop 54 P2 #3a: Paginated calls (`conversationInfo` + `conversationMembers` + `listUsers`)
    // MUST enforce the single 45s shared deadline and stop before exceeding 45s (never 74.5s)!
    const pageStartMs = Date.now();
    let pageClock = pageStartMs;
    const pubCh = channel([owner], { is_private: false });
    let listUsersCalled = false;
    const slowPageApi = withMethods(made.api, {
      conversationInfo: async (channelId, opts) => {
        expect(opts?.deadlineMs).toBe(pageStartMs + 45_000);
        pageClock += 14_900;
        return made.api.conversationInfo(channelId, opts);
      },
      conversationMembers: async (channelId, max, opts) => {
        expect(opts?.deadlineMs).toBe(pageStartMs + 45_000);
        pageClock += 14_900;
        return made.api.conversationMembers(channelId, max, opts);
      },
      listUsers: async (opts) => {
        listUsersCalled = true;
        expect(opts?.deadlineMs).toBe(pageStartMs + 45_000);
        // Simulate page 1 taking 14.9s (total 44.7s) and page 2 exceeding 45s deadline!
        pageClock += 15_500;
        if (opts?.deadlineMs !== undefined && pageClock >= opts.deadlineMs) {
          throw new SlackApiError("users.list", "unavailable", null, null, "slack users.list: timed out");
        }
        return made.api.listUsers(opts);
      },
    });
    const slowPageEvents = createSlackEvents({
      config,
      db: t.db,
      api: slowPageApi,
      verifier: made.verifier,
      log,
      now: () => pageClock,
    });
    const stalledAud = await slowPageEvents.resolveAudience(pubCh, null);
    expect(stalledAud.ok).toBe(false);
    expect(listUsersCalled).toBe(true);
    expect(pageClock - pageStartMs).toBeLessThan(46_000);

    // Loop 54 P2 #3b: Failing lookup MUST abort still-in-flight slow siblings immediately without
    // waiting for them to finish!
    const twoMembersCh = channel([owner, email("slow-sibling-l54")], { is_private: true });
    let siblingAborted = false;
    let firstCall = true;
    const siblingApi = withMethods(made.api, {
      userInfo: async (_userId, opts) => {
        if (firstCall) {
          firstCall = false;
          throw new SlackApiError("users.info", "unavailable", null, 500, "slack users.info: boom");
        }
        return new Promise((_resolve, reject) => {
          if (opts?.signal?.aborted) {
            siblingAborted = true;
            reject(new Error("aborted"));
            return;
          }
          opts?.signal?.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });
    const siblingEvents = createSlackEvents({
      config,
      db: t.db,
      api: siblingApi,
      verifier: made.verifier,
      log,
    });
    const t0 = Date.now();
    const sibAud = await siblingEvents.resolveAudience(twoMembersCh, null);
    expect(sibAud.ok).toBe(false);
    expect(siblingAborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("Loop 57 P2 #7 & #8: persists confirmed reply ts before post-send verification (redacting without conversations.replies) and treats not_in_channel recovery as repairable", async () => {
    const r = rig();
    const owner = email("owner-l57-reply-ts");
    const outsider = email("outsider-l57-reply-ts");
    const ch = channel([owner], { is_private: true });
    const pub = await publish(r, owner, { slack_channel: ch });
    expect(pub.status).toBe(201);
    const itemId = pub.body.item.id as string;
    const postTs = pub.body.slack.ts as string;
    const [postRow1] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${itemId} AND channel_id = ${ch}
    `;
    const postId = postRow1?.id as string;

    // 1. Loop 57 P2 #7: Simulate a crash DURING post-send `resolveAudience` AFTER `chat.postMessage`
    //    returned `ts` and an unauthorized outsider joined the channel while in flight. Even when
    //    `conversations.replies` returns `missing_scope` on the next sweep, the persisted
    //    `slack_reply_claims.message_ts` MUST let recovery record and redact the exact reply!
    await comment(r, owner, itemId, "SECRET_L57_CONFIRMED_TS_CRASH");
    let resolveCount = 0;
    const crashEnv = slack.env();
    const crashCfg = loadConfig(baseEnv(crashEnv));
    const crashMade = slackFromEnv(crashEnv);
    const crashLog = { log: () => {}, warn: () => {}, error: () => {} };
    const realEvents = createSlackEvents({
      config: crashCfg,
      db: t.db,
      api: crashMade.api,
      verifier: crashMade.verifier,
      log: crashLog,
    });
    const crashingEvents = {
      ...realEvents,
      resolveAudience: async (channelId: string, poster: string | null) => {
        resolveCount++;
        if (resolveCount === 2) {
          // Simulate an unauthorized member joining right before crash during post-send verification:
          const outUid = slack.addUser(outsider);
          slack.channels.get(ch)?.members.push(outUid);
          throw new Error("simulated crash during post-send resolveAudience");
        }
        return realEvents.resolveAudience(channelId, poster);
      },
    };
    const crashingPosts = createSlackPosts({
      config: crashCfg,
      db: t.db,
      deps: { db: t.db, blobs: new MemoryBlobStore() },
      api: crashMade.api,
      events: crashingEvents,
      log: crashLog,
    });
    rigs.push(crashingPosts);
    await crashingPosts.runOnce().catch(() => {});
    // Confirm the reply WAS posted to Slack AND its `message_ts` was durably persisted on the claim:
    const postedReplies = slack.replies(ch, postTs);
    expect(postedReplies).toHaveLength(1);
    const [persistedClaim] = await t.handle.sql<Array<{ message_ts: string | null; state: string }>>`
      SELECT message_ts, state FROM slack_reply_claims WHERE post_id = ${postId}
    `;
    expect(persistedClaim?.message_ts).toBe(postedReplies[0]?.ts);
    expect(persistedClaim?.state).toBe("sending");
    // Expire post lease so a fresh worker takes over, AND prove recovery redacts using the
    // persisted `claim.message_ts` WITHOUT calling `conversations.replies` (even if broken):
    await t.handle
      .sql`UPDATE slack_posts SET lease_until = now() - interval '5 minutes' WHERE id = ${postId}`;
    const repliesCallsBefore = slack.calls("conversations.replies").length;
    const noRepliesApi = new Proxy(crashMade.api, {
      get(target, prop, receiver) {
        if (prop === "conversationReplies") {
          return async () => {
            throw new Error("conversations.replies must not be called when claim.message_ts is persisted");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const recoveryPosts = createSlackPosts({
      config: crashCfg,
      db: t.db,
      deps: { db: t.db, blobs: new MemoryBlobStore() },
      api: noRepliesApi,
      events: realEvents,
      log: crashLog,
    });
    rigs.push(recoveryPosts);
    const recovered = await recoveryPosts.runOnce();
    expect(recovered.redactions).toBe(1);
    expect(slack.calls("conversations.replies").length).toBe(repliesCallsBefore);
    expect(slack.replies(ch, postTs)[0]?.text).not.toContain("SECRET_L57_CONFIRMED_TS_CRASH");

    // 2. Loop 57 P2 #8: `conversations.replies` returning `not_in_channel` MUST be classified as
    //    repairable (NEVER setting `deletion_retry_done = true`) so reinviting the bot and later
    //    deleting the Hub comment still discovers and redacts an uncertain full-text reply!
    const ch2 = channel([owner], { is_private: true });
    const pub2 = await publish(r, owner, { slack_channel: ch2 });
    expect(pub2.status).toBe(201);
    const itemId2 = pub2.body.item.id as string;
    const postTs2 = pub2.body.slack.ts as string;
    const [postRow2] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${itemId2} AND channel_id = ${ch2}
    `;
    const postId2 = postRow2?.id as string;
    const c2 = await comment(r, owner, itemId2, "SECRET_L57_NOT_IN_CHANNEL");
    // Simulate uncertain `chat.postMessage` (delivered to Slack, Hub receives 500 -> no `message_ts`):
    slack.failNext("chat.postMessage", { status: 500, afterEffect: true });
    await r.posts.runOnce();
    expect(slack.replies(ch2, postTs2)).toHaveLength(1);
    // Simulate temporary bot removal (`conversations.replies` -> `not_in_channel`):
    slack.failNext("conversations.replies", { error: "not_in_channel" });
    await r.posts.runOnce();
    const [claimAfterKick] = await t.handle.sql<
      Array<{ state: string; recovery_attempts: number; deletion_retry_done: boolean }>
    >`
      SELECT state, recovery_attempts, deletion_retry_done FROM slack_reply_claims WHERE post_id = ${postId2}
    `;
    expect(claimAfterKick?.state).toBe("recovery_failed");
    expect(claimAfterKick?.recovery_attempts).toBe(1);
    expect(claimAfterKick?.deletion_retry_done).toBe(false);
    // Exhaust all 10 cooldown retries while still kicked -> `deletion_retry_done` MUST remain false:
    await t.handle.sql`
      UPDATE slack_reply_claims SET recovery_attempts = 10, updated_at = now() - interval '10 minutes'
      WHERE post_id = ${postId2}
    `;
    // Loop 58 P1 #1: Delete the Hub comment WHILE the bot is STILL kicked, run the deletion sweep
    // (which hits `not_in_channel`) -> MUST move to attempt 11 with `deletion_retry_done = false`,
    // back off (no spin on immediate next sweep), and then discover + redact once reinvited after
    // the 5-minute cooldown!
    const delRes = await r.hub.app.request(
      `/api/items/${itemId2}/comments/${c2.thread.id}/comments/${c2.comment.id}`,
      { method: "DELETE", headers: session(owner) },
    );
    expect(delRes.status).toBe(200);
    slack.failNext("conversations.replies", { error: "not_in_channel" });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    const [claimAfterPostDeleteKick] = await t.handle.sql<
      Array<{ state: string; recovery_attempts: number; deletion_retry_done: boolean }>
    >`
      SELECT state, recovery_attempts, deletion_retry_done FROM slack_reply_claims WHERE post_id = ${postId2}
    `;
    expect(claimAfterPostDeleteKick).toEqual({
      state: "recovery_failed",
      recovery_attempts: 11,
      deletion_retry_done: false,
    });
    // Immediate next sweep MUST respect the 5-minute cooldown (zero `conversations.replies` spin):
    const repliesBeforeBackoff = slack.calls("conversations.replies").length;
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });
    expect(slack.calls("conversations.replies").length).toBe(repliesBeforeBackoff);
    // Advance past 5-minute cooldown with bot reinvited -> discovers uncertain reply and redacts!
    await t.handle.sql`
      UPDATE slack_reply_claims SET updated_at = now() - interval '10 minutes'
      WHERE post_id = ${postId2}
    `;
    const red = await r.posts.runOnce();
    expect(red.redactions).toBe(1);
    expect(slack.replies(ch2, postTs2)[0]?.text).not.toContain("SECRET_L57_NOT_IN_CHANNEL");

    // 3. Loop 58 P2 #1: A confirmed `message_ts` written onto a claim that a stale worker already
    //    marked terminal `recovery_failed` (`recovery_attempts = 12, deletion_retry_done = true`)
    //    MUST still be reconciled & redacted without `conversations.replies`, AND a stale unknown-
    //    outcome transition MUST NOT overwrite/exhaust a claim once `message_ts` is confirmed!
    const ch3 = channel([owner], { is_private: true });
    const pub3 = await publish(r, owner, { slack_channel: ch3 });
    expect(pub3.status).toBe(201);
    const itemId3 = pub3.body.item.id as string;
    const postTs3 = pub3.body.slack.ts as string;
    const [postRow3] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${itemId3} AND channel_id = ${ch3}
    `;
    const postId3 = postRow3?.id as string;
    const c3 = await comment(r, owner, itemId3, "SECRET_L58_CONFIRMED_AFTER_TERMINAL");
    slack.failNext("chat.postMessage", { status: 500, afterEffect: true });
    await r.posts.runOnce();
    const posted3 = slack.replies(ch3, postTs3)[0];
    expect(posted3).toBeTruthy();
    const [claimRow3] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_reply_claims WHERE post_id = ${postId3}
    `;
    const claimId3 = claimRow3?.id as string;
    // Simulate Worker B recording a terminal permanent refusal before Worker A persists `message_ts`:
    await t.handle.sql`
      UPDATE slack_reply_claims
      SET state = 'recovery_failed', recovery_attempts = 12, deletion_retry_done = true,
          updated_at = now()
      WHERE id = ${claimId3}
    `;
    // Delete the comment, then Worker A persists the confirmed `message_ts`:
    expect(
      (
        await r.hub.app.request(`/api/items/${itemId3}/comments/${c3.thread.id}/comments/${c3.comment.id}`, {
          method: "DELETE",
          headers: session(owner),
        })
      ).status,
    ).toBe(200);
    await recordSlackReplyClaimMessageTs(t.db, claimId3, posted3?.ts as string);
    // A stale recovery worker attempting `markSlackReplyClaimUnconfirmed` MUST see `stale` (blocked by `message_ts IS NULL`):
    const leased3 = await claimSlackPost(t.db, postId3, 30_000);
    expect(leased3).not.toBeNull();
    const staleMark = await markSlackReplyClaimUnconfirmed(t.db, {
      claimId: claimId3,
      post: leased3 as NonNullable<typeof leased3>,
      leaseMs: 30_000,
      through: 1,
      expected: { state: "recovery_failed", recoveryAttempts: 12, recoveryCursor: null },
      terminalFailure: true,
      repairable: false,
      audit: {
        orgId: leased3?.orgId as string,
        action: "slack.notify",
        itemId: itemId3,
        outcome: "denied",
        reason: "channel_not_found",
        detail: { slack_channel: ch3 },
      },
    });
    expect(staleMark.status).toBe("stale");
    await releaseSlackPost(
      t.db,
      staleMark.status === "lease_lost" ? (leased3 as NonNullable<typeof leased3>) : staleMark.post,
    );
    // Now run `recoveryPosts` (which throws if `conversations.replies` is called) -> MUST reconcile & redact!
    const rec3 = await recoveryPosts.runOnce();
    expect(rec3.redactions).toBe(1);
    expect(slack.replies(ch3, postTs3)[0]?.text).not.toContain("SECRET_L58_CONFIRMED_AFTER_TERMINAL");

    // 4. Loop 59 P1 #1: Even with 20 older recovery posts stuck failing `conversations.replies`,
    //    a 21st newer post with a confirmed `claim.message_ts` on a deleted item MUST be
    //    reconciled AND redacted in Phase 1 (`redactPost`) WITHOUT starving behind the 20-post
    //    history-recovery batch and WITHOUT calling `conversations.replies` for the 21st post!
    const olderPostIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const chOld = channel([owner], { is_private: true });
      const pubOld = await publish(r, owner, { slack_channel: chOld });
      expect(pubOld.status).toBe(201);
      const oldItemId = pubOld.body.item.id as string;
      const [oldPostRow] = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM slack_posts WHERE item_id = ${oldItemId} AND channel_id = ${chOld}
      `;
      const oldPostId = oldPostRow?.id as string;
      olderPostIds.push(oldPostId);
      const oldComment = await comment(r, owner, oldItemId, `stuck-old-${i}`);
      await t.handle.sql`
        UPDATE slack_posts
        SET notified_through = 1,
            created_at = now() - make_interval(mins => ${60 - i})
        WHERE id = ${oldPostId}
      `;
      await t.handle.sql`
        INSERT INTO slack_reply_claims (id, org_id, post_id, comment_id, comment_number, with_text, state, created_at, updated_at)
        SELECT gen_random_uuid(), org_id, id, ${oldComment.comment.id}, 1, true, 'sending',
               now() - interval '30 minutes', now() - interval '30 minutes'
        FROM slack_posts WHERE id = ${oldPostId}
      `;
    }
    const ch21 = channel([owner], { is_private: true });
    const pub21 = await publish(r, owner, { slack_channel: ch21 });
    expect(pub21.status).toBe(201);
    const itemId21 = pub21.body.item.id as string;
    const postTs21 = pub21.body.slack.ts as string;
    const [postRow21] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${itemId21} AND channel_id = ${ch21}
    `;
    const postId21 = postRow21?.id as string;
    await comment(r, owner, itemId21, "SECRET_L59_CONFIRMED_PAST_20_STUCK");
    // Simulate Slack accepting the reply, Hub persisting `message_ts`, and then crashing before
    // `advanceSlackPost` — and then the Hub item is deleted!
    slack.failNext("chat.postMessage", { status: 500, afterEffect: true });
    await r.posts.runOnce();
    const posted21 = slack.replies(ch21, postTs21)[0];
    expect(posted21).toBeTruthy();
    const [claim21] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_reply_claims WHERE post_id = ${postId21}
    `;
    await recordSlackReplyClaimMessageTs(t.db, claim21?.id as string, posted21?.ts as string);
    // Delete the item completely so there is NO pending delivery for post 21:
    expect(
      (
        await r.hub.app.request(`/api/items/${itemId21}`, {
          method: "DELETE",
          headers: session(owner),
        })
      ).status,
    ).toBe(200);
    // Rate-limit `conversations.replies` so all 20 older recovery posts stay stuck, yet Phase 1
    // MUST still reconcile & redact post 21 via `chat.update`!
    const repliesCallsBefore21 = slack.calls("conversations.replies").length;
    slack.failNext("conversations.replies", { status: 429, times: 2 });
    const sweep21 = await r.posts.runOnce();
    expect(sweep21.redactions).toBe(1);
    const updated21 = slack.replies(ch21, postTs21)[0];
    expect(updated21?.blocks).toEqual(DELETED_REPLY.blocks);
    expect(
      slack.calls("chat.update").some((c) => c.args.channel === ch21 && c.args.ts === posted21?.ts),
    ).toBe(true);
    // Confirm `conversations.replies` was NEVER called for `ch21`:
    expect(
      slack
        .calls("conversations.replies")
        .slice(repliesCallsBefore21)
        .some((c) => c.args.channel === ch21),
    ).toBe(false);
    // Clean up older stuck test rows so afterEach stays tidy:
    for (const pid of olderPostIds) {
      await t.handle.sql`DELETE FROM slack_reply_claims WHERE post_id = ${pid}`;
    }

    // 5. Loop 60 P1 #1: 20 older posts with recorded replies whose `chat.update` fails with a
    //    channel-specific HTTP 500 MUST back off (`redact_next_attempt_at`) so the 21st newer
    //    healthy-channel post is redacted in the same sweep (verifying exact channel/ts & blocks)!
    const failingRedactChannels = new Set<string>();
    const failingRedactPostIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const chFail = channel([owner], { is_private: true });
      failingRedactChannels.add(chFail);
      const pubFail = await publish(r, owner, { slack_channel: chFail });
      expect(pubFail.status).toBe(201);
      const failItemId = pubFail.body.item.id as string;
      const failPostTs = pubFail.body.slack.ts as string;
      const [failPostRow] = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM slack_posts WHERE item_id = ${failItemId} AND channel_id = ${chFail}
      `;
      const failPostId = failPostRow?.id as string;
      failingRedactPostIds.push(failPostId);
      const failComment = await comment(r, owner, failItemId, `fail-redact-${i}`);
      await r.posts.runOnce();
      expect(slack.replies(chFail, failPostTs)).toHaveLength(1);
      expect(
        (
          await r.hub.app.request(
            `/api/items/${failItemId}/comments/${failComment.thread.id}/comments/${failComment.comment.id}`,
            { method: "DELETE", headers: session(owner) },
          )
        ).status,
      ).toBe(200);
      await t.handle.sql`
        UPDATE slack_posts SET created_at = now() - make_interval(mins => ${90 - i})
        WHERE id = ${failPostId}
      `;
    }
    const chHealthy21 = channel([owner], { is_private: true });
    const pubHealthy21 = await publish(r, owner, { slack_channel: chHealthy21 });
    expect(pubHealthy21.status).toBe(201);
    const healthyItemId = pubHealthy21.body.item.id as string;
    const healthyPostTs = pubHealthy21.body.slack.ts as string;
    await comment(r, owner, healthyItemId, "SECRET_L60_HEALTHY_21ST_REDACTION");
    await r.posts.runOnce();
    const healthyReplyTs = slack.replies(chHealthy21, healthyPostTs)[0]?.ts as string;
    expect(healthyReplyTs).toBeTruthy();
    expect(
      (
        await r.hub.app.request(`/api/items/${healthyItemId}`, {
          method: "DELETE",
          headers: session(owner),
        })
      ).status,
    ).toBe(200);
    const channelFailingApi = new Proxy(crashMade.api, {
      get(target, prop, receiver) {
        if (prop === "updateMessage") {
          return async (chArg: string, tsArg: string, msgArg: unknown) => {
            if (failingRedactChannels.has(chArg)) {
              throw new SlackApiError("chat.update", "unavailable", null, 500, "simulated channel HTTP 500");
            }
            return target.updateMessage(chArg, tsArg, msgArg as Parameters<typeof target.updateMessage>[2]);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const channelFailingPosts = createSlackPosts({
      config: crashCfg,
      db: t.db,
      deps: { db: t.db, blobs: new MemoryBlobStore() },
      api: channelFailingApi,
      events: realEvents,
      log: crashLog,
    });
    rigs.push(channelFailingPosts);
    const healthySweep = await channelFailingPosts.runOnce();
    expect(healthySweep.redactions).toBe(1);
    expect(
      slack.calls("chat.update").some((c) => c.args.channel === chHealthy21 && c.args.ts === healthyReplyTs),
    ).toBe(true);
    expect(slack.replies(chHealthy21, healthyPostTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);
    // Clean up the 20 failing posts' unredacted rows so subsequent sweeps stay clean:
    for (const pid of failingRedactPostIds) {
      await t.handle.sql`UPDATE slack_comment_messages SET redacted_at = now() WHERE post_id = ${pid}`;
    }

    // 6. Loop 60 P2 #1: Confirmed `claim.message_ts` whose comment is ALREADY deleted in Postgres
    //    MUST reconcile & redact WITHOUT calling `events.resolveAudience` (zero `conversations.info` I/O)!
    const chNoAud = channel([owner], { is_private: true });
    const pubNoAud = await publish(r, owner, { slack_channel: chNoAud });
    expect(pubNoAud.status).toBe(201);
    const noAudItemId = pubNoAud.body.item.id as string;
    const noAudPostTs = pubNoAud.body.slack.ts as string;
    const [noAudPostRow] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${noAudItemId} AND channel_id = ${chNoAud}
    `;
    const noAudPostId = noAudPostRow?.id as string;
    const noAudComment = await comment(r, owner, noAudItemId, "SECRET_L60_NO_AUDIENCE_IO");
    slack.failNext("chat.postMessage", { status: 500, afterEffect: true });
    await r.posts.runOnce();
    const noAudReplyTs = slack.replies(chNoAud, noAudPostTs)[0]?.ts as string;
    expect(noAudReplyTs).toBeTruthy();
    const [noAudClaim] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_reply_claims WHERE post_id = ${noAudPostId}
    `;
    await recordSlackReplyClaimMessageTs(t.db, noAudClaim?.id as string, noAudReplyTs);
    expect(
      (
        await r.hub.app.request(
          `/api/items/${noAudItemId}/comments/${noAudComment.thread.id}/comments/${noAudComment.comment.id}`,
          { method: "DELETE", headers: session(owner) },
        )
      ).status,
    ).toBe(200);
    let resolveAudienceCalls = 0;
    const noAudienceEvents = {
      ...realEvents,
      resolveAudience: async () => {
        resolveAudienceCalls++;
        throw new Error("resolveAudience MUST NOT be called for already-deleted confirmed claims");
      },
    };
    const noAudPosts = createSlackPosts({
      config: crashCfg,
      db: t.db,
      deps: { db: t.db, blobs: new MemoryBlobStore() },
      api: noRepliesApi,
      events: noAudienceEvents,
      log: crashLog,
    });
    rigs.push(noAudPosts);
    const noAudSweep = await noAudPosts.runOnce();
    expect(noAudSweep.redactions).toBe(1);
    expect(resolveAudienceCalls).toBe(0);
    expect(slack.replies(chNoAud, noAudPostTs)[0]?.blocks).toEqual(DELETED_REPLY.blocks);

    // 7. Loop 61 P2 #1 & #2:
    //    (a) A post whose redaction fails in Phase 1 AND also has a new pending comment MUST NOT
    //        retry the failed `chat.update` again in Phase 2, MUST still deliver the new comment,
    //        and `claimSlackPost(..., { requireRedactionDue: true })` MUST reject backed-off posts.
    //    (b) `slackPostsNeedingRedaction(db, 20, excludePostIds)` MUST exclude attempted IDs in
    //        SQL before `LIMIT` so 20 posts remaining due never hide post #21.
    const chPhase2Mix = channel([owner], { is_private: true });
    const pubMix = await publish(r, owner, { slack_channel: chPhase2Mix });
    expect(pubMix.status).toBe(201);
    const mixItemId = pubMix.body.item.id as string;
    const mixPostTs = pubMix.body.slack.ts as string;
    const [mixPostRow] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${mixItemId} AND channel_id = ${chPhase2Mix}
    `;
    const mixPostId = mixPostRow?.id as string;
    const mixOldComment = await comment(r, owner, mixItemId, "OLD_COMMENT_FAILING_REDACT");
    await r.posts.runOnce();
    expect(
      (
        await r.hub.app.request(
          `/api/items/${mixItemId}/comments/${mixOldComment.thread.id}/comments/${mixOldComment.comment.id}`,
          { method: "DELETE", headers: session(owner) },
        )
      ).status,
    ).toBe(200);
    // Add a NEW pending comment on the same post so Phase 2 ALSO claims this post!
    await comment(r, owner, mixItemId, "NEW_COMMENT_MUST_DELIVER_IN_PHASE2");
    let mixUpdateAttempts = 0;
    const mixApi = new Proxy(crashMade.api, {
      get(target, prop, receiver) {
        if (prop === "updateMessage") {
          return async (chArg: string, tsArg: string, msgArg: unknown) => {
            if (chArg === chPhase2Mix) {
              mixUpdateAttempts++;
              throw new SlackApiError("chat.update", "unavailable", null, 500, "simulated mix HTTP 500");
            }
            return target.updateMessage(chArg, tsArg, msgArg as Parameters<typeof target.updateMessage>[2]);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const mixPosts = createSlackPosts({
      config: crashCfg,
      db: t.db,
      deps: { db: t.db, blobs: new MemoryBlobStore() },
      api: mixApi,
      events: realEvents,
      log: crashLog,
    });
    rigs.push(mixPosts);
    const mixSweep = await mixPosts.runOnce();
    // Phase 1 attempted `chat.update` ONCE and backed off; Phase 2 skipped redaction AND delivered the new comment!
    expect(mixUpdateAttempts).toBe(1);
    expect(mixSweep.replies).toBe(1);
    expect(
      slack
        .replies(chPhase2Mix, mixPostTs)
        .some((m) => JSON.stringify(m.blocks ?? "").includes("NEW_COMMENT_MUST_DELIVER_IN_PHASE2")),
    ).toBe(true);
    // Replica race guard: `claimSlackPost(..., { requireRedactionDue: true })` returns null while backed off!
    expect(await claimSlackPost(t.db, mixPostId, 60_000, { requireRedactionDue: true })).toBeNull();
    // Loop 61 P2 #2: Excluding the first page's due post IDs in SQL before LIMIT reaches the next due post!
    const excludedFirstIds = failingRedactPostIds.slice(0, 20);
    for (const pid of excludedFirstIds) {
      await t.handle.sql`
        UPDATE slack_posts SET redact_next_attempt_at = NULL WHERE id = ${pid}
      `;
      await t.handle.sql`
        UPDATE slack_comment_messages SET redacted_at = NULL WHERE post_id = ${pid}
      `;
    }
    await t.handle.sql`UPDATE slack_posts SET redact_next_attempt_at = NULL WHERE id = ${mixPostId}`;
    const page2Due = await slackPostsNeedingRedaction(t.db, 20, excludedFirstIds);
    expect(page2Due.some((p) => p.id === mixPostId)).toBe(true);
    // Clean up synthetic unredacted rows:
    for (const pid of [...excludedFirstIds, mixPostId]) {
      await t.handle.sql`UPDATE slack_comment_messages SET redacted_at = now() WHERE post_id = ${pid}`;
    }

    // 8. Loop 62 P2 #1: Post-send transient HTTP 500 during in-flight audience loss MUST persist
    //    redaction backoff on the post and continue delivering later comments on the same post!
    const viewerL62 = email("viewer-l62-postsend");
    const chL62 = channel([owner, viewerL62], { is_private: true });
    let revokeOnL62Send = false;
    let l62ItemId = "";
    let l62UpdateCalls = 0;
    const l62Api = new Proxy(crashMade.api, {
      get(target, prop, receiver) {
        if (prop === "postMessage") {
          return async (chArg: string, msgArg: unknown, threadTsArg?: string) => {
            const ts = await target.postMessage(
              chArg,
              msgArg as Parameters<typeof target.postMessage>[1],
              threadTsArg,
            );
            if (revokeOnL62Send && chArg === chL62 && threadTsArg) {
              revokeOnL62Send = false;
              await t.handle.sql`DELETE FROM grants WHERE item_id = ${l62ItemId}`;
            }
            return ts;
          };
        }
        if (prop === "updateMessage") {
          return async (chArg: string, tsArg: string, msgArg: unknown) => {
            if (chArg === chL62) {
              l62UpdateCalls++;
              throw new SlackApiError("chat.update", "unavailable", null, 500, "simulated post-send 500");
            }
            return target.updateMessage(chArg, tsArg, msgArg as Parameters<typeof target.updateMessage>[2]);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const l62Posts = createSlackPosts({
      config: crashCfg,
      db: t.db,
      deps: { db: t.db, blobs: new MemoryBlobStore() },
      api: l62Api,
      events: realEvents,
      log: crashLog,
    });
    rigs.push(l62Posts);
    const pubL62 = await publish(r, owner, {
      people: [{ email: viewerL62, role: "viewer" }],
      slack_channel: chL62,
    });
    expect(pubL62.status).toBe(201);
    l62ItemId = pubL62.body.item.id as string;
    const [l62PostRow] = await t.handle.sql<Array<{ id: string }>>`
      SELECT id FROM slack_posts WHERE item_id = ${l62ItemId} AND channel_id = ${chL62}
    `;
    await comment(r, owner, l62ItemId, "L62_SECRET_REVOKED_MID_SEND");
    await comment(r, owner, l62ItemId, "L62_SECOND_COMMENT_MUST_STILL_DELIVER");
    revokeOnL62Send = true;
    const l62Sweep = await l62Posts.runOnce();
    expect(l62UpdateCalls).toBe(1);
    expect(l62Sweep.replies).toBe(2);
    expect(l62Sweep.redactions).toBe(0);
    const [l62Backoff] = await t.handle.sql<Array<{ backed_off: boolean }>>`
      SELECT (redact_next_attempt_at IS NOT NULL AND redact_next_attempt_at > clock_timestamp()) AS backed_off
      FROM slack_posts WHERE id = ${l62PostRow?.id as string}
    `;
    expect(l62Backoff?.backed_off).toBe(true);
    await t.handle
      .sql`UPDATE slack_comment_messages SET redacted_at = now() WHERE post_id = ${l62PostRow?.id as string}`;
  }, 90_000);
});
