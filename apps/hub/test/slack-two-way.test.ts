// Two-way Slack threads — Slack replies on tracked Artifact Hub cards become real Hub
// comments, wake waiting agents, group into one Hub thread, and never echo back to the source
// Slack thread. Tested end-to-end against real Postgres and FakeSlack.

import {
  bindSlackUser,
  checkItemAudience,
  claimSlackInboundReply,
  completeSlackInboundReply,
  countPendingSlackInboundReplies,
  createAgentToken,
  createUser,
  deleteComment,
  deleteItem,
  editComment,
  enqueueSlackInboundReply,
  ensureOrg,
  ForbiddenError,
  ingestSlackThreadReply,
  listGrants,
  listThreads,
  MemoryBlobStore,
  publishItem,
  recordSlackInboundDenialReceipt,
  recordSlackPost,
  rescheduleSlackInboundReply,
  resolveAgentToken,
  SlackApiError,
  SlackWebClient,
  setGrant,
  signInOidcUser,
  signInUser,
  slackFromEnv,
  startThread,
  unbindSlackUser,
  updateSharing,
} from "@artifact-hub/core";
import { FakeSlack } from "@artifact-hub/core/testing/slack";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { sessionCookieName, signSessionCookie } from "../src/oidc.js";
import {
  createSlackEvents,
  formatSlackReplyText,
  RESTRICTED_UNFURL,
  SLACK_QUEUE_RUNNING,
  SLACK_QUEUE_WAITING,
  type SlackEvents,
} from "../src/slack.js";
import { createSlackPosts, type SlackPosts } from "../src/slack-posts.js";
import { WaitService } from "../src/waits.js";
import {
  APP_ORIGIN,
  baseEnv,
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  session,
  useTestDatabase,
} from "./helpers.js";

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
  events: SlackEvents;
  posts: SlackPosts;
  waits: WaitService;
  kicks: () => number;
}

const activePosts: SlackPosts[] = [];
afterEach(async () => {
  await Promise.all(activePosts.splice(0).map((p) => p.stop()));
});

function makeRig(): Rig {
  const hubEnv = slack.env();
  const config = loadConfig(baseEnv(hubEnv));
  const made = slackFromEnv(hubEnv);
  let kickCount = 0;
  const events = createSlackEvents({
    config,
    db: t.db,
    api: made.api,
    verifier: made.verifier,
    log: { log: () => {}, warn: () => {}, error: () => {} },
    onInboundComment: () => {
      kickCount++;
    },
  });
  const realPosts = createSlackPosts({
    config,
    db: t.db,
    deps: { db: t.db, blobs: new MemoryBlobStore() },
    api: made.api,
    events,
    log: { log: () => {}, warn: () => {}, error: () => {} },
  });
  activePosts.push(realPosts);
  const posts: SlackPosts = {
    precheck: (p, ch) => realPosts.precheck(p, ch),
    post: (p, id, ch) => realPosts.post(p, id, ch),
    runOnce: () => realPosts.runOnce(),
    kick: () => {
      kickCount++;
    },
    start: () => {},
    stop: () => realPosts.stop(),
  };
  const waits = new WaitService({ pollIntervalMs: 25 });
  const hub = makeHub(
    t.db,
    { ...hubEnv, ORG_NAME: config.orgName },
    { slackEvents: events, slackPosts: posts, waits },
  );
  return { hub, events, posts, waits, kicks: () => kickCount };
}

async function sendSlackEvent(r: Rig, payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  const res = await r.hub.app.request("/slack/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...slack.sign(body) },
    body,
  });
  await r.events.idle();
  return res;
}

async function publishAndPostToSlack(
  r: Rig,
  ownerEmail: string,
  channelId: string,
  opts: { shareWith?: { email: string; role: "viewer" | "commenter" | "editor" }[] } = {},
): Promise<{ itemId: string; postTs: string }> {
  const share: Record<string, unknown> = { slack_channel: channelId };
  if (opts.shareWith && opts.shareWith.length > 0) {
    share.people = opts.shareWith.map((g) => ({ email: g.email, role: g.role }));
  }
  const pub = await r.hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: "Roadmap Deck",
        html: "<p>hello</p>",
        share,
      },
      session(ownerEmail),
    ),
  );
  expect(pub.status).toBe(201);
  const body = (await pub.json()) as { item: { id: string }; slack: { posted: boolean; ts: string } };
  expect(body.slack.posted).toBe(true);
  return { itemId: body.item.id, postTs: body.slack.ts };
}

describe("formatSlackReplyText", () => {
  it("normalizes mentions, channels, links, broadcasts, and HTML entities", () => {
    const out = formatSlackReplyText(
      "Hey <@U1> &amp; <@U2|Bob>: see <#C1|design>, <https://example.com|the spec>, <https://a.io>, <!here>, and 2 &lt; 3 &amp;lt; 4",
      (id) => (id === "U1" ? "Alice" : null),
    );
    expect(out).toBe(
      "Hey @Alice & @Bob: see #design, the spec (https://example.com), https://a.io, @here, and 2 < 3 &lt; 4",
    );
  });
});

describe("W2.4 Slack two-way threads", () => {
  it("ingests a verified Slack thread reply as a Hub comment, wakes a waiting agent, and never echoes back", async () => {
    const alice = email("alice");
    const bob = email("bob");
    const uAlice = slack.addUser(alice, { profile: { display_name: "Alice" } });
    const uBob = slack.addUser(bob, { profile: { display_name: "Bob" } });
    const ch = slack.addChannel([slack.botId, uAlice, uBob], { is_private: true });

    const r = makeRig();
    // Ensure Bob has a Hub user row (signed in once).
    await r.hub.app.request("/api/me", { headers: session(bob) });
    const { itemId, postTs } = await publishAndPostToSlack(r, alice, ch, {
      shareWith: [{ email: bob, role: "commenter" }],
    });
    const agent = devAgent(alice, ["read", "comment"]);

    // Start a live agent wait before Bob replies in Slack.
    const waitPromise = r.hub.app.request(`/api/cli/items/${itemId}/comments/wait?timeout_seconds=5`, {
      headers: agent,
    });

    const evRes = await sendSlackEvent(r, {
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_reply_1",
      event: {
        type: "message",
        channel: ch,
        user: uBob,
        text: `Please tighten &amp; center the header <@${uAlice}>`,
        ts: "1700000100.000100",
        thread_ts: postTs,
      },
    });
    expect(evRes.status).toBe(200);

    // Waiting agent wakes immediately with Bob's normalized Slack reply.
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as {
      timed_out: boolean;
      feedback: { id: string; comments: { body: string; author: { email: string } }[] }[];
    };
    expect(waitBody.timed_out).toBe(false);
    expect(waitBody.feedback).toHaveLength(1);
    expect(waitBody.feedback[0]?.comments[0]?.body).toBe("Please tighten & center the header @Alice");
    expect(waitBody.feedback[0]?.comments[0]?.author.email).toBe(bob);
    expect(r.kicks()).toBe(1);

    // Anti-echo check: running the outbound notifier posts ZERO messages back to the source channel!
    const beforeCount = slack.messages.length;
    const run = await r.posts.runOnce();
    expect(run).toEqual({ replies: 0, redactions: 0 });
    expect(slack.messages.length).toBe(beforeCount);

    // Audit log records comment.create with source: "slack" and zero comment body text.
    const auditRes = await r.hub.app.request(`/api/items/${itemId}/audit`, { headers: session(alice) });
    expect(auditRes.status).toBe(200);
    const { events: auditRows } = (await auditRes.json()) as {
      events: { action: string; outcome: string; detail: Record<string, unknown> }[];
    };
    const created = auditRows.find((e) => e.action === "comment.create");
    expect(created?.outcome).toBe("allowed");
    expect(created?.detail.source).toBe("slack");
    expect(created?.detail.slackChannel).toBe(ch);
    expect(JSON.stringify(created?.detail)).not.toContain("tighten");
  });

  it("groups follow-up Slack replies into the same Hub thread, reopens if resolved, and mirrors outbound agent replies", async () => {
    const alice = email("alice");
    const bob = email("bob");
    const uAlice = slack.addUser(alice, { profile: { display_name: "Alice" } });
    const uBob = slack.addUser(bob, { profile: { display_name: "Bob" } });
    const ch = slack.addChannel([slack.botId, uAlice, uBob], { is_private: true });

    const r = makeRig();
    await r.hub.app.request("/api/me", { headers: session(bob) });
    const { itemId, postTs } = await publishAndPostToSlack(r, alice, ch, {
      shareWith: [{ email: bob, role: "commenter" }],
    });
    const agent = devAgent(alice, ["read", "comment"]);

    // 1. Bob starts via Slack reply.
    await sendSlackEvent(r, {
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_g1",
      event: {
        type: "message",
        channel: ch,
        user: uBob,
        text: "First note from Slack",
        ts: "1700000200.000100",
        thread_ts: postTs,
      },
    });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });

    const list1 = (await (
      await r.hub.app.request(`/api/cli/items/${itemId}/comments`, { headers: agent })
    ).json()) as { threads: { id: string; comments: { body: string }[] }[] };
    expect(list1.threads).toHaveLength(1);
    const threadId = list1.threads[0]?.id;

    // 2. Agent replies in Hub and resolves the thread.
    const replyRes = await r.hub.app.request(
      `/api/cli/items/${itemId}/comments/${threadId}/replies`,
      json("POST", { body: "Fixed in v2!" }, agent),
    );
    expect(replyRes.status).toBe(201);
    const resolveRes = await r.hub.app.request(
      `/api/cli/items/${itemId}/comments/${threadId}/resolved`,
      json("PUT", { resolved: true }, agent),
    );
    expect(resolveRes.status).toBe(200);

    // Outbound notifier DOES mirror the agent's Hub reply into Slack!
    expect(await r.posts.runOnce()).toEqual({ replies: 1, redactions: 0 });
    const botReplyTs = slack.messages.at(-1)?.ts;

    // If Slack echoes back the bot's own reply without bot_id, DB guard still ignores it.
    await sendSlackEvent(r, {
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_g_echo",
      event: {
        type: "message",
        channel: ch,
        user: uAlice,
        text: "Echo of bot message",
        ts: botReplyTs,
        thread_ts: postTs,
      },
    });

    // 3. Alice replies in the same Slack thread -> appends to same Hub thread AND reopens it.
    await sendSlackEvent(r, {
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_g2",
      event: {
        type: "message",
        channel: ch,
        user: uAlice,
        text: "One more tweak please",
        ts: "1700000202.000100",
        thread_ts: postTs,
      },
    });
    expect(await r.posts.runOnce()).toEqual({ replies: 0, redactions: 0 });

    const list2 = (await (
      await r.hub.app.request(`/api/cli/items/${itemId}/comments`, { headers: agent })
    ).json()) as { threads: { id: string; resolved: unknown; comments: { body: string }[] }[] };
    expect(list2.threads).toHaveLength(1);
    expect(list2.threads[0]?.id).toBe(threadId);
    expect(list2.threads[0]?.resolved).toBeNull();
    expect(list2.threads[0]?.comments.map((c) => c.body)).toEqual([
      "First note from Slack",
      "Fixed in v2!",
      "One more tweak please",
    ]);
  });

  it("mirrors an inbound Slack reply to a second Slack channel without echoing in the source channel", async () => {
    const alice = email("alice");
    const uAlice = slack.addUser(alice, { profile: { display_name: "Alice" } });
    const chOne = slack.addChannel([slack.botId, uAlice], { is_private: true });
    const chTwo = slack.addChannel([slack.botId, uAlice], { is_private: true });

    const r = makeRig();
    const { itemId, postTs } = await publishAndPostToSlack(r, alice, chOne);
    const post2 = await r.hub.app.request(
      `/api/items/${itemId}/slack-posts`,
      json("POST", { channel: chTwo }, session(alice)),
    );
    expect(post2.status).toBe(201);
    const { slack: post2Slack } = (await post2.json()) as { slack: { ts: string } };
    const post2Ts = post2Slack.ts;

    await sendSlackEvent(r, {
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cross_1",
      event: {
        type: "message",
        channel: chOne,
        user: uAlice,
        text: "Cross-channel sync check",
        ts: "1700000300.000100",
        thread_ts: postTs,
      },
    });

    const before = slack.messages.length;
    const run = await r.posts.runOnce();
    expect(run).toEqual({ replies: 1, redactions: 0 });
    const sent = slack.messages.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.channel).toBe(chTwo);
    expect(sent[0]?.threadTs).toBe(post2Ts);
  });

  it("is DB-idempotent across duplicate deliveries and drops bots, subtypes, top-level messages, and unauthorized users", async () => {
    const alice = email("alice");
    const viewer = email("viewer");
    const outsider = email("outsider");
    const uAlice = slack.addUser(alice, { profile: { display_name: "Alice" } });
    const uViewer = slack.addUser(viewer, { profile: { display_name: "Viewer" } });
    const uOutsider = slack.addUser(outsider, { profile: { display_name: "Outsider" } });
    const uExternal = slack.addUser("guest@other.example", { profile: { display_name: "External" } });
    const ch = slack.addChannel([slack.botId, uAlice, uViewer], { is_private: true });

    const r = makeRig();
    await r.hub.app.request("/api/me", { headers: session(viewer) });
    await r.hub.app.request("/api/me", { headers: session(outsider) });
    const { itemId, postTs } = await publishAndPostToSlack(r, alice, ch, {
      shareWith: [{ email: viewer, role: "viewer" }],
    });

    // Valid reply delivered TWICE with different event_ids (simulating restart / retry).
    for (const eventId of ["Ev_dup_1", "Ev_dup_2"]) {
      await sendSlackEvent(r, {
        type: "event_callback",
        team_id: slack.teamId,
        event_id: eventId,
        event: {
          type: "message",
          channel: ch,
          user: uAlice,
          text: "Only once!",
          ts: "1700000400.000100",
          thread_ts: postTs,
        },
      });
    }

    // All of these must be ignored or denied with zero new Hub comments:
    const rejectedEvents: Record<string, unknown>[] = [
      // Bot message
      {
        type: "message",
        channel: ch,
        user: uAlice,
        bot_id: "B_BOT",
        text: "Bot chatter",
        ts: "1700000401.000100",
        thread_ts: postTs,
      },
      // Bot's own user id
      {
        type: "message",
        channel: ch,
        user: slack.botId,
        text: "Self chatter",
        ts: "1700000402.000100",
        thread_ts: postTs,
      },
      // Subtype (edit)
      {
        type: "message",
        subtype: "message_changed",
        channel: ch,
        user: uAlice,
        text: "Edited",
        ts: "1700000403.000100",
        thread_ts: postTs,
      },
      // Top-level message (no thread_ts)
      {
        type: "message",
        channel: ch,
        user: uAlice,
        text: "Top-level chatter",
        ts: "1700000404.000100",
      },
      // Unrelated Slack thread
      {
        type: "message",
        channel: ch,
        user: uAlice,
        text: "Unrelated thread",
        ts: "1700000405.000100",
        thread_ts: "1699999999.000001",
      },
      // Viewer-only user (needs commenter+)
      {
        type: "message",
        channel: ch,
        user: uViewer,
        text: "Viewer trying to comment",
        ts: "1700000406.000100",
        thread_ts: postTs,
      },
      // User with no access to the item
      {
        type: "message",
        channel: ch,
        user: uOutsider,
        text: "No access",
        ts: "1700000407.000100",
        thread_ts: postTs,
      },
      // External non-Nutrient email
      {
        type: "message",
        channel: ch,
        user: uExternal,
        text: "External user",
        ts: "1700000408.000100",
        thread_ts: postTs,
      },
    ];

    let idx = 0;
    for (const event of rejectedEvents) {
      await sendSlackEvent(r, {
        type: "event_callback",
        team_id: slack.teamId,
        event_id: `Ev_rej_${++idx}`,
        event,
      });
    }

    const list = (await (
      await r.hub.app.request(`/api/items/${itemId}/comments`, { headers: session(alice) })
    ).json()) as { threads: { comments: { body: string }[] }[] };
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.comments.map((c) => c.body)).toEqual(["Only once!"]);

    // Verify viewer/outsider/external denials were audited as slack.ingest denied.
    const auditRes = await r.hub.app.request(`/api/items/${itemId}/audit`, { headers: session(alice) });
    const { events: auditRows } = (await auditRes.json()) as {
      events: { action: string; outcome: string; reason: string | null }[];
    };
    const deniedReasons = auditRows
      .filter((e) => e.action === "slack.ingest" && e.outcome === "denied")
      .map((e) => e.reason);
    expect(deniedReasons).toContain("insufficient_role");
    expect(deniedReasons).toContain("no_access");
    expect(deniedReasons).toContain("unverified_user");
  });

  it("on AUTH_MODE=oidc requires explicit Slack user bindings so a recycled email cannot inherit a departed user's grants or unfurls", async () => {
    const ownerEmail = email("oidc-owner");
    const recycledEmail = email("oidc-recycled");
    const uOwner = slack.addUser(ownerEmail, { profile: { display_name: "Owner" } });
    const uPredecessor = slack.addUser(recycledEmail, { profile: { display_name: "Old Alice" } });
    const ch = slack.addChannel([slack.botId, uOwner, uPredecessor], { is_private: true });

    const oidcEnv = {
      ...slack.env(),
      AUTH_MODE: "oidc",
      OIDC_PROVIDER: "oidc",
      OIDC_ISSUER: "https://idp.example.test",
      OIDC_CLIENT_ID: "client-oidc-slack",
      OIDC_CLIENT_SECRET: "secret-oidc-slack",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
      ADMIN_EMAILS: ownerEmail,
    };
    const config = loadConfig(baseEnv(oidcEnv));
    const made = slackFromEnv(oidcEnv);
    const events = createSlackEvents({
      config,
      db: t.db,
      api: made.api,
      verifier: made.verifier,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const hub = makeHub(
      t.db,
      { ...oidcEnv, ORG_NAME: config.orgName },
      {
        slackEvents: events,
        oidcSecrets: {
          sessionSecret: oidcEnv.SESSION_SECRET,
          clientSecret: oidcEnv.OIDC_CLIENT_SECRET,
        },
      },
    );
    const org = await ensureOrg(t.db, { name: config.orgName });

    const { user: ownerUser } = await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: "https://idp.example.test",
      subject: "sub-owner-1",
      email: ownerEmail,
      displayName: "Owner",
    });
    const { user: predecessorUser } = await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: "https://idp.example.test",
      subject: "sub-alice-old",
      email: recycledEmail,
      displayName: "Old Alice",
    });

    const coreDeps = { db: t.db, blobs: new MemoryBlobStore() };
    const { item } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Confidential Board Plan",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>secret</p>"),
        mediaType: "text/html",
      },
    );
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: predecessorUser.id,
      role: "commenter",
    });

    const postTs = "1700000900.000100";
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: item.id,
      channelId: ch,
      messageTs: postTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });

    const postEvent = async (payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      const res = await hub.app.request(`${APP_ORIGIN}/slack/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...slack.sign(body) },
        body,
      });
      expect(res.status).toBe(200);
      await events.idle();
    };

    const itemLink = `${APP_ORIGIN}/i/${item.id}`;
    const unfurlCountBefore = slack.unfurls.length;

    // 1. Before any Slack bindings exist: reply MUST be declined AND private-channel unfurl MUST stay restricted.
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_unbound_reply",
      event: {
        type: "message",
        channel: ch,
        user: uPredecessor,
        text: "Unbound reply should be declined",
        ts: "1700000901.000100",
        thread_ts: postTs,
      },
    });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_unbound_unfurl",
      event: {
        type: "link_shared",
        channel: ch,
        user: uOwner,
        message_ts: "1700000902.000100",
        links: [{ url: itemLink }],
      },
    });
    expect(
      (await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id)).entries,
    ).toHaveLength(0);
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    // 2. Bind both verified Slack identities -> reply succeeds under predecessor AND unfurl shows details.
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: ownerUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uOwner,
      actorUserId: ownerUser.id,
    });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: predecessorUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uPredecessor,
      actorUserId: ownerUser.id,
    });

    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_bound_reply",
      event: {
        type: "message",
        channel: ch,
        user: uPredecessor,
        text: "Legitimate predecessor reply",
        ts: "1700000903.000100",
        thread_ts: postTs,
      },
    });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_bound_unfurl",
      event: {
        type: "link_shared",
        channel: ch,
        user: uOwner,
        message_ts: "1700000904.000100",
        links: [{ url: itemLink }],
      },
    });
    const afterBound = await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    expect(afterBound.entries).toHaveLength(1);
    expect(afterBound.entries[0]?.comments.map((c) => c.body)).toEqual(["Legitimate predecessor reply"]);
    expect(JSON.stringify(slack.unfurls.at(-1)?.unfurls[itemLink])).toContain("Confidential Board Plan");

    // 3. Predecessor leaves; a brand-new Slack identity receives the recycled email address and joins the channel.
    const predEntry = slack.users.get(uPredecessor);
    if (predEntry) predEntry.deleted = true;
    const uSuccessor = slack.addUser(recycledEmail, {
      real_name: "New Alice",
      profile: { display_name: "New Alice", real_name: "New Alice" },
    });
    const chEntry = slack.channels.get(ch);
    if (chEntry) chEntry.members = [slack.botId, uOwner, uSuccessor];

    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_successor_reply",
      event: {
        type: "message",
        channel: ch,
        user: uSuccessor,
        text: "Successor attempting to hijack predecessor grant",
        ts: "1700000905.000100",
        thread_ts: postTs,
      },
    });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_successor_unfurl",
      event: {
        type: "link_shared",
        channel: ch,
        user: uOwner,
        message_ts: "1700000906.000100",
        links: [{ url: itemLink }],
      },
    });

    // Successor's reply MUST be refused and MUST NOT appear as a comment; unfurl MUST return RESTRICTED_UNFURL!
    const afterSuccessor = await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    expect(afterSuccessor.entries).toHaveLength(1);
    expect(afterSuccessor.entries[0]?.comments.map((c) => c.body)).toEqual(["Legitimate predecessor reply"]);
    expect(slack.unfurls.length).toBeGreaterThanOrEqual(unfurlCountBefore + 3);
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    // 4. Even if the successor is bound to a separate Hub user with no grant, reply & unfurl remain denied.
    const { user: successorHubUser } = await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: "https://idp.example.test",
      subject: "sub-alice-new",
      email: email("oidc-successor-separate"),
      displayName: "New Alice",
    });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: successorHubUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uSuccessor,
      actorUserId: ownerUser.id,
    });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_successor_bound_reply",
      event: {
        type: "message",
        channel: ch,
        user: uSuccessor,
        text: "Bound successor still has no grant",
        ts: "1700000907.000100",
        thread_ts: postTs,
      },
    });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_oidc_successor_bound_unfurl",
      event: {
        type: "link_shared",
        channel: ch,
        user: uOwner,
        message_ts: "1700000908.000100",
        links: [{ url: itemLink }],
      },
    });
    const afterBoundSuccessor = await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    expect(afterBoundSuccessor.entries[0]?.comments.map((c) => c.body)).toEqual([
      "Legitimate predecessor reply",
    ]);
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    // 5. Selecting "New Alice" in the share dialog people picker MUST resolve to successorHubUser's
    // immutable `user_id` and grant editor access ONLY to successorHubUser (never predecessorUser!).
    const ownerCookie = `${sessionCookieName(config)}=${signSessionCookie(oidcEnv.SESSION_SECRET, {
      userId: ownerUser.id,
      orgId: org.id,
      email: ownerUser.email,
      iss: "https://idp.example.test",
    })}`;
    const peopleRes = await hub.app.request(`${APP_ORIGIN}/api/people?q=${encodeURIComponent("New Alice")}`, {
      headers: { Cookie: ownerCookie },
    });
    expect(peopleRes.status).toBe(200);
    const peopleBody = (await peopleRes.json()) as {
      people: Array<{ email: string; name: string; user_id?: string }>;
    };
    const pickedNewAlice = peopleBody.people.find((p) => p.name === "New Alice");
    expect(pickedNewAlice?.user_id).toBe(successorHubUser.id);
    // P1 #2: Actionable email must be the bound Hub user's email (never the predecessor's reassigned Slack email).
    expect(pickedNewAlice?.email).toBe(successorHubUser.email);

    // P2 #4: Contradictory grant+remove or duplicate grants across user_id + email aliases are rejected atomically.
    const conflictShareRes = await hub.app.request(`${APP_ORIGIN}/api/items/${item.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        people: [{ user_id: successorHubUser.id, role: "editor" }],
        remove_people: [successorHubUser.email],
      }),
    });
    expect(conflictShareRes.status).toBe(400);
    const dupAliasShareRes = await hub.app.request(`${APP_ORIGIN}/api/items/${item.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        people: [
          { user_id: successorHubUser.id, role: "viewer" },
          { email: successorHubUser.email, role: "editor" },
        ],
      }),
    });
    expect(dupAliasShareRes.status).toBe(400);

    // Both ID-based and email-based submissions using the suggestion grant ONLY successorHubUser.
    const shareRes = await hub.app.request(`${APP_ORIGIN}/api/items/${item.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        people: [{ user_id: pickedNewAlice?.user_id, role: "editor" }],
      }),
    });
    expect(shareRes.status).toBe(200);
    const grantsAfterShare = await listGrants(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    const successorGrant = grantsAfterShare.grants.find(
      (g) => g.principalType === "user" && g.principalId === successorHubUser.id,
    );
    const predecessorGrant = grantsAfterShare.grants.find(
      (g) => g.principalType === "user" && g.principalId === predecessorUser.id,
    );
    expect(successorGrant?.role).toBe("editor");
    expect(predecessorGrant?.role).toBe("commenter");

    // Verify email-based submission from the same suggestion also resolves to successorHubUser on a fresh item.
    const { item: secondItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Second OIDC Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>v2</p>"),
        mediaType: "text/html",
      },
    );
    const emailShareRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        people: [{ email: pickedNewAlice?.email, role: "viewer" }],
      }),
    });
    expect(emailShareRes.status).toBe(200);
    const secondGrants = await listGrants(coreDeps, { kind: "user", userId: ownerUser.id }, secondItem.id);
    expect(secondGrants.grants.map((g) => g.principalId)).toEqual([successorHubUser.id]);

    // P1 #1: Revoking by immutable user_id succeeds, and repeating reports `removed: false`.
    const revokeRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ remove_user_ids: [successorHubUser.id] }),
    });
    expect(revokeRes.status).toBe(200);
    const revokeJson = (await revokeRes.json()) as {
      changes: { removed_user_ids: Array<{ user_id: string; removed: boolean }> };
    };
    expect(revokeJson.changes.removed_user_ids).toEqual([{ user_id: successorHubUser.id, removed: true }]);

    const repeatRevokeRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ remove_user_ids: [successorHubUser.id] }),
    });
    expect(repeatRevokeRes.status).toBe(200);
    const repeatRevokeJson = (await repeatRevokeRes.json()) as {
      changes: { removed_user_ids: Array<{ user_id: string; removed: boolean }> };
    };
    expect(repeatRevokeJson.changes.removed_user_ids).toEqual([
      { user_id: successorHubUser.id, removed: false },
    ]);

    // P2 #3: Narrowed ALLOWED_EMAIL_DOMAINS blocks ID-based grants to retained out-of-domain users.
    const externalUser = await createUser(t.db, {
      orgId: org.id,
      email: "contractor@external-partner.test",
      displayName: "External Contractor",
    });
    const narrowedShareRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ user_id: externalUser.id, role: "viewer" }] }),
    });
    expect(narrowedShareRes.status).toBe(400);

    // Loop 20 P1 #2 + Loop 21 P2 #1: Publish endpoint (`POST /api/items`) MUST validate ID-based
    // recipients in preflight BEFORE uploading any blob bytes to storage, and roll back on refusal.
    const itemsBeforeRejectedPublish = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM items WHERE org_id = ${org.id}
    `;
    const blobsBeforeRejectedPublish = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM blobs WHERE org_id = ${org.id}
    `;
    const storeBlobsBefore = hub.blobs.size;
    const narrowedPublishForm = new FormData();
    narrowedPublishForm.set("kind", "html");
    narrowedPublishForm.set("title", "Should Roll Back");
    narrowedPublishForm.set(
      "file",
      new File([new TextEncoder().encode("<p>unique-never-uploaded-payload</p>")], "nope.html", {
        type: "text/html",
      }),
    );
    narrowedPublishForm.set(
      "share",
      JSON.stringify({ people: [{ user_id: externalUser.id, role: "viewer" }] }),
    );
    const narrowedPublishRes = await hub.app.request(`${APP_ORIGIN}/api/items`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
      },
      body: narrowedPublishForm,
    });
    expect(narrowedPublishRes.status).toBe(400);
    const itemsAfterRejectedPublish = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM items WHERE org_id = ${org.id}
    `;
    const blobsAfterRejectedPublish = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM blobs WHERE org_id = ${org.id}
    `;
    expect(itemsAfterRejectedPublish[0]?.count).toBe(itemsBeforeRejectedPublish[0]?.count);
    expect(blobsAfterRejectedPublish[0]?.count).toBe(blobsBeforeRejectedPublish[0]?.count);
    expect(hub.blobs.size).toBe(storeBlobsBefore);

    // Loop 21 P2 #2: OIDC `/api/people` directory merge MUST filter out retained out-of-domain
    // users BEFORE limiting while keeping eligible directory matches visible.
    const eligibleContractor = await createUser(t.db, {
      orgId: org.id,
      email: email("eligible-contractor"),
      displayName: "Eligible Contractor",
    });
    const dirPeopleRes = await hub.app.request(`${APP_ORIGIN}/api/people?q=Contractor`, {
      headers: { Cookie: ownerCookie },
    });
    expect(dirPeopleRes.status).toBe(200);
    const dirPeopleBody = (await dirPeopleRes.json()) as {
      people: Array<{ email: string; user_id?: string }>;
    };
    expect(dirPeopleBody.people.some((p) => p.user_id === eligibleContractor.id)).toBe(true);
    expect(dirPeopleBody.people.some((p) => p.user_id === externalUser.id)).toBe(false);

    // Loop 20 P2 #2: Two-transaction serialization between `signInOidcUser` email change and
    // `updateSharing` canonical conflict check: while an OIDC email update holds the exclusive
    // `oidc-signin:<org>` lock and adopts `newAddr`, a concurrent share request granting by ID +
    // removing `newAddr` MUST wait and reject the conflict (400) rather than granting then removing!
    const adoptedEmail = email("oidc-concurrent-adopted");
    const lockedClient = await t.handle.sql.reserve();
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((r) => {
      releaseLock = r;
    });
    await lockedClient`BEGIN`;
    await lockedClient`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${org.id}`}::text, 0))`;
    await lockedClient`UPDATE users SET email = ${adoptedEmail} WHERE org_id = ${org.id} AND id = ${successorHubUser.id}`;

    const concurrentSharePromise = hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        people: [{ user_id: successorHubUser.id, role: "viewer" }],
        remove_people: [adoptedEmail],
      }),
    });
    // Give the share request time to block on the shared advisory lock, then commit the email change.
    await new Promise((r) => setTimeout(r, 50));
    await lockedClient`COMMIT`;
    lockedClient.release();
    releaseLock();
    await lockReleased;

    const concurrentShareRes = await concurrentSharePromise;
    expect(concurrentShareRes.status).toBe(400);
    const grantsAfterConcurrentShare = await listGrants(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      secondItem.id,
    );
    expect(grantsAfterConcurrentShare.grants.some((g) => g.principalId === successorHubUser.id)).toBe(false);

    // P1 #5: On AUTH_MODE=oidc, PUT /api/org/slack-bindings refuses un-enrolled invited users.
    const invitedEmail = email("oidc-invited-not-enrolled");
    const inviteRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ email: invitedEmail, role: "viewer" }] }),
    });
    expect(inviteRes.status).toBe(200);
    const invitedJson = (await inviteRes.json()) as {
      changes: { granted: Array<{ user_id: string }> };
    };
    const invitedUserId = invitedJson.changes.granted[0]?.user_id;
    expect(invitedUserId).toBeTruthy();

    const uInvited = slack.addUser(invitedEmail, { real_name: "Invited Not Enrolled" });
    const bindInvitedRes = await hub.app.request(`${APP_ORIGIN}/api/org/slack-bindings`, {
      method: "PUT",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: invitedUserId, slack_user_id: uInvited }),
    });
    expect(bindInvitedRes.status).toBe(409);

    // And if an invitation was Slack-bound prior to OIDC enablement, OIDC first sign-in MUST refuse auto-linking!
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: invitedUserId as string,
      slackTeamId: slack.teamId,
      slackUserId: uInvited,
      actorUserId: ownerUser.id,
    });
    await expect(
      signInOidcUser(t.db, {
        orgId: org.id,
        issuer: oidcEnv.OIDC_ISSUER,
        subject: "sub-hijacker-invited",
        email: invitedEmail,
        displayName: "Different Person",
      }),
    ).rejects.toThrow(/existing Slack-bound or previously active account/i);

    // Loop 22 P1 #1: A legacy pre-0039 Slack-only invited user (signed_in_at IS NULL, NO row in
    // slack_user_bindings, but historical comment/audit activity authored under their Hub ID) MUST
    // be refused by OIDC auto-linking, while a genuinely unused invitation still links cleanly!
    const legacySlackOnlyEmail = email("legacy-slack-only");
    const legacyInviteRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ email: legacySlackOnlyEmail, role: "commenter" }] }),
    });
    expect(legacyInviteRes.status).toBe(200);
    const legacyInviteJson = (await legacyInviteRes.json()) as {
      changes: { granted: Array<{ user_id: string }> };
    };
    const legacySlackUserId = legacyInviteJson.changes.granted[0]?.user_id as string;
    await startThread(coreDeps, { kind: "user", userId: legacySlackUserId }, secondItem.id, {
      body: "Legacy Slack-authored comment before migration 0039",
    });
    await expect(
      signInOidcUser(t.db, {
        orgId: org.id,
        issuer: oidcEnv.OIDC_ISSUER,
        subject: "sub-recycled-legacy-slack",
        email: legacySlackOnlyEmail,
        displayName: "Recycled Email Holder",
      }),
    ).rejects.toThrow(/previously active account/i);

    // Control: a genuinely unused invitation (no bindings, no comments, no actor audit rows) links cleanly.
    const unusedInviteEmail = email("unused-oidc-invite");
    const unusedInviteRes = await hub.app.request(`${APP_ORIGIN}/api/items/${secondItem.id}/share`, {
      method: "POST",
      headers: {
        Cookie: ownerCookie,
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ people: [{ email: unusedInviteEmail, role: "viewer" }] }),
    });
    expect(unusedInviteRes.status).toBe(200);
    const unusedInviteJson = (await unusedInviteRes.json()) as {
      changes: { granted: Array<{ user_id: string }> };
    };
    const unusedInviteUserId = unusedInviteJson.changes.granted[0]?.user_id as string;
    const linkedUnused = await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: oidcEnv.OIDC_ISSUER,
      subject: "sub-unused-invite-real",
      email: unusedInviteEmail,
      displayName: "Unused Invite Real",
    });
    expect(linkedUnused.user.id).toBe(unusedInviteUserId);
    expect(linkedUnused.firstSignIn).toBe(true);

    // Loop 22 P2 #5: Short query (< 2 chars) returns empty immediately, AND searching by a bound
    // user's current Hub email (different from Slack email) still resolves them!
    const shortRes = await hub.app.request(`${APP_ORIGIN}/api/people?q=a`, {
      headers: { Cookie: ownerCookie },
    });
    expect(shortRes.status).toBe(200);
    expect(await shortRes.json()).toEqual({ available: true, people: [] });

    const byHubEmailRes = await hub.app.request(
      `${APP_ORIGIN}/api/people?q=${encodeURIComponent(adoptedEmail)}`,
      { headers: { Cookie: ownerCookie } },
    );
    expect(byHubEmailRes.status).toBe(200);
    const byHubEmailBody = (await byHubEmailRes.json()) as {
      people: Array<{ email: string; user_id?: string }>;
    };
    expect(
      byHubEmailBody.people.some((p) => p.user_id === successorHubUser.id && p.email === adoptedEmail),
    ).toBe(true);
  });

  it("on AUTH_MODE=cloudflare-access honors explicit Slack bindings for unfurls, comment notifications, and posting", async () => {
    const ownerEmail = email("cf-owner");
    const sharedEmail = email("cf-reassigned");
    const uOwner = slack.addUser(ownerEmail, { profile: { display_name: "CF Owner" } });
    // Slack account U_B currently holds user A's corporate email, but is explicitly bound to Hub user B.
    const uUserB = slack.addUser(sharedEmail, { profile: { display_name: "User B" } });
    const ch = slack.addChannel([slack.botId, uOwner, uUserB], { is_private: true });

    const cfEnv = {
      ...slack.env(),
      AUTH_MODE: "cloudflare-access",
      CF_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud-cf-slack-test",
      ADMIN_EMAILS: ownerEmail,
    };
    const config = loadConfig(baseEnv(cfEnv));
    const made = slackFromEnv(cfEnv);
    const events = createSlackEvents({
      config,
      db: t.db,
      api: made.api,
      verifier: made.verifier,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const coreDeps = { db: t.db, blobs: new MemoryBlobStore() };
    const postErrors: string[] = [];
    const posts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: made.api,
      events,
      log: { log: () => {}, warn: (m) => postErrors.push(m), error: (m) => postErrors.push(m) },
    });
    activePosts.push(posts);
    const hub = makeHub(
      t.db,
      { ...cfEnv, ORG_NAME: config.orgName },
      { slackEvents: events, slackPosts: posts },
    );
    const org = await ensureOrg(t.db, { name: config.orgName });

    const ownerUser = await createUser(t.db, { orgId: org.id, email: ownerEmail, displayName: "CF Owner" });
    const userA = await createUser(t.db, { orgId: org.id, email: sharedEmail, displayName: "User A" });
    const userB = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-user-b"),
      displayName: "User B",
    });

    // Bind Slack identity U_B -> Hub user B (who has NO grant on the item; user A has viewer access).
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: userB.id,
      slackTeamId: slack.teamId,
      slackUserId: uUserB,
      actorUserId: ownerUser.id,
    });

    const { item } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Private CF Budget",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>budget</p>"),
        mediaType: "text/html",
      },
    );
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: userA.id,
      role: "viewer",
    });

    // 1. Private-channel unfurl MUST honor U_B -> userB binding and return RESTRICTED_UNFURL (never borrow userA's grant!).
    const itemLink = `${APP_ORIGIN}/i/${item.id}`;
    const unfurlBody = JSON.stringify({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_binding_unfurl",
      event: {
        type: "link_shared",
        channel: ch,
        user: uOwner,
        message_ts: "1700001001.000100",
        links: [{ url: itemLink }],
      },
    });
    const unfurlRes = await hub.app.request(`${APP_ORIGIN}/slack/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...slack.sign(unfurlBody) },
      body: unfurlBody,
    });
    expect(unfurlRes.status).toBe(200);
    await events.idle();
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    // 2. User A attempting to post into `ch` MUST be refused (`not_in_slack`) because U_B is bound to userB!
    await expect(posts.post({ kind: "user", userId: userA.id }, item.id, ch)).rejects.toMatchObject({
      refusal: "not_in_slack",
    });

    // 3. Outbound comment notification on an existing post in `ch` MUST omit comment text (`withText: false`)!
    const postTs = await made.api.postMessage(ch, { text: "Tracked item card", blocks: [] });
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: item.id,
      channelId: ch,
      messageTs: postTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      body: "Top secret board number 998877",
    });
    const msgsBefore = slack.messages.length;
    const runRes = await posts.runOnce();
    const sent = slack.messages.slice(msgsBefore);
    expect(sent, `runRes=${JSON.stringify(runRes)} errors=${JSON.stringify(postErrors)}`).toHaveLength(1);
    expect(sent[0]?.text).not.toContain("998877");
    expect(JSON.stringify(sent[0]?.blocks)).not.toContain("998877");
    expect(JSON.stringify(sent[0]?.blocks)).toContain(itemLink);

    // 4. P1 #4: Offboarding a bound Cloudflare user (unbindSlackUser) leaves an enrollment tombstone
    // so a new Slack user with their reassigned email NEVER falls back to email matching for replies or unfurls.
    const departingEmail = email("cf-departing");
    const departedUser = await createUser(t.db, {
      orgId: org.id,
      email: departingEmail,
      displayName: "Departed User",
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: departedUser.id,
      role: "commenter",
    });
    const uDepartedOld = slack.addUser(departingEmail, { real_name: "Departed Old" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: departedUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uDepartedOld,
      actorUserId: ownerUser.id,
    });
    const unbound = await unbindSlackUser(t.db, {
      orgId: org.id,
      userId: departedUser.id,
      slackTeamId: slack.teamId,
      actorUserId: ownerUser.id,
    });
    expect(unbound).toBe(true);
    // Re-running unbind reports false (already tombstoned).
    expect(
      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: departedUser.id,
        slackTeamId: slack.teamId,
        actorUserId: ownerUser.id,
      }),
    ).toBe(false);

    // New Slack account receives departedUser's recycled email: replies and unfurls must both fail closed.
    const uReassignedNew = slack.addUser(departingEmail, { real_name: "Reassigned New" });
    const chDeparted = slack.addChannel([slack.botId, uOwner, uReassignedNew], { is_private: true });
    const postEvent = async (payload: unknown) => {
      const body = JSON.stringify(payload);
      const res = await hub.app.request(`${APP_ORIGIN}/slack/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...slack.sign(body) },
        body,
      });
      expect(res.status).toBe(200);
      await events.idle();
    };
    const threadsBefore = await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_tombstone_reply",
      event: {
        type: "message",
        channel: ch,
        user: uReassignedNew,
        text: "Should be denied by enrollment tombstone",
        ts: "1700001005.000100",
        thread_ts: postTs,
      },
    });
    const threadsAfter = await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    expect(threadsAfter.entries.length).toBe(threadsBefore.entries.length);

    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_tombstone_unfurl",
      event: {
        type: "link_shared",
        channel: chDeparted,
        user: uReassignedNew,
        message_ts: "1700001006.000100",
        links: [{ url: itemLink }],
      },
    });
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    // 5. P2 #5: A deactivated, explicitly bound Slack sender is refused (`not_in_slack`) on posts.post.
    const uDeactivated = slack.addUser(email("cf-deactivated"), {
      real_name: "Deactivated Sender",
      deleted: true,
    });
    const deactivatedUser = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-deactivated-hub"),
      displayName: "Deactivated Hub",
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: deactivatedUser.id,
      role: "viewer",
    });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: deactivatedUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uDeactivated,
      actorUserId: ownerUser.id,
    });
    const chDeactivated = slack.addChannel([slack.botId, uOwner, uDeactivated], { is_private: true });
    await expect(
      posts.post({ kind: "user", userId: deactivatedUser.id }, item.id, chDeactivated),
    ).rejects.toMatchObject({ refusal: "not_in_slack" });

    // 6. P2 #6: Denied unfurl from an unbound Slack user colliding with an OIDC-bound Hub account
    // MUST NOT audit `actorUserId` as the colliding OIDC account.
    const oidcCollisionEmail = email("cf-oidc-collision");
    const { user: oidcRetainedUser } = await signInOidcUser(t.db, {
      orgId: org.id,
      issuer: "https://idp.example.test",
      subject: "sub-retained-oidc",
      email: oidcCollisionEmail,
      displayName: "Retained OIDC",
    });
    const uCollidingUnbound = slack.addUser(oidcCollisionEmail, { real_name: "Colliding Unbound" });
    const chCollision = slack.addChannel([slack.botId, uOwner, uCollidingUnbound], { is_private: true });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_oidc_collision_unfurl",
      event: {
        type: "link_shared",
        channel: chCollision,
        user: uCollidingUnbound,
        message_ts: "1700001007.000100",
        links: [{ url: itemLink }],
      },
    });
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);
    const [unfurlAudit] = await t.handle.sql<Array<{ actor_user_id: string | null; reason: string | null }>>`
      SELECT actor_user_id, reason FROM audit_events
      WHERE item_id = ${item.id} AND action = 'slack.unfurl'
      ORDER BY at DESC
      LIMIT 1
    `;
    expect(unfurlAudit?.actor_user_id).toBeNull();
    expect(unfurlAudit?.actor_user_id).not.toBe(oidcRetainedUser.id);
    expect(unfurlAudit?.reason).toBe("audience_unverified");

    // 7. P1 #3: checkItemAudience re-reads live bindings so revoking a binding immediately denies access.
    const liveViewerEmail = email("cf-live-viewer");
    const liveViewerUser = await createUser(t.db, {
      orgId: org.id,
      email: liveViewerEmail,
      displayName: "Live Viewer",
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: liveViewerUser.id,
      role: "viewer",
    });
    const uLiveViewer = slack.addUser(liveViewerEmail, { real_name: "Live Viewer" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: liveViewerUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uLiveViewer,
      actorUserId: ownerUser.id,
    });
    const audienceBefore = await checkItemAudience(t.db, {
      orgId: org.id,
      itemId: item.id,
      slackMembers: {
        slackTeamId: slack.teamId,
        requireBinding: false,
        members: [{ slackUserId: uLiveViewer, email: liveViewerEmail }],
      },
    });
    expect(audienceBefore.found && audienceBefore.everyoneCanView && !audienceBefore.unverifiedMember).toBe(
      true,
    );
    await unbindSlackUser(t.db, {
      orgId: org.id,
      userId: liveViewerUser.id,
      slackTeamId: slack.teamId,
      actorUserId: ownerUser.id,
    });
    const audienceAfter = await checkItemAudience(t.db, {
      orgId: org.id,
      itemId: item.id,
      slackMembers: {
        slackTeamId: slack.teamId,
        requireBinding: false,
        members: [{ slackUserId: uLiveViewer, email: liveViewerEmail }],
      },
    });
    expect(audienceAfter.found && audienceAfter.everyoneCanView).toBe(false);
    expect(audienceAfter.found && audienceAfter.unverifiedMember).toBe(true);

    // 8. Loop 20 P1 #1: Unbinding `userB` from `uUserB` (whose Slack email belongs to `userA`, who
    //    HAS viewer access and NO binding record) MUST preserve `uUserB` as a revoked Slack member ID
    //    so `uUserB` NEVER falls back by email to `userA` and unfurls stay RESTRICTED_UNFURL!
    expect(
      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: slack.teamId,
        actorUserId: ownerUser.id,
      }),
    ).toBe(true);
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_revoked_slack_id_unfurl",
      event: {
        type: "link_shared",
        channel: ch,
        user: uOwner,
        message_ts: "1700001010.000100",
        links: [{ url: itemLink }],
      },
    });
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    // Also verify replacing a user's Slack ID revokes the replaced Slack ID so it cannot fall back to userA!
    const uReplaced = slack.addUser(sharedEmail, { real_name: "Replaced Slack ID" });
    const uNewForB = slack.addUser(email("cf-user-b-new"), { real_name: "User B New" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: userB.id,
      slackTeamId: slack.teamId,
      slackUserId: uReplaced,
      actorUserId: ownerUser.id,
    });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: userB.id,
      slackTeamId: slack.teamId,
      slackUserId: uNewForB,
      actorUserId: ownerUser.id,
    });
    const replacedCheck = await checkItemAudience(t.db, {
      orgId: org.id,
      itemId: item.id,
      slackMembers: {
        slackTeamId: slack.teamId,
        requireBinding: false,
        members: [{ slackUserId: uReplaced, email: sharedEmail }],
      },
    });
    expect(replacedCheck.found && replacedCheck.everyoneCanView).toBe(false);
    expect(replacedCheck.found && replacedCheck.unverifiedMember).toBe(true);

    // 9. Loop 20 P1 #3: A bound Slack alias whose Hub account's email domain was removed from
    //    ALLOWED_EMAIL_DOMAINS MUST be denied on BOTH detailed unfurls AND inbound comments even
    //    when its Slack profile carries an allowed domain email!
    const outOfDomainHubUser = await createUser(t.db, {
      orgId: org.id,
      email: "ex-employee@removed-domain.test",
      displayName: "Removed Domain User",
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: outOfDomainHubUser.id,
      role: "commenter",
    });
    const uAllowedSlackAlias = slack.addUser(email("allowed-slack-alias"), {
      real_name: "Allowed Slack Alias",
    });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: outOfDomainHubUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uAllowedSlackAlias,
      actorUserId: ownerUser.id,
    });
    const chNarrowed = slack.addChannel([slack.botId, uOwner, uAllowedSlackAlias], { is_private: true });
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_narrowed_domain_unfurl",
      event: {
        type: "link_shared",
        channel: chNarrowed,
        user: uOwner,
        message_ts: "1700001011.000100",
        links: [{ url: itemLink }],
      },
    });
    expect(slack.unfurls.at(-1)?.unfurls[itemLink]).toEqual(RESTRICTED_UNFURL);

    const threadsBeforeNarrowed = await listThreads(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      item.id,
    );
    await postEvent({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_cf_narrowed_domain_reply",
      event: {
        type: "message",
        channel: ch,
        user: uAllowedSlackAlias,
        text: "Should be denied because bound Hub account domain is disallowed",
        ts: "1700001012.000100",
        thread_ts: postTs,
      },
    });
    const threadsAfterNarrowed = await listThreads(coreDeps, { kind: "user", userId: ownerUser.id }, item.id);
    expect(threadsAfterNarrowed.entries.length).toBe(threadsBeforeNarrowed.entries.length);

    // 10. Loop 20 P2 #1: An email-matched direct-post sender whose Slack ID is reassigned to a
    //     different Hub user before `checkItemAudience` runs MUST be refused (`unverifiedMember: true`).
    const emailMatchedEmail = email("cf-email-sender");
    const emailMatchedUser = await createUser(t.db, {
      orgId: org.id,
      email: emailMatchedEmail,
      displayName: "Email Sender",
    });
    const otherViewerUser = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-other-viewer"),
      displayName: "Other Viewer",
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, item.id, {
      principalType: "user",
      principalId: otherViewerUser.id,
      role: "viewer",
    });
    const uReassignedSender = slack.addUser(emailMatchedEmail, { real_name: "Email Sender" });
    // Admin binds `uReassignedSender` to `otherViewerUser` mid-flight!
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: otherViewerUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uReassignedSender,
      actorUserId: ownerUser.id,
    });
    const senderRevalidation = await checkItemAudience(t.db, {
      orgId: org.id,
      itemId: item.id,
      slackMembers: {
        slackTeamId: slack.teamId,
        requireBinding: false,
        members: [{ slackUserId: uReassignedSender, email: emailMatchedEmail }],
        expectedSender: {
          userId: emailMatchedUser.id,
          slackUserId: uReassignedSender,
          requireExplicitBinding: false,
        },
      },
    });
    expect(senderRevalidation.found && senderRevalidation.everyoneCanView).toBe(false);
    expect(senderRevalidation.found && senderRevalidation.unverifiedMember).toBe(true);

    // 11. Loop 21 P1 #1: Atomic grant transfer between a bound member and an email-matched member
    //     MUST NEVER let `checkItemAudience` observe `everyoneCanView: true` (single MVCC snapshot).
    const { item: transferItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Atomic Transfer Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>transfer</p>"),
        mediaType: "text/html",
      },
    );
    const boundM1 = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-bound-m1"),
      displayName: "Bound M1",
    });
    const emailM2 = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-email-m2"),
      displayName: "Email M2",
    });
    const uM1 = slack.addUser(boundM1.email, { real_name: "Bound M1" });
    const uM2 = slack.addUser(emailM2.email, { real_name: "Email M2" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: boundM1.id,
      slackTeamId: slack.teamId,
      slackUserId: uM1,
      actorUserId: ownerUser.id,
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, transferItem.id, {
      principalType: "user",
      principalId: boundM1.id,
      role: "viewer",
    });
    let flipStop = false;
    const flipper = (async () => {
      let toM2 = true;
      for (let i = 0; i < 25 && !flipStop; i++) {
        await updateSharing(coreDeps, { kind: "user", userId: ownerUser.id }, transferItem.id, {
          people: [{ userId: toM2 ? emailM2.id : boundM1.id, role: "viewer" }],
          removeUserIds: [toM2 ? boundM1.id : emailM2.id],
        });
        toM2 = !toM2;
      }
    })();
    const checks: Array<{ found: boolean; viewers: number; everyoneCanView: boolean }> = [];
    for (let i = 0; i < 40; i++) {
      const res = await checkItemAudience(t.db, {
        orgId: org.id,
        itemId: transferItem.id,
        slackMembers: {
          slackTeamId: slack.teamId,
          requireBinding: false,
          members: [
            { slackUserId: uM1, email: boundM1.email },
            { slackUserId: uM2, email: emailM2.email },
          ],
        },
      });
      expect(res.found).toBe(true);
      if (res.found) {
        expect(res.viewers).toBe(1);
        expect(res.everyoneCanView).toBe(false);
        checks.push({ found: true, viewers: res.viewers, everyoneCanView: res.everyoneCanView });
      }
    }
    flipStop = true;
    await flipper;
    expect(checks).toHaveLength(40);

    // Loop 22 P2 #3: Core `checkItemAudience` MUST reject empty audiences for BOTH `emails` and `slackMembers`.
    const emptyEmailsCheck = await checkItemAudience(t.db, {
      orgId: org.id,
      itemId: transferItem.id,
      emails: [],
    });
    expect(emptyEmailsCheck.found && emptyEmailsCheck.everyoneCanView).toBe(false);
    const emptySlackCheck = await checkItemAudience(t.db, {
      orgId: org.id,
      itemId: transferItem.id,
      slackMembers: { slackTeamId: slack.teamId, requireBinding: false, members: [] },
    });
    expect(emptySlackCheck.found && emptySlackCheck.everyoneCanView).toBe(false);

    // 12. Loop 21 P1 #2 + Loop 22 P1 #2 + Loop 22 P2 #2:
    //     Two-comment mirroring batches MUST refresh BOTH Slack channel membership and DB bindings/grants
    //     before EVERY text-bearing delivery:
    //     (a) mid-batch unbind switches 2nd reply to link-only;
    //     (b) mid-batch unauthorized Slack channel join switches 2nd reply to link-only;
    //     (c) mid-batch grant restoration switches 2nd reply FROM link-only TO full text!
    const { item: batchItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Mid-Batch Unbind Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>batch</p>"),
        mediaType: "text/html",
      },
    );
    const midBatchUser = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-midbatch-user"),
      displayName: "Mid Batch User",
    });
    await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, batchItem.id, {
      principalType: "user",
      principalId: midBatchUser.id,
      role: "viewer",
    });
    const uMidBatch = slack.addUser(midBatchUser.email, { real_name: "Mid Batch User" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: midBatchUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uMidBatch,
      actorUserId: ownerUser.id,
    });
    const chMidBatch = slack.addChannel([slack.botId, uOwner, uMidBatch], { is_private: true });
    const batchPostTs = await made.api.postMessage(chMidBatch, { text: "Tracked batch card", blocks: [] });
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: batchItem.id,
      channelId: chMidBatch,
      messageTs: batchPostTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, batchItem.id, {
      body: "FIRST_COMMENT_SECRET_111",
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, batchItem.id, {
      body: "SECOND_COMMENT_SECRET_222",
    });
    const wrapPostMessage = (onAfterFirst: () => Promise<void>) => {
      let deliveries = 0;
      const orig = made.api.postMessage.bind(made.api);
      return new Proxy(made.api, {
        get(target, prop) {
          if (prop === "postMessage") {
            return async (channel: string, msg: { text: string; blocks: unknown[] }, threadTs?: string) => {
              const ts = await orig(channel, msg, threadTs);
              deliveries++;
              if (deliveries === 1) await onAfterFirst();
              return ts;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    const batchPosts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: wrapPostMessage(async () => {
        await unbindSlackUser(t.db, {
          orgId: org.id,
          userId: midBatchUser.id,
          slackTeamId: slack.teamId,
          actorUserId: ownerUser.id,
        });
      }),
      events,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(batchPosts);
    const batchMsgsBefore = slack.messages.length;
    await batchPosts.runOnce();
    const batchSent = slack.messages.slice(batchMsgsBefore);
    expect(batchSent).toHaveLength(2);
    expect(JSON.stringify(batchSent[0])).toContain("FIRST_COMMENT_SECRET_111");
    expect(JSON.stringify(batchSent[1])).not.toContain("SECOND_COMMENT_SECRET_222");

    // (b) Mid-batch channel membership change: an unauthorized Slack member joins between reply 1 and reply 2!
    const { item: joinItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Mid-Batch Channel Join Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>join</p>"),
        mediaType: "text/html",
      },
    );
    const uUninvitedJoiner = slack.addUser(email("cf-joiner-no-access"), { real_name: "Joiner No Access" });
    const chJoin = slack.addChannel([slack.botId, uOwner], { is_private: true });
    const joinPostTs = await made.api.postMessage(chJoin, { text: "Tracked join card", blocks: [] });
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: joinItem.id,
      channelId: chJoin,
      messageTs: joinPostTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, joinItem.id, {
      body: "JOIN_FIRST_VISIBLE_333",
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, joinItem.id, {
      body: "JOIN_SECOND_SECRET_444",
    });
    const joinPosts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: wrapPostMessage(async () => {
        slack.channels.get(chJoin)?.members.push(uUninvitedJoiner);
      }),
      events,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(joinPosts);
    const joinMsgsBefore = slack.messages.length;
    await joinPosts.runOnce();
    const joinSent = slack.messages.slice(joinMsgsBefore);
    expect(joinSent).toHaveLength(2);
    expect(JSON.stringify(joinSent[0])).toContain("JOIN_FIRST_VISIBLE_333");
    expect(JSON.stringify(joinSent[1])).not.toContain("JOIN_SECOND_SECRET_444");

    // (c) Reverse transition (P2 #2): channel starts with an unauthorized member so reply 1 is
    //     link-only, then access is granted right after reply 1 -> reply 2 MUST carry its text!
    const { item: restoreItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Mid-Batch Access Restored Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>restore</p>"),
        mediaType: "text/html",
      },
    );
    const restoredUser = await createUser(t.db, {
      orgId: org.id,
      email: email("cf-restored-viewer"),
      displayName: "Restored Viewer",
    });
    const uRestored = slack.addUser(restoredUser.email, { real_name: "Restored Viewer" });
    const chRestore = slack.addChannel([slack.botId, uOwner, uRestored], { is_private: true });
    const restorePostTs = await made.api.postMessage(chRestore, { text: "Tracked restore card", blocks: [] });
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: restoreItem.id,
      channelId: chRestore,
      messageTs: restorePostTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, restoreItem.id, {
      body: "RESTORE_FIRST_WITHHELD_555",
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, restoreItem.id, {
      body: "RESTORE_SECOND_VISIBLE_666",
    });
    const restorePosts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: wrapPostMessage(async () => {
        await setGrant(coreDeps, { kind: "user", userId: ownerUser.id }, restoreItem.id, {
          principalType: "user",
          principalId: restoredUser.id,
          role: "viewer",
        });
      }),
      events,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(restorePosts);
    const restoreMsgsBefore = slack.messages.length;
    await restorePosts.runOnce();
    const restoreSent = slack.messages.slice(restoreMsgsBefore);
    expect(restoreSent).toHaveLength(2);
    expect(JSON.stringify(restoreSent[0])).not.toContain("RESTORE_FIRST_WITHHELD_555");
    expect(JSON.stringify(restoreSent[1])).toContain("RESTORE_SECOND_VISIBLE_666");
  });

  it("revalidates Slack audience while holding direct-post claim, verifies cached-deactivated members, re-reads edited/deleted comments mid-batch, snapshots unfurl poster audit, enforces core publish email policy, and matches SELF-HOSTING OIDC inventory SQL (Loop 23)", async () => {
    const ownerEmail = email("l23-owner");
    const env = {
      ...slack.env(),
      AUTH_MODE: "dev",
      ORG_NAME: "Loop 23 Slack Hardening",
    };
    const config = loadConfig(baseEnv(env));
    const org = await ensureOrg(t.db, { name: config.orgName });
    const ownerUser = await createUser(t.db, {
      orgId: org.id,
      email: ownerEmail,
      displayName: "L23 Owner",
    });
    const coreDeps = { db: t.db, blobs: new MemoryBlobStore() };
    const made = slackFromEnv(env);
    if (!made) throw new Error("expected slackFromEnv to return an API client");
    const events = createSlackEvents({
      config,
      db: t.db,
      api: made.api,
      verifier: made.verifier,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const posts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: made.api,
      events,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(posts);

    const uOwner = slack.addUser(ownerEmail, { real_name: "L23 Owner" });

    // --- 1. Loop 23 P1 #1: Direct Slack post MUST re-resolve live Slack membership with claim held ---
    const { item: directItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Claim Wait Membership Race Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>direct-post-race</p>"),
        mediaType: "text/html",
      },
    );
    const uUnauthJoiner = slack.addUser(email("l23-unauth-joiner"), { real_name: "Unauth Joiner" });
    const chDirect = slack.addChannel([slack.botId, uOwner], { is_private: true });

    // Hold a FOR UPDATE lock on the item row so claimSlackPostChannel's FK check blocks until we
    // add the unauthorized member to the Slack channel and release the lock.
    let releaseLock!: () => void;
    let lockAcquired!: () => void;
    const lockReady = new Promise<void>((r) => {
      lockAcquired = r;
    });
    const lockDone = new Promise<void>((r) => {
      releaseLock = r;
    });
    const blocker = t.handle.sql.begin(async (tx) => {
      await tx`SELECT id FROM items WHERE id = ${directItem.id} FOR UPDATE`;
      lockAcquired();
      await lockDone;
    });
    await lockReady;

    const msgsBeforeDirect = slack.messages.length;
    const postPromise = posts.post({ kind: "user", userId: ownerUser.id }, directItem.id, chDirect);
    // Give `post()` time to pass its first audience check and block inside `claimSlackPostChannel`.
    await new Promise((r) => setTimeout(r, 80));
    slack.channels.get(chDirect)?.members.push(uUnauthJoiner);
    releaseLock();
    await blocker;

    await expect(postPromise).rejects.toMatchObject({ refusal: "audience_no_access" });
    expect(slack.messages.slice(msgsBeforeDirect)).toHaveLength(0);

    // Verify the claim was cleanly released: removing the unauthorized member lets a retry succeed.
    const chDirectMembers = slack.channels.get(chDirect)?.members;
    if (chDirectMembers) chDirectMembers.splice(chDirectMembers.indexOf(uUnauthJoiner), 1);
    const retriedPost = await posts.post({ kind: "user", userId: ownerUser.id }, directItem.id, chDirect);
    expect(retriedPost.posted).toBe(true);

    // --- 2. Loop 23 P1 #2: Cached deactivated user reactivated in Slack MUST be verified live ---
    const reactivatedEmail = email("l23-reactivated");
    const uReactivated = slack.addUser(reactivatedEmail, {
      real_name: "Reactivated User",
      deleted: true,
    });
    // Populate the directory cache with `deleted: true` via an initial sweep.
    const chReactivated = slack.addChannel([slack.botId, uOwner, uReactivated], { is_private: true });
    const initialAudience = await events.resolveAudience(chReactivated, uOwner);
    expect(initialAudience.ok).toBe(true);
    if (initialAudience.ok) {
      expect(initialAudience.slackUserIds).toEqual([uOwner]);
    }
    // Reactivate the member in Slack without waiting for the 1-hour directory TTL!
    const fakeReactivated = slack.users.get(uReactivated);
    if (fakeReactivated) fakeReactivated.deleted = false;
    const afterReactivation = await events.resolveAudience(chReactivated, uOwner);
    expect(afterReactivation.ok).toBe(true);
    if (afterReactivation.ok) {
      expect(afterReactivation.slackUserIds).toContain(uReactivated);
    }
    // And verify that when a cached-deactivated member's live verification fails,
    // resolveAudience fails closed (`audience_unknown`) instead of skipping them!
    const uDeactVerifyFail = slack.addUser(email("l23-deact-fail"), {
      real_name: "Deactivated Verify Fail",
      deleted: true,
    });
    const chDeactFail = slack.addChannel([slack.botId, uOwner, uDeactVerifyFail], { is_private: true });
    // First lookup caches `deleted: true` via `users.info`.
    const firstDeact = await events.resolveAudience(chDeactFail, uOwner);
    expect(firstDeact.ok).toBe(true);
    // Now `users.info` fails on the next verification of the cached-deleted member: must fail closed!
    slack.failNext("users.info", { status: 500 });
    const failedVerify = await events.resolveAudience(chDeactFail, uOwner);
    expect(failedVerify).toMatchObject({ ok: false, reason: "audience_unknown" });

    // --- 3. Loop 23 P1 #3: Mid-batch deleted comment is skipped; edited comment sends fresh text ---
    const { item: batchItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Mid-Batch Comment Mutation Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>batch</p>"),
        mediaType: "text/html",
      },
    );
    const chBatch = slack.addChannel([slack.botId, uOwner], { is_private: true });
    const batchPostTs = await made.api.postMessage(chBatch, { text: "Tracked batch card", blocks: [] });
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: batchItem.id,
      channelId: chBatch,
      messageTs: batchPostTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });
    const t1 = await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, batchItem.id, {
      body: "BATCH_FIRST_TRIGGER_111",
    });
    const t2 = await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, batchItem.id, {
      body: "BATCH_SECOND_DELETED_SECRET_222",
    });
    const t3 = await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, batchItem.id, {
      body: "BATCH_THIRD_OLD_TEXT_333",
    });
    expect(t1.comment.id).toBeTruthy();
    const c2Id = t2.comment.id;
    const c3Id = t3.comment.id;
    let firstSent = false;
    const mutatingApi = new Proxy(made.api, {
      get(target, prop, receiver) {
        if (prop === "postMessage") {
          return async (...args: Parameters<typeof made.api.postMessage>) => {
            const ts = await target.postMessage(...args);
            if (!firstSent) {
              firstSent = true;
              await deleteComment(
                coreDeps,
                { kind: "user", userId: ownerUser.id },
                batchItem.id,
                t2.thread.id,
                c2Id,
              );
              await editComment(
                coreDeps,
                { kind: "user", userId: ownerUser.id },
                batchItem.id,
                t3.thread.id,
                c3Id,
                "BATCH_THIRD_EDITED_TEXT_444",
              );
            }
            return ts;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const mutatingPosts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: mutatingApi,
      events,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(mutatingPosts);
    const batchMsgsBefore = slack.messages.length;
    await mutatingPosts.runOnce();
    const batchSent = slack.messages.slice(batchMsgsBefore);
    expect(batchSent).toHaveLength(2);
    expect(JSON.stringify(batchSent[0])).toContain("BATCH_FIRST_TRIGGER_111");
    expect(JSON.stringify(batchSent)).not.toContain("BATCH_SECOND_DELETED_SECRET_222");
    expect(JSON.stringify(batchSent[1])).not.toContain("BATCH_THIRD_OLD_TEXT_333");
    expect(JSON.stringify(batchSent[1])).toContain("BATCH_THIRD_EDITED_TEXT_444");

    // --- 4. Loop 23 P2 #5: Unfurl audit uses decision-time poster binding even if rebound mid-flight ---
    const posterA = await createUser(t.db, {
      orgId: org.id,
      email: email("l23-poster-a"),
      displayName: "Poster A",
    });
    const posterB = await createUser(t.db, {
      orgId: org.id,
      email: email("l23-poster-b"),
      displayName: "Poster B",
    });
    const uPoster = slack.addUser(posterA.email, { real_name: "Poster A" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: posterA.id,
      slackTeamId: slack.teamId,
      slackUserId: uPoster,
      actorUserId: ownerUser.id,
    });
    const { item: unfurlItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: posterA.id },
      {
        kind: "html",
        title: "Unfurl Poster Snapshot Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>unfurl</p>"),
        mediaType: "text/html",
      },
    );
    const chUnfurl = slack.addChannel([slack.botId, uPoster], { is_private: true });
    let reboundDuringUnfurl = false;
    const unfurlErrors: string[] = [];
    const unfurlRebindApi = new Proxy(made.api, {
      get(target, prop, receiver) {
        if (prop === "unfurl") {
          return async (...args: Parameters<typeof made.api.unfurl>) => {
            if (!reboundDuringUnfurl) {
              reboundDuringUnfurl = true;
              await unbindSlackUser(t.db, {
                orgId: org.id,
                userId: posterA.id,
                slackTeamId: slack.teamId,
                actorUserId: ownerUser.id,
              });
              await bindSlackUser(t.db, {
                orgId: org.id,
                userId: posterB.id,
                slackTeamId: slack.teamId,
                slackUserId: uPoster,
                actorUserId: ownerUser.id,
              });
            }
            return target.unfurl(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const unfurlEvents = createSlackEvents({
      config,
      db: t.db,
      api: unfurlRebindApi,
      verifier: made.verifier,
      log: { log: () => {}, warn: (m) => unfurlErrors.push(m), error: (m) => unfurlErrors.push(m) },
    });
    const unfurlHub = makeHub(t.db, { ...env, ORG_NAME: config.orgName }, { slackEvents: unfurlEvents });
    const unfurlPayload = JSON.stringify({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_l23_poster_rebind",
      event: {
        type: "link_shared",
        channel: chUnfurl,
        user: uPoster,
        message_ts: "1700009999.000100",
        links: [{ url: `${APP_ORIGIN}/i/${unfurlItem.id}` }],
      },
    });
    const rebindRes = await unfurlHub.app.request(`${APP_ORIGIN}/slack/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...slack.sign(unfurlPayload) },
      body: unfurlPayload,
    });
    expect(rebindRes.status).toBe(200);
    await unfurlEvents.idle();
    expect(reboundDuringUnfurl).toBe(true);
    expect(unfurlErrors).toEqual([]);
    const unfurlAudit = await t.handle.sql<{ actor_user_id: string | null; outcome: string }[]>`
      SELECT actor_user_id, outcome
      FROM audit_events
      WHERE org_id = ${org.id} AND item_id = ${unfurlItem.id} AND action = 'slack.unfurl'
      ORDER BY at DESC
      LIMIT 1
    `;
    expect(unfurlAudit[0]).toEqual({ actor_user_id: posterA.id, outcome: "allowed" });

    // --- 5. Loop 23 P2 #6: Direct core publishItem enforces assertShareableEmail for email recipients ---
    let putCalls = 0;
    const baseBlobs = new MemoryBlobStore();
    const spyingBlobs = new Proxy(baseBlobs, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return (...args: Parameters<typeof baseBlobs.put>) => {
            putCalls++;
            return target.put(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const disallowedEmail = "outsider@disallowed-domain.test";
    await expect(
      publishItem(
        { db: t.db, blobs: spyingBlobs },
        { kind: "user", userId: ownerUser.id },
        {
          kind: "html",
          title: "Disallowed Recipient Spec",
          dataClass: "working",
          bytes: new TextEncoder().encode("<p>denied</p>"),
          mediaType: "text/html",
          share: {
            people: [{ email: disallowedEmail, role: "viewer" }],
            assertShareableEmail: (e) => {
              if (!e.endsWith("@nutrient.io")) {
                throw new ForbiddenError("domain not allowed");
              }
            },
          },
        },
      ),
    ).rejects.toThrow("domain not allowed");
    expect(putCalls).toBe(0);
    const invitedDisallowed = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM users WHERE org_id = ${org.id} AND email = ${disallowedEmail}
    `;
    expect(invitedDisallowed).toHaveLength(0);

    // --- 6. Loop 23 P2 #7: SELF-HOSTING.md OIDC upgrade inventory SQL includes legacy active invites and excludes unused invites ---
    const unusedInviteEmail = email("l23-unused-invite");
    const boundInviteEmail = email("l23-bound-invite");
    const commentInviteEmail = email("l23-comment-invite");
    const auditInviteEmail = email("l23-audit-invite");
    await updateSharing(coreDeps, { kind: "user", userId: ownerUser.id }, directItem.id, {
      people: [
        { email: unusedInviteEmail, role: "commenter" },
        { email: boundInviteEmail, role: "commenter" },
        { email: commentInviteEmail, role: "commenter" },
        { email: auditInviteEmail, role: "commenter" },
      ],
    });
    const inviteRows = await t.handle.sql<{ id: string; email: string }[]>`
      SELECT id, email FROM users
      WHERE org_id = ${org.id}
        AND email IN (${unusedInviteEmail}, ${boundInviteEmail}, ${commentInviteEmail}, ${auditInviteEmail})
    `;
    const idByEmail = new Map(inviteRows.map((r) => [r.email, r.id]));
    const unusedId = idByEmail.get(unusedInviteEmail) as string;
    const boundId = idByEmail.get(boundInviteEmail) as string;
    const commentId = idByEmail.get(commentInviteEmail) as string;
    const auditId = idByEmail.get(auditInviteEmail) as string;

    const uBoundInvite = slack.addUser(boundInviteEmail, { real_name: "Bound Invite" });
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: boundId,
      slackTeamId: slack.teamId,
      slackUserId: uBoundInvite,
      actorUserId: ownerUser.id,
    });
    await startThread(coreDeps, { kind: "user", userId: commentId }, directItem.id, {
      body: "Legacy Slack comment before OIDC",
    });
    await t.handle.sql`
      INSERT INTO audit_events (id, org_id, actor_user_id, action, outcome, detail)
      VALUES (gen_random_uuid(), ${org.id}, ${auditId}, 'item.get', 'allowed', '{}'::jsonb)
    `;

    // Execute the exact inventory SQL documented in docs/SELF-HOSTING.md scoped to this test org.
    const inventoryRows = await t.handle.sql<{ id: string }[]>`
      SELECT u.id
      FROM users u
      WHERE u.org_id = ${org.id}
        AND u.oidc_issuer IS NULL
        AND u.oidc_sub IS NULL
        AND (
          u.signed_in_at IS NOT NULL
          OR u.invited_by_user_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM slack_user_bindings b
            WHERE b.org_id = u.org_id AND b.user_id = u.id
          )
          OR EXISTS (
            SELECT 1
            FROM comments c
            WHERE c.org_id = u.org_id AND c.author_user_id = u.id
          )
          OR EXISTS (
            SELECT 1
            FROM audit_events a
            WHERE a.org_id = u.org_id AND a.actor_user_id = u.id
          )
        )
    `;
    const inventoryIds = new Set(inventoryRows.map((r) => r.id));
    expect(inventoryIds.has(boundId)).toBe(true);
    expect(inventoryIds.has(commentId)).toBe(true);
    expect(inventoryIds.has(auditId)).toBe(true);
    expect(inventoryIds.has(unusedId)).toBe(false);

    // --- 7. Loop 24 P1 #2: Cached active full member converted to a Slack guest MUST be refused on unfurl AND reply ---
    const guestEmail = email("l24-member-to-guest");
    const guestUser = await createUser(t.db, {
      orgId: org.id,
      email: guestEmail,
      displayName: "Converted Guest",
    });
    const uGuestConvert = slack.addUser(guestEmail, { real_name: "Converted Guest" });
    const { item: guestItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Guest Conversion Secret Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>guest-secret</p>"),
        mediaType: "text/html",
        share: { people: [{ userId: guestUser.id, role: "commenter" }] },
      },
    );
    const chGuest = slack.addChannel([slack.botId, uOwner, uGuestConvert], { is_private: true });
    const guestEvents = createSlackEvents({
      config,
      db: t.db,
      api: made.api,
      verifier: made.verifier,
      log: { log: () => {}, warn: () => {}, error: () => {} },
      ingestRetryDelaysMs: [10, 10, 10, 10],
    });
    const guestPosts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: made.api,
      events: guestEvents,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(guestPosts);
    const guestHub = makeHub(t.db, { ...env, ORG_NAME: config.orgName }, { slackEvents: guestEvents });
    const guestItemUrl = `${APP_ORIGIN}/i/${guestItem.id}`;

    // Warm the directory cache while uGuestConvert is a full member: unfurl shows detailed card!
    const sendGuestUnfurl = async (eventId: string, ts: string) => {
      const payload = JSON.stringify({
        type: "event_callback",
        team_id: slack.teamId,
        event_id: eventId,
        event: {
          type: "link_shared",
          channel: chGuest,
          user: uOwner,
          message_ts: ts,
          links: [{ url: guestItemUrl }],
        },
      });
      const res = await guestHub.app.request(`${APP_ORIGIN}/slack/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...slack.sign(payload) },
        body: payload,
      });
      expect(res.status).toBe(200);
      await guestEvents.idle();
      return slack.unfurls.at(-1)?.unfurls[guestItemUrl];
    };
    const beforeGuestUnfurl = await sendGuestUnfurl("Ev_l24_guest_before", "1700024001.000100");
    expect(beforeGuestUnfurl).not.toEqual(RESTRICTED_UNFURL);
    expect(JSON.stringify(beforeGuestUnfurl)).toContain("Guest Conversion Secret Spec");

    // Track the post and verify initial comment sends text while member is still full.
    const guestPostTs = await made.api.postMessage(chGuest, { text: "Guest tracked card", blocks: [] });
    await recordSlackPost(t.db, {
      orgId: org.id,
      itemId: guestItem.id,
      channelId: chGuest,
      messageTs: guestPostTs,
      postedByUserId: ownerUser.id,
      postedByAgentId: null,
      notifiedThrough: 0,
    });
    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, guestItem.id, {
      body: "GUEST_BEFORE_FULL_MEMBER_111",
    });
    const beforeGuestMsgs = slack.messages.length;
    await guestPosts.runOnce();
    expect(JSON.stringify(slack.messages.slice(beforeGuestMsgs))).toContain("GUEST_BEFORE_FULL_MEMBER_111");

    // Now convert the cached active member to a Slack multi-channel guest (`is_restricted: true`)!
    const fakeGuestObj = slack.users.get(uGuestConvert);
    if (fakeGuestObj) fakeGuestObj.is_restricted = true;

    // Both unfurl AND outbound comment reply MUST immediately withhold details!
    const afterGuestUnfurl = await sendGuestUnfurl("Ev_l24_guest_after", "1700024002.000100");
    expect(afterGuestUnfurl).toEqual(RESTRICTED_UNFURL);

    await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, guestItem.id, {
      body: "GUEST_AFTER_SECRET_MUST_NOT_LEAK_222",
    });
    const afterGuestMsgs = slack.messages.length;
    await guestPosts.runOnce();
    const afterGuestSent = slack.messages.slice(afterGuestMsgs);
    expect(afterGuestSent).toHaveLength(1);
    expect(JSON.stringify(afterGuestSent[0])).not.toContain("GUEST_AFTER_SECRET_MUST_NOT_LEAK_222");

    // Loop 25 P1 #4: Inbound Slack replies from the newly-converted Slack guest MUST ALSO be
    // rejected immediately (live users.info check, ignoring the 1-hour directory cache)!
    const commentsBeforeGuestReply = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM comments WHERE item_id = ${guestItem.id}
    `;
    const inboundGuestPayload = JSON.stringify({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_l25_inbound_guest_reply",
      event: {
        type: "message",
        channel: chGuest,
        user: uGuestConvert,
        text: "Guest reply that MUST NOT be imported into Hub",
        ts: "1700025001.000100",
        thread_ts: guestPostTs,
      },
    });
    const inboundGuestRes = await guestHub.app.request(`${APP_ORIGIN}/slack/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...slack.sign(inboundGuestPayload) },
      body: inboundGuestPayload,
    });
    expect(inboundGuestRes.status).toBe(200);
    await guestEvents.idle();
    const commentsAfterGuestReply = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM comments WHERE item_id = ${guestItem.id}
    `;
    expect(commentsAfterGuestReply[0]?.count).toBe(commentsBeforeGuestReply[0]?.count);
    const deniedIngest = await t.handle.sql<Array<{ reason: string | null }>>`
      SELECT reason FROM audit_events
      WHERE item_id = ${guestItem.id} AND action = 'slack.ingest' AND outcome = 'denied'
      ORDER BY at DESC LIMIT 1
    `;
    expect(deniedIngest[0]?.reason).toBe("unverified_user");

    // Loop 26 P1 #4: Restore Slack profile to full member, bind `uGuestConvert -> guestUser.id`,
    // then revoke the bound Hub OIDC user (`signed_in_at = NULL`, keeping their allowed email
    // domain like after a Google `hd` denial): BOTH inbound Slack reply AND outbound unfurl MUST
    // immediately refuse/withhold!
    if (fakeGuestObj) fakeGuestObj.is_restricted = false;
    await bindSlackUser(t.db, {
      orgId: org.id,
      userId: guestUser.id,
      slackTeamId: slack.teamId,
      slackUserId: uGuestConvert,
    });
    await t.handle.sql`
      UPDATE users
      SET oidc_issuer = 'https://accounts.google.com', oidc_sub = 'sub-guest-revoked', signed_in_at = NULL
      WHERE id = ${guestUser.id}
    `;
    const revokedUnfurl = await sendGuestUnfurl("Ev_l26_oidc_revoked_unfurl", "1700026001.000100");
    expect(revokedUnfurl).toEqual(RESTRICTED_UNFURL);

    const commentsBeforeRevokedReply = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM comments WHERE item_id = ${guestItem.id}
    `;
    const revokedReplyPayload = JSON.stringify({
      type: "event_callback",
      team_id: slack.teamId,
      event_id: "Ev_l26_oidc_revoked_reply",
      event: {
        type: "message",
        channel: chGuest,
        user: uGuestConvert,
        text: "Revoked OIDC user reply that MUST NOT be imported",
        ts: "1700026002.000100",
        thread_ts: guestPostTs,
      },
    });
    const revokedReplyRes = await guestHub.app.request(`${APP_ORIGIN}/slack/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...slack.sign(revokedReplyPayload) },
      body: revokedReplyPayload,
    });
    expect(revokedReplyRes.status).toBe(200);
    await guestEvents.idle();
    const commentsAfterRevokedReply = await t.handle.sql<Array<{ count: string }>>`
      SELECT count(*)::text AS count FROM comments WHERE item_id = ${guestItem.id}
    `;
    expect(commentsAfterRevokedReply[0]?.count).toBe(commentsBeforeRevokedReply[0]?.count);
    const revokedIngest = await t.handle.sql<Array<{ reason: string | null }>>`
      SELECT reason FROM audit_events
      WHERE item_id = ${guestItem.id} AND action = 'slack.ingest' AND outcome = 'denied'
      ORDER BY at DESC LIMIT 1
    `;
    expect(revokedIngest[0]?.reason).toBe("user_revoked");

    // Loop 26 P2 #9 + Loop 27 P1 #2: Restore `signed_in_at` and simulate 3 consecutive transient
    // Slack `users.info` failures on ONE SINGLE signed webhook callback (receiving HTTP 200) where
    // the 4th attempt succeeds: Hub MUST retain retry ownership and import the comment cleanly
    // without needing a second webhook callback from Slack!
    await t.handle.sql`UPDATE users SET signed_in_at = now() WHERE id = ${guestUser.id}`;
    const origUserInfo = made.api.userInfo.bind(made.api);
    let transientFailsRemaining = 3;
    made.api.userInfo = async (id: string) => {
      if (id === uGuestConvert && transientFailsRemaining > 0) {
        transientFailsRemaining--;
        throw new Error("simulated Slack 429 rate limit");
      }
      return origUserInfo(id);
    };
    try {
      const transientReplyPayload = JSON.stringify({
        type: "event_callback",
        team_id: slack.teamId,
        event_id: "Ev_l27_single_callback_retry",
        event: {
          type: "message",
          channel: chGuest,
          user: uGuestConvert,
          text: "Recovered reply after transient users.info outage",
          ts: "1700026003.000100",
          thread_ts: guestPostTs,
        },
      });
      const singleCallbackRes = await guestHub.app.request(`${APP_ORIGIN}/slack/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...slack.sign(transientReplyPayload) },
        body: transientReplyPayload,
      });
      expect(singleCallbackRes.status).toBe(200);
      await guestEvents.idle();
      const recoveredComments = await t.handle.sql<Array<{ body: string }>>`
        SELECT body FROM comments WHERE item_id = ${guestItem.id} AND body LIKE '%Recovered reply after transient%'
      `;
      expect(recoveredComments).toHaveLength(1);
    } finally {
      made.api.userInfo = origUserInfo;
    }

    // --- 8. Loop 24 P2 #2: Pre-delivery DB error during second decide() releases claim so retry succeeds ---
    const { item: claimErrItem } = await publishItem(
      coreDeps,
      { kind: "user", userId: ownerUser.id },
      {
        kind: "html",
        title: "Claim Pre-Delivery Error Spec",
        dataClass: "working",
        bytes: new TextEncoder().encode("<p>claim-err</p>"),
        mediaType: "text/html",
      },
    );
    const chClaimErr = slack.addChannel([slack.botId, uOwner], { is_private: true });
    let resolveCalls = 0;
    const flakyEvents: SlackEvents = {
      ...events,
      resolveAudience: async (channel, poster) => {
        resolveCalls++;
        if (resolveCalls === 2) {
          throw new Error("simulated transient DB/audience failure on second decide");
        }
        return events.resolveAudience(channel, poster);
      },
    };
    const flakyPosts = createSlackPosts({
      config,
      db: t.db,
      deps: coreDeps,
      api: made.api,
      events: flakyEvents,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });
    activePosts.push(flakyPosts);
    const claimErrMsgsBefore = slack.messages.length;
    await expect(
      flakyPosts.post({ kind: "user", userId: ownerUser.id }, claimErrItem.id, chClaimErr),
    ).rejects.toThrow("simulated transient DB/audience failure on second decide");
    expect(slack.messages.slice(claimErrMsgsBefore)).toHaveLength(0);

    // Immediate retry MUST acquire the released claim and post cleanly!
    const retryAfterErr = await flakyPosts.post(
      { kind: "user", userId: ownerUser.id },
      claimErrItem.id,
      chClaimErr,
    );
    expect(retryAfterErr.posted).toBe(true);
  });

  it("verifies full workspace audience on public channels, rejects pre-OIDC bindings after OIDC switch, honors Retry-After, and retains retries under queue pressure (Loop 28 P1 #3/#4 & P2 #1/#2)", async () => {
    // Isolate a fresh FakeSlack workspace so users from earlier tests do not affect public-channel sweeps.
    const isoSlack = await new FakeSlack().start();
    try {
      const ownerEmail = email("l28-pub-owner");
      const memberEmail = email("l28-pub-member");
      const preOidcEmail = email("l28-pre-oidc");
      const uOwner = isoSlack.addUser(ownerEmail, { real_name: "Pub Owner" });
      const uMember = isoSlack.addUser(memberEmail, { real_name: "Pub Member" });
      const uPreOidc = isoSlack.addUser(preOidcEmail, { real_name: "Pre OIDC" });

      const env = {
        ...isoSlack.env(),
        AUTH_MODE: "oidc",
        OIDC_ISSUER: "https://idp.l28.example.test",
        OIDC_CLIENT_ID: "l28-client",
        OIDC_CLIENT_SECRET: "l28-secret",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
      };
      const config = loadConfig(baseEnv(env));
      const made = slackFromEnv(env);
      const org = await ensureOrg(t.db, { name: config.orgName });
      const { user: ownerUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.l28.example.test",
        subject: "sub-l28-owner",
        email: ownerEmail,
        displayName: "Pub Owner",
      });
      const { user: memberUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.l28.example.test",
        subject: "sub-l28-member",
        email: memberEmail,
        displayName: "Pub Member",
      });
      // Pre-OIDC user created under dev/CF Access (`oidcIssuer === null`) with an existing Slack binding:
      const preOidcUser = await createUser(t.db, {
        orgId: org.id,
        email: preOidcEmail,
        displayName: "Pre OIDC",
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: ownerUser.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uOwner,
        actorUserId: ownerUser.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: memberUser.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uMember,
        actorUserId: ownerUser.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: preOidcUser.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uPreOidc,
        actorUserId: ownerUser.id,
      });

      const blobs = new MemoryBlobStore();
      const coreDeps = { db: t.db, blobs, orgName: config.orgName };
      const { item: pubItem } = await publishItem(
        coreDeps,
        { kind: "user", userId: ownerUser.id },
        {
          kind: "html",
          title: "Loop 28 Org Public Item",
          dataClass: "working",
          bytes: new TextEncoder().encode("<p>org-public</p>"),
          mediaType: "text/html",
        },
      );
      await updateSharing(coreDeps, { kind: "user", userId: ownerUser.id }, pubItem.id, {
        organisation: "commenter",
      });

      const events = createSlackEvents({
        config,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
        ingestRetryDelaysMs: [5, 5],
      });
      const posts = createSlackPosts({
        config,
        db: t.db,
        deps: coreDeps,
        api: made.api,
        events,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      activePosts.push(posts);
      const hub = makeHub(
        t.db,
        { ...env, ORG_NAME: config.orgName },
        { slackEvents: events, slackPosts: posts },
      );

      // 1. P1 #4: Pre-OIDC user (oidcIssuer === null) bound before switching to OIDC MUST be rejected
      //    on BOTH private-channel audience checks AND inbound thread replies!
      const privCh = isoSlack.addChannel([isoSlack.botId, uOwner, uPreOidc], { is_private: true });
      const preOidcAudience = await checkItemAudience(t.db, {
        orgId: org.id,
        itemId: pubItem.id,
        slackMembers: {
          slackTeamId: isoSlack.teamId,
          requireBinding: true,
          members: [
            { slackUserId: uOwner, email: ownerEmail },
            { slackUserId: uPreOidc, email: preOidcEmail },
          ],
        },
      });
      expect(preOidcAudience.found && preOidcAudience.unverifiedMember).toBe(true);

      const postTsPreOidc = "1700028000.000100";
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubItem.id,
        channelId: privCh,
        messageTs: postTsPreOidc,
        postedByUserId: ownerUser.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const preOidcReplyPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l28_pre_oidc_reply",
        event: {
          type: "message",
          channel: privCh,
          user: uPreOidc,
          text: "Should be rejected until OIDC sign-in",
          ts: "1700028001.000100",
          thread_ts: postTsPreOidc,
        },
      });
      expect(
        (
          await hub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(preOidcReplyPayload) },
            body: preOidcReplyPayload,
          })
        ).status,
      ).toBe(200);
      await events.idle();
      expect(
        await t.handle
          .sql`SELECT id FROM comments WHERE item_id = ${pubItem.id} AND body LIKE '%Should be rejected%'`,
      ).toHaveLength(0);
      const [preOidcAudit] = await t.handle.sql<Array<{ outcome: string; reason: string | null }>>`
        SELECT outcome, reason FROM audit_events
        WHERE item_id = ${pubItem.id} AND action = 'slack.ingest' AND actor_user_id = ${preOidcUser.id}
        ORDER BY id DESC LIMIT 1
      `;
      expect(preOidcAudit).toEqual({ outcome: "denied", reason: "oidc_unverified" });

      // Remove preOidcUser from isoSlack so only OIDC-verified users remain, then test P1 #3!
      isoSlack.users.delete(uPreOidc);

      // 2. P1 #3: Public channel containing ONLY joined `uOwner` (org-wide item):
      //    (a) When all full workspace members (`uOwner`, `uMember`) are verified active OIDC org users,
      //        posting and unfurling in the public channel succeeds.
      const pubCh = isoSlack.addChannel([isoSlack.botId, uOwner]); // public channel; uMember has NOT joined
      const okPost = await posts.post({ kind: "user", userId: ownerUser.id }, pubItem.id, pubCh);
      expect(okPost.posted).toBe(true);
      const pubPostTs = okPost.posted ? okPost.ts : "";

      //    (b) Now add a full workspace member outside `allowedEmailDomains` who NEVER joined `pubCh`!
      const uOutsider = isoSlack.addUser("contractor@vendor.invalid", { real_name: "External Full Seat" });
      const unfurlBody = isoSlack.linkShared({
        channel: pubCh,
        user: uOwner,
        urls: [`${APP_ORIGIN}/i/${pubItem.id}`],
      });
      await hub.app.request(`${APP_ORIGIN}/slack/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...isoSlack.sign(unfurlBody) },
        body: unfurlBody,
      });
      await events.idle();
      expect(isoSlack.unfurls.at(-1)?.unfurls[`${APP_ORIGIN}/i/${pubItem.id}`]).toEqual(RESTRICTED_UNFURL);

      // Explicit post to another public channel MUST also be refused with `audience_unverified`!
      const pubCh2 = isoSlack.addChannel([isoSlack.botId, uOwner]);
      await expect(
        posts.post({ kind: "user", userId: ownerUser.id }, pubItem.id, pubCh2),
      ).rejects.toMatchObject({ refusal: "audience_unverified" });

      // Outbound comment notification in `pubCh` MUST withhold comment text!
      await startThread(coreDeps, { kind: "user", userId: ownerUser.id }, pubItem.id, {
        body: "Secret org comment should be withheld from vendor",
      });
      await posts.runOnce();
      const pubReplies1 = isoSlack.replies(pubCh, pubPostTs);
      expect(pubReplies1).toHaveLength(1);
      expect(JSON.stringify(pubReplies1[0]?.blocks)).not.toContain("Secret org comment");

      //    (c) Remove vendor, instead revoke non-joined `memberUser`'s OIDC sign-in (`signed_in_at = NULL`)!
      isoSlack.users.delete(uOutsider);
      await t.handle.sql`UPDATE users SET signed_in_at = NULL WHERE id = ${memberUser.id}`;
      await expect(
        posts.post({ kind: "user", userId: ownerUser.id }, pubItem.id, pubCh2),
      ).rejects.toMatchObject({ refusal: "audience_unverified" });
      await t.handle.sql`UPDATE users SET signed_in_at = now() WHERE id = ${memberUser.id}`;

      // 3. P2 #1 & P2 #2: Rate-limited `users.info` (HTTP 429 with `Retry-After`) waits for the
      //    server cooldown (exceeding the 5ms local backoff) AND is NOT dropped when the external
      //    queue fills up while the retry timer is pending!
      const origUserInfo = made.api.userInfo.bind(made.api);
      const origConvInfo = made.api.conversationInfo.bind(made.api);
      let releaseBlocker!: () => void;
      const blockerGate = new Promise<void>((r) => {
        releaseBlocker = r;
      });
      let rateLimitOnce = true;
      let retryAttemptAt = 0;
      const firstAttemptStart = Date.now();
      made.api.userInfo = async (id: string) => {
        if (id === uMember && rateLimitOnce) {
          rateLimitOnce = false;
          throw new SlackApiError("users.info", "rate_limited", "rate_limited", 429, "rate limited", 0.08);
        }
        if (id === uMember) retryAttemptAt = Date.now();
        return origUserInfo(id);
      };
      made.api.conversationInfo = async (ch: string) => {
        if (ch === "CBLOCKER") {
          await blockerGate;
        }
        return origConvInfo(ch);
      };
      try {
        const rateLimitedReply = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "Ev_l28_retry_after_and_full_queue",
          event: {
            type: "message",
            channel: pubCh,
            user: uMember,
            text: "Reply survived 429 Retry-After and full queue",
            ts: "1700028009.000100",
            thread_ts: pubPostTs,
          },
        });
        expect(
          (
            await hub.app.request(`${APP_ORIGIN}/slack/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...isoSlack.sign(rateLimitedReply) },
              body: rateLimitedReply,
            })
          ).status,
        ).toBe(200);
        // Immediately saturate the external queue while the retry timer is waiting!
        for (let i = 0; i < SLACK_QUEUE_WAITING + 2; i++) {
          const filler = isoSlack.linkShared({
            channel: "CBLOCKER",
            user: uOwner,
            urls: [`${APP_ORIGIN}/i/${pubItem.id}`],
            eventId: `Ev_l28_fill_${i}`,
          });
          await hub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(filler) },
            body: filler,
          });
        }
        // Let the 80ms Retry-After timer fire while the external queue is completely full, then release blockers.
        await new Promise((r) => setTimeout(r, 120));
        releaseBlocker();
        await events.idle();

        expect(retryAttemptAt - firstAttemptStart).toBeGreaterThanOrEqual(70);
        const imported = await t.handle.sql<Array<{ body: string }>>`
          SELECT body FROM comments WHERE item_id = ${pubItem.id} AND body LIKE '%survived 429 Retry-After%'
        `;
        expect(imported).toHaveLength(1);
      } finally {
        made.api.userInfo = origUserInfo;
        made.api.conversationInfo = origConvInfo;
      }

      // 4. Loop 29 P1 #2: Account verified ONLY by a retired OIDC issuer (`https://retired-idp.example.test`)
      //    MUST be rejected on binding enrollment, audience checks (both joined and workspace-wide),
      //    AND inbound Slack comment replies once the active issuer is `https://idp.l28.example.test`!
      const retiredEmail = email("l29-retired-idp");
      const { user: retiredUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://retired-idp.example.test",
        subject: "sub-l29-retired",
        email: retiredEmail,
        displayName: "Retired IdP User",
      });
      const uRetired = isoSlack.addUser(retiredEmail, { real_name: "Retired IdP User" });
      await expect(
        bindSlackUser(t.db, {
          orgId: org.id,
          userId: retiredUser.id,
          slackTeamId: isoSlack.teamId,
          slackUserId: uRetired,
          actorUserId: ownerUser.id,
          requireOidcVerified: true,
          expectedOidcIssuer: "https://idp.l28.example.test",
        }),
      ).rejects.toThrow(/OIDC sign-in/);
      // Simulate a binding created BEFORE the IdP migration (bound under retired IdP):
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: retiredUser.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uRetired,
        actorUserId: ownerUser.id,
        requireOidcVerified: true,
        expectedOidcIssuer: "https://retired-idp.example.test",
      });
      // Audience check (joined AND non-joined workspace member) MUST mark `retiredUser` unverified!
      const retiredAud = await checkItemAudience(t.db, {
        orgId: org.id,
        itemId: pubItem.id,
        slackMembers: {
          slackTeamId: isoSlack.teamId,
          requireBinding: true,
          expectedOidcIssuer: "https://idp.l28.example.test",
          members: [{ slackUserId: uOwner, email: ownerEmail }],
          workspaceMembers: [{ slackUserId: uRetired, email: retiredEmail }],
        },
      });
      expect(retiredAud.found && retiredAud.unverifiedMember).toBe(true);
      // Inbound Slack reply from `retiredUser` MUST be denied with `oidc_unverified`!
      const retiredReplyPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l29_retired_idp_reply",
        event: {
          type: "message",
          channel: pubCh,
          user: uRetired,
          text: "Retired IdP user should be blocked",
          ts: "1700029001.000100",
          thread_ts: pubPostTs,
        },
      });
      expect(
        (
          await hub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(retiredReplyPayload) },
            body: retiredReplyPayload,
          })
        ).status,
      ).toBe(200);
      await events.idle();
      expect(
        await t.handle
          .sql`SELECT id FROM comments WHERE item_id = ${pubItem.id} AND body LIKE '%Retired IdP user%'`,
      ).toHaveLength(0);
      isoSlack.users.delete(uRetired);

      // 5. Loop 29 P2 #6: Malformed `users.list` response (missing `members` array) at the real
      //    SlackWebClient HTTP adapter boundary MUST fail closed (`audience_unknown`) for public channels!
      const { createServer } = await import("node:http");
      const badListServer = createServer((req, res) => {
        if (req.url?.includes("users.list")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true })); // malformed: no `members` array!
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => badListServer.listen(0, "127.0.0.1", r));
      const badPort = (badListServer.address() as { port: number }).port;
      try {
        const badClient = slackFromEnv({
          SLACK_BOT_TOKEN: "xoxb-test-bad-list",
          SLACK_SIGNING_SECRET: isoSlack.signingSecret,
          SLACK_API_URL: `http://127.0.0.1:${badPort}/api`,
        });
        await expect(badClient.api.listUsers()).rejects.toThrow(/malformed members/);
      } finally {
        await new Promise<void>((r) => badListServer.close(() => r()));
      }

      // 6. Loop 29 P2 #7 & #8 + Loop 30 P2 #12: `Retry-After: 300` (> 120s) preserves the FULL
      //    300_000 ms deadline AND holding the 4 running workers proves ALL 104 acknowledged replies
      //    (4 running + 100 waiting) reserve retry timers and import 104 distinct comments!
      const scheduledTimers: Array<{ fn: () => void; delayMs: number }> = [];
      let failBurst = true;
      let holdWorkers = true;
      let heldCount = 0;
      let releaseWorkers!: () => void;
      const allWorkersHeld = new Promise<void>((r) => {
        // resolved when all SLACK_QUEUE_RUNNING workers enter userInfo
        releaseWorkers = r;
      });
      let unblockWorkers!: () => void;
      const workersGate = new Promise<void>((r) => {
        unblockWorkers = r;
      });
      const burstApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "userInfo") {
            return async (id: string) => {
              if (holdWorkers) {
                heldCount++;
                if (heldCount === SLACK_QUEUE_RUNNING) releaseWorkers();
                await workersGate;
              }
              if (failBurst) {
                throw new SlackApiError(
                  "users.info",
                  "rate_limited",
                  "rate_limited",
                  429,
                  "rate limited",
                  300,
                );
              }
              return target.userInfo(id);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const totalCapacity = SLACK_QUEUE_RUNNING + SLACK_QUEUE_WAITING;
      let resolveAllTimers!: () => void;
      const allTimersScheduled = new Promise<void>((r) => {
        resolveAllTimers = r;
      });
      let burstNow = Date.now();
      const burstEvents = createSlackEvents({
        config,
        db: t.db,
        api: burstApi,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
        ingestRetryDelaysMs: [10],
        now: () => burstNow,
        scheduleTimer: (fn, delayMs) => {
          scheduledTimers.push({ fn, delayMs });
          if (scheduledTimers.length === totalCapacity) resolveAllTimers();
        },
      });
      const burstHub = makeHub(t.db, { ...env, ORG_NAME: config.orgName }, { slackEvents: burstEvents });
      // Enqueue first SLACK_QUEUE_RUNNING events and wait until all 4 workers are held inside userInfo:
      let accepted200 = 0;
      const sendBurstEvent = async (i: number) => {
        const p = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: `Ev_l29_burst_${i}`,
          event: {
            type: "message",
            channel: pubCh,
            user: uMember,
            text: `Burst reply ${i}`,
            ts: `1700029100.${String(i).padStart(6, "0")}`,
            thread_ts: pubPostTs,
          },
        });
        return burstHub.app.request(`${APP_ORIGIN}/slack/events`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...isoSlack.sign(p) },
          body: p,
        });
      };
      for (let i = 0; i < SLACK_QUEUE_RUNNING; i++) {
        const r = await sendBurstEvent(i);
        if (r.status === 200) accepted200++;
      }
      await allWorkersHeld;
      // Now fill the remaining SLACK_QUEUE_WAITING (100) slots while the 4 workers are held:
      for (let i = SLACK_QUEUE_RUNNING; i < totalCapacity; i++) {
        const r = await sendBurstEvent(i);
        if (r.status === 200) accepted200++;
      }
      expect(accepted200).toBe(totalCapacity);
      // A 105th event while at full capacity MUST return 503 (queue ceiling intact):
      expect((await sendBurstEvent(totalCapacity)).status).toBe(503);
      // Release all held workers into the simulated 429 burst and await the exact 104th timer:
      holdWorkers = false;
      unblockWorkers();
      await allTimersScheduled;
      // Every single acknowledged reply (all 104) MUST reserve a retry timer with the full 300_000 ms cooldown!
      expect(scheduledTimers).toHaveLength(totalCapacity);
      expect(scheduledTimers.every((tItem) => tItem.delayMs === 300_000)).toBe(true);
      // Loop 34 P2 #3: Now that all 4 workers are idle (`running === 0`, `waiting === 0`) and the
      // 104 replies are parked on delayed timers, fresh webhook delivery (both a new reply AND an
      // unrelated unfurl) MUST be accepted with HTTP 200 instead of receiving 503!
      const freshUnfurlPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l34_unfurl_during_cooldown",
        event: {
          type: "link_shared",
          channel: pubCh,
          user: uMember,
          message_ts: "1700029199.000001",
          links: [{ url: `${APP_ORIGIN}/i/${pubItem.id}` }],
        },
      });
      expect(
        (
          await burstHub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(freshUnfurlPayload) },
            body: freshUnfurlPayload,
          })
        ).status,
      ).toBe(200);
      expect((await sendBurstEvent(totalCapacity + 1)).status).toBe(200);
      // Because `MAX_SCHEDULED_RETRIES` intentionally bounds in-memory timers to `totalCapacity`,
      // this 105th reply hits 429, persists `attempts = 1` + `next_attempt_at` in Postgres, and
      // releases its lease for the durable recovery sweep instead of growing in-memory timers.
      const overflowTs = `1700029100.${String(totalCapacity + 1).padStart(6, "0")}`;
      for (let tries = 0; tries < 200; tries++) {
        const [row] = await t.handle.sql<Array<{ attempts: number; lease_id: string | null }>>`
          SELECT attempts, lease_id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND channel_id = ${pubCh} AND message_ts = ${overflowTs}
        `;
        if (row && row.attempts >= 1 && row.lease_id === null) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      // Advance virtual clock past the persisted 300_000 ms Retry-After cooldown, then fire all
      // scheduled timers, run the durable recovery sweep for the timer-cap overflow row, and
      // assert ALL 104 original + 1 fresh distinct comments were imported!
      failBurst = false;
      burstNow += 300_000;
      for (const tItem of scheduledTimers.splice(0)) tItem.fn();
      await burstEvents.idle();
      expect(await burstEvents.resumePendingReplies()).toBe(1);
      await burstEvents.idle();
      const importedBurstRows = await t.handle.sql<Array<{ body: string }>>`
        SELECT body FROM comments
        WHERE item_id = ${pubItem.id} AND body LIKE 'Burst reply %'
      `;
      expect(importedBurstRows).toHaveLength(totalCapacity + 1);
      const distinctBurstBodies = new Set(importedBurstRows.map((r) => r.body));
      expect(distinctBurstBodies.size).toBe(totalCapacity + 1);

      // 7. Loop 30 P1 #2: Valid first `conversations.members` page followed by a malformed second
      //    page MUST keep a private-channel unfurl strictly RESTRICTED (`audience_unknown`)!
      const privItem = (
        await publishItem(
          coreDeps,
          { kind: "user", userId: ownerUser.id },
          {
            kind: "html",
            title: "Private Malformed Page Secret",
            dataClass: "working",
            bytes: new TextEncoder().encode("<p>private secret</p>"),
            mediaType: "text/html",
          },
        )
      ).item;
      const privLink = `${APP_ORIGIN}/i/${privItem.id}`;
      const recordedUnfurls: Array<Record<string, unknown>> = [];
      let badMemberServerPort = 0;
      const badMemberServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const method = req.url?.replace(/^\/api\//, "") ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        if (method === "conversations.info") {
          res.end(
            JSON.stringify({
              ok: true,
              channel: { id: "C_PRIV_MAL", is_private: true, num_members: 2 },
            }),
          );
          return;
        }
        if (method === "conversations.members") {
          const cur = params.get("cursor") ?? "";
          if (!cur) {
            res.end(
              JSON.stringify({
                ok: true,
                members: [uOwner],
                response_metadata: { next_cursor: "page_2" },
              }),
            );
          } else {
            // Malformed page 2: non-string member entry!
            res.end(JSON.stringify({ ok: true, members: [12345] }));
          }
          return;
        }
        if (method === "chat.unfurl") {
          recordedUnfurls.push(JSON.parse(params.get("unfurls") ?? "{}") as Record<string, unknown>);
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (method === "auth.test") {
          res.end(JSON.stringify({ ok: true, user_id: isoSlack.botId }));
          return;
        }
        res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
      });
      await new Promise<void>((r) => badMemberServer.listen(0, "127.0.0.1", r));
      badMemberServerPort = (badMemberServer.address() as { port: number }).port;
      try {
        const malClient = new SlackWebClient({
          token: "xoxb-test-mal-members",
          baseUrl: `http://127.0.0.1:${badMemberServerPort}/api`,
        });
        const malEvents = createSlackEvents({
          config,
          db: t.db,
          api: malClient,
          verifier: made.verifier,
          log: { log: () => {}, warn: () => {}, error: () => {} },
        });
        const malHub = makeHub(t.db, { ...env, ORG_NAME: config.orgName }, { slackEvents: malEvents });
        const malPayload = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "Ev_l30_mal_members",
          event: {
            type: "link_shared",
            channel: "C_PRIV_MAL",
            user: uOwner,
            message_ts: "1700030001.000100",
            links: [{ url: privLink }],
          },
        });
        expect(
          (
            await malHub.app.request(`${APP_ORIGIN}/slack/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...isoSlack.sign(malPayload) },
              body: malPayload,
            })
          ).status,
        ).toBe(200);
        await malEvents.idle();
        expect(recordedUnfurls).toHaveLength(1);
        expect(recordedUnfurls[0]?.[privLink]).toEqual(RESTRICTED_UNFURL);
        const [malAudit] = await t.handle.sql<Array<{ outcome: string; reason: string }>>`
          SELECT outcome, reason FROM audit_events
          WHERE item_id = ${privItem.id} AND action = 'slack.unfurl'
          ORDER BY id DESC LIMIT 1
        `;
        expect(malAudit).toEqual({ outcome: "denied", reason: "audience_unknown" });
      } finally {
        await new Promise<void>((r) => badMemberServer.close(() => r()));
      }

      // 8. Loop 30 P2 #6: Public-channel card decision where `users.list` returns a terminal empty
      //    sweep (`complete: true`, `users: []`) while `users.info` confirms an active joined full
      //    member MUST fail closed (`audience_unknown`, restricted card)!
      const emptySweepUnfurls: Array<Record<string, unknown>> = [];
      const pubLink = `${APP_ORIGIN}/i/${pubItem.id}`;
      const emptySweepApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "listUsers") {
            return async () => ({ users: [], complete: true });
          }
          if (prop === "unfurl") {
            return async (_target: unknown, unfurls: Record<string, unknown>) => {
              emptySweepUnfurls.push(unfurls);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const emptySweepEvents = createSlackEvents({
        config,
        db: t.db,
        api: emptySweepApi,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      const emptySweepHub = makeHub(
        t.db,
        { ...env, ORG_NAME: config.orgName },
        { slackEvents: emptySweepEvents },
      );
      const emptySweepPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l30_empty_sweep_contradiction",
        event: {
          type: "link_shared",
          channel: pubCh,
          user: uOwner,
          message_ts: "1700030002.000100",
          links: [{ url: pubLink }],
        },
      });
      expect(
        (
          await emptySweepHub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(emptySweepPayload) },
            body: emptySweepPayload,
          })
        ).status,
      ).toBe(200);
      await emptySweepEvents.idle();
      expect(emptySweepUnfurls).toHaveLength(1);
      expect(emptySweepUnfurls[0]?.[pubLink]).toEqual(RESTRICTED_UNFURL);
      const [emptySweepAudit] = await t.handle.sql<Array<{ outcome: string; reason: string }>>`
        SELECT outcome, reason FROM audit_events
        WHERE item_id = ${pubItem.id} AND action = 'slack.unfurl'
        ORDER BY id DESC LIMIT 1
      `;
      expect(emptySweepAudit).toEqual({ outcome: "denied", reason: "audience_unknown" });

      // 9. Loop 30 P2 #7: Shared `SlackWebClient` method cooldown prevents a second inbound reply
      //    from issuing another `users.info` HTTP call during an active 429 cooldown window!
      let cooldownClockMs = 1_000_000;
      let userInfoHttpCalls = 0;
      let return429 = true;
      const cooldownServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const method = req.url?.replace(/^\/api\//, "") ?? "";
        if (method === "auth.test") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, user_id: isoSlack.botId }));
          return;
        }
        if (method === "users.info") {
          userInfoHttpCalls++;
          if (return429) {
            res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "300" });
            res.end(JSON.stringify({ ok: false, error: "ratelimited" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              user: {
                id: uMember,
                team_id: isoSlack.teamId,
                deleted: false,
                is_bot: false,
                is_restricted: false,
                is_ultra_restricted: false,
                is_stranger: false,
                profile: { email: memberEmail, real_name: "Member", display_name: "Member" },
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((r) => cooldownServer.listen(0, "127.0.0.1", r));
      const cooldownPort = (cooldownServer.address() as { port: number }).port;
      try {
        const sharedClient = new SlackWebClient({
          token: "xoxb-test-cooldown",
          baseUrl: `http://127.0.0.1:${cooldownPort}/api`,
          now: () => cooldownClockMs,
        });
        const cooldownTimers: Array<{ fn: () => void; delayMs: number }> = [];
        const cooldownEvents = createSlackEvents({
          config,
          db: t.db,
          api: sharedClient,
          verifier: made.verifier,
          now: () => cooldownClockMs,
          log: { log: () => {}, warn: () => {}, error: () => {} },
          ingestRetryDelaysMs: [10],
          scheduleTimer: (fn, delayMs) => {
            cooldownTimers.push({ fn, delayMs });
          },
        });
        const cooldownHub = makeHub(
          t.db,
          { ...env, ORG_NAME: config.orgName },
          { slackEvents: cooldownEvents },
        );
        const sendCooldownReply = async (n: number) => {
          const p = JSON.stringify({
            type: "event_callback",
            team_id: isoSlack.teamId,
            event_id: `Ev_l30_cooldown_${n}`,
            event: {
              type: "message",
              channel: pubCh,
              user: uMember,
              text: `Cooldown reply ${n}`,
              ts: `1700030200.00000${n}`,
              thread_ts: pubPostTs,
            },
          });
          return cooldownHub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(p) },
            body: p,
          });
        };
        // First reply hits HTTP 429 and sets the 300s `users.info` cooldown:
        expect((await sendCooldownReply(1)).status).toBe(200);
        for (let w = 0; w < 50 && cooldownTimers.length < 1; w++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(userInfoHttpCalls).toBe(1);
        expect(cooldownTimers).toHaveLength(1);
        expect(cooldownTimers[0]?.delayMs).toBe(300_000);
        // Advance clock by 50s (250s remaining): second reply MUST NOT issue an HTTP call!
        cooldownClockMs += 50_000;
        expect((await sendCooldownReply(2)).status).toBe(200);
        for (let w = 0; w < 50 && cooldownTimers.length < 2; w++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(userInfoHttpCalls).toBe(1);
        expect(cooldownTimers).toHaveLength(2);
        expect(cooldownTimers[1]?.delayMs).toBe(250_000);
        // Advance clock past cooldown expiry, allow HTTP 200, fire both timers -> both replies import!
        cooldownClockMs += 250_001;
        return429 = false;
        for (const tm of cooldownTimers.splice(0)) tm.fn();
        await cooldownEvents.idle();
        const cdRows = await t.handle.sql<Array<{ body: string }>>`
          SELECT body FROM comments
          WHERE item_id = ${pubItem.id} AND body IN ('Cooldown reply 1', 'Cooldown reply 2')
        `;
        expect(cdRows.map((r) => r.body).sort()).toEqual(["Cooldown reply 1", "Cooldown reply 2"]);
      } finally {
        await new Promise<void>((r) => cooldownServer.close(() => r()));
      }

      // 10. Loop 30 P2 #8: Transient DB failures during `ingestReply` (both pre-commit and
      //     uncertain-commit after the comment transaction already committed) MUST route through
      //     the bounded ingest retry path and deduplicate cleanly without dropping or duplicating!
      const dbTimers: Array<{ fn: () => void; delayMs: number }> = [];
      let failWorkerClaimOnce = false;
      let failAfterCommitOnce = false;
      const flakyIngestDb = new Proxy(t.db, {
        get(target, prop, receiver) {
          if (prop === "transaction" && failWorkerClaimOnce) {
            return async (cb: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
              (
                target.transaction as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...a: unknown[]
                ) => Promise<unknown>
              )(
                async (tx) => {
                  const wrappedTx = new Proxy(tx as object, {
                    get(txTarget, txProp, txRecv) {
                      if (txProp === "update" && failWorkerClaimOnce) {
                        failWorkerClaimOnce = false;
                        return () => {
                          throw new Error("ECONNRESET transient db claim failure");
                        };
                      }
                      const tv = Reflect.get(txTarget, txProp, txRecv);
                      return typeof tv === "function" ? tv.bind(txTarget) : tv;
                    },
                  });
                  return cb(wrappedTx);
                },
                ...rest,
              );
          }
          if (prop === "transaction" && failAfterCommitOnce) {
            return async (...args: unknown[]) => {
              // Skip `enqueueSlackInboundReply` (`tracked`) and `claimSlackInboundReply` (`bodyText`),
              // and fail ONLY after `ingestSlackThreadReply`'s comment transaction commits!
              const res = await (target.transaction as (...a: unknown[]) => Promise<unknown>)(...args);
              if (res && typeof res === "object" && ("tracked" in res || "bodyText" in res)) {
                return res;
              }
              failAfterCommitOnce = false;
              throw new Error("ECONNRESET uncertain commit outcome");
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let dbRetryNow = Date.now();
      const dbRetryEvents = createSlackEvents({
        config,
        db: flakyIngestDb,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
        ingestRetryDelaysMs: [25],
        now: () => dbRetryNow,
        scheduleTimer: (fn, delayMs) => {
          dbTimers.push({ fn, delayMs });
        },
      });
      const dbRetryHub = makeHub(t.db, { ...env, ORG_NAME: config.orgName }, { slackEvents: dbRetryEvents });
      // Case A: Pre-commit transient DB failure after webhook persists + returns 200 -> schedules retry -> imports on retry!
      failWorkerClaimOnce = true;
      const preCommitPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l30_db_precommit",
        event: {
          type: "message",
          channel: pubCh,
          user: uMember,
          text: "Recovered after pre-commit DB glitch",
          ts: "1700030301.000100",
          thread_ts: pubPostTs,
        },
      });
      expect(
        (
          await dbRetryHub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(preCommitPayload) },
            body: preCommitPayload,
          })
        ).status,
      ).toBe(200);
      for (let w = 0; w < 50 && dbTimers.length < 1; w++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(dbTimers).toHaveLength(1);
      for (const tm of dbTimers.splice(0)) {
        dbRetryNow += tm.delayMs;
        tm.fn();
      }
      await dbRetryEvents.idle();
      expect(
        await t.handle.sql`
          SELECT id FROM comments
          WHERE item_id = ${pubItem.id} AND body = 'Recovered after pre-commit DB glitch'
        `,
      ).toHaveLength(1);

      // Case B: Uncertain-commit transient failure -> schedules retry -> deduplicates cleanly (exact 1 row)!
      failAfterCommitOnce = true;
      const uncertainPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l30_db_uncertain",
        event: {
          type: "message",
          channel: pubCh,
          user: uMember,
          text: "Deduped after uncertain commit",
          ts: "1700030302.000100",
          thread_ts: pubPostTs,
        },
      });
      expect(
        (
          await dbRetryHub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(uncertainPayload) },
            body: uncertainPayload,
          })
        ).status,
      ).toBe(200);
      for (let w = 0; w < 50 && dbTimers.length < 1; w++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(dbTimers).toHaveLength(1);
      for (const tm of dbTimers.splice(0)) {
        dbRetryNow += tm.delayMs;
        tm.fn();
      }
      await dbRetryEvents.idle();
      expect(
        await t.handle.sql`
          SELECT id FROM comments
          WHERE item_id = ${pubItem.id} AND body = 'Deduped after uncertain commit'
        `,
      ).toHaveLength(1);

      // 11. Loop 31 P1 #2: Private channel whose `conversations.info` reports `num_members: 2`
      //     while `conversations.members` returns a structurally valid terminal roster of only 1
      //     member (`[uOwner]`, omitting an unaccounted-for reader) MUST stay RESTRICTED (`audience_unknown`)!
      const shortRosterUnfurls: Array<Record<string, unknown>> = [];
      const shortRosterApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "conversationInfo") {
            return async (channel: string) => ({
              id: channel,
              shared: false,
              numMembers: 2,
              isIm: false,
              isMpim: false,
              isPublic: false,
            });
          }
          if (prop === "conversationMembers") {
            return async () => ({ members: [uOwner], complete: true });
          }
          if (prop === "unfurl") {
            return async (_target: unknown, unfurls: Record<string, unknown>) => {
              shortRosterUnfurls.push(unfurls);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const shortRosterEvents = createSlackEvents({
        config,
        db: t.db,
        api: shortRosterApi,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      const shortRosterHub = makeHub(
        t.db,
        { ...env, ORG_NAME: config.orgName },
        { slackEvents: shortRosterEvents },
      );
      const shortRosterPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l31_short_private_roster",
        event: {
          type: "link_shared",
          channel: "C_PRIV_SHORT",
          user: uOwner,
          message_ts: "1700031001.000100",
          links: [{ url: privLink }],
        },
      });
      expect(
        (
          await shortRosterHub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(shortRosterPayload) },
            body: shortRosterPayload,
          })
        ).status,
      ).toBe(200);
      await shortRosterEvents.idle();
      expect(shortRosterUnfurls).toHaveLength(1);
      expect(shortRosterUnfurls[0]?.[privLink]).toEqual(RESTRICTED_UNFURL);
      const [shortRosterAudit] = await t.handle.sql<Array<{ outcome: string; reason: string }>>`
        SELECT outcome, reason FROM audit_events
        WHERE item_id = ${privItem.id} AND action = 'slack.unfurl'
        ORDER BY id DESC LIMIT 1
      `;
      expect(shortRosterAudit).toEqual({ outcome: "denied", reason: "audience_unknown" });

      // 12. Loop 32 P2 #7: Process restart between HTTP 200 acknowledgement + 429 cooldown and
      //     retry MUST recover the persisted reply from `slack_inbound_queue` and import EXACTLY 1 comment!
      let restartClockMs = 5_000_000;
      let restart429 = true;
      const restartApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "userInfo") {
            return async (id: string) => {
              if (restart429) {
                throw new SlackApiError(
                  "users.info",
                  "rate_limited",
                  "ratelimited",
                  429,
                  "rate limited",
                  300,
                );
              }
              return target.userInfo(id);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const proc1Timers: Array<{ fn: () => void; delayMs: number }> = [];
      let proc1Scheduled!: () => void;
      const proc1TimerReady = new Promise<void>((r) => {
        proc1Scheduled = r;
      });
      const proc1Events = createSlackEvents({
        config,
        db: t.db,
        api: restartApi,
        verifier: made.verifier,
        now: () => restartClockMs,
        log: { log: () => {}, warn: () => {}, error: () => {} },
        ingestRetryDelaysMs: [10],
        scheduleTimer: (fn, delayMs) => {
          proc1Timers.push({ fn, delayMs });
          proc1Scheduled();
        },
      });
      const proc1Hub = makeHub(t.db, { ...env, ORG_NAME: config.orgName }, { slackEvents: proc1Events });
      const restartPayload = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "Ev_l32_restart_recovery",
        event: {
          type: "message",
          channel: pubCh,
          user: uMember,
          text: "Survived restart during 429 cooldown",
          ts: "1700032001.000100",
          thread_ts: pubPostTs,
        },
      });
      expect(
        (
          await proc1Hub.app.request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(restartPayload) },
            body: restartPayload,
          })
        ).status,
      ).toBe(200);
      await proc1TimerReady;
      expect(proc1Timers).toHaveLength(1);
      expect(proc1Timers[0]?.delayMs).toBe(300_000);
      // Simulate process restart: stop proc1 WITHOUT ever firing its in-memory timer!
      proc1Events.stop();
      const pendingBeforeRestart = await t.handle.sql<Array<{ attempts: number }>>`
        SELECT attempts FROM slack_inbound_queue
        WHERE org_id = ${org.id} AND message_ts = '1700032001.000100'
      `;
      expect(pendingBeforeRestart).toHaveLength(1);
      expect(pendingBeforeRestart[0]?.attempts).toBe(1);
      // Boot fresh process after the 300s cooldown expires:
      restartClockMs += 300_001;
      restart429 = false;
      const proc2Events = createSlackEvents({
        config,
        db: t.db,
        api: restartApi,
        verifier: made.verifier,
        now: () => restartClockMs,
        log: { log: () => {}, warn: () => {}, error: () => {} },
        ingestRetryDelaysMs: [10],
      });
      const resumedCount = await proc2Events.resumePendingReplies();
      expect(resumedCount).toBe(1);
      await proc2Events.idle();
      expect(
        await t.handle.sql`
          SELECT id FROM comments
          WHERE item_id = ${pubItem.id} AND body = 'Survived restart during 429 cooldown'
        `,
      ).toHaveLength(1);
      expect(
        await t.handle.sql`
          SELECT id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND message_ts = '1700032001.000100'
        `,
      ).toHaveLength(0);

      // 13. Loop 32 P1 #2: Concurrent admin revocation winning the `oidc-signin:<org>` lock MUST
      //     abort both pending `PUT /api/org/slack-bindings` and `DELETE /api/org/slack-bindings/:userId`
      //     and leave `slack_user_bindings` completely unchanged!
      const raceAdminEmail = email("l32-bind-admin");
      const { user: raceAdmin } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.l28.example.test",
        subject: "sub-l32-race-admin",
        email: raceAdminEmail,
        displayName: "Race Admin",
      });
      const raceTargetEmail = email("l32-bind-target");
      const { user: raceTarget } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.l28.example.test",
        subject: "sub-l32-race-target",
        email: raceTargetEmail,
        displayName: "Race Target",
      });
      const raceSessionSecret = "l32-slack-bind-race-session-secret-32chars!";
      const raceAppHub = makeHub(
        t.db,
        {
          ...env,
          ORG_NAME: config.orgName,
          ADMIN_EMAILS: raceAdminEmail,
          SESSION_SECRET: raceSessionSecret,
        },
        {
          slackEvents: events,
          oidcSecrets: { sessionSecret: raceSessionSecret },
        },
      );
      const raceAdminCookie = `${sessionCookieName(raceAppHub.config)}=${signSessionCookie(
        raceSessionSecret,
        {
          userId: raceAdmin.id,
          orgId: org.id,
          email: raceAdmin.email,
          iss: "https://idp.l28.example.test",
          gen: raceAdmin.sessionGeneration,
        },
      )}`;
      // Hold `oidc-signin:<org>` in tx1, launch PUT `/api/org/slack-bindings`, confirm it blocks on
      // the advisory lock, then revoke `raceAdmin` inside tx1 and commit!
      let lockHolderPidReady!: (pid: number) => void;
      const lockHolderPidPromise = new Promise<number>((r) => {
        lockHolderPidReady = r;
      });
      let releaseRevokeTx!: () => void;
      const allowRevokeCommit = new Promise<void>((r) => {
        releaseRevokeTx = r;
      });
      const adminRevokeTx = t.handle.sql.begin(async (sqlTx) => {
        const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${org.id}`}::text, 0))`;
        lockHolderPidReady(pidRow?.pid ?? -1);
        await allowRevokeCommit;
        await sqlTx`
          UPDATE users
          SET signed_in_at = NULL, session_generation = session_generation + 1
          WHERE id = ${raceAdmin.id}
        `;
      });
      const revokePid = await lockHolderPidPromise;
      const pendingBindReq = raceAppHub.app.request(`${APP_ORIGIN}/api/org/slack-bindings`, {
        method: "PUT",
        headers: {
          Cookie: raceAdminCookie,
          Origin: APP_ORIGIN,
          "X-Hub-Request": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_id: raceTarget.id, slack_user_id: "U99L32RACE" }),
      });
      let bindBlocked = false;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${revokePid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'
        `;
        if (waiters.length > 0) {
          bindBlocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      releaseRevokeTx();
      await adminRevokeTx;
      expect(bindBlocked).toBe(true);
      const bindRaceRes = await pendingBindReq;
      expect(bindRaceRes.status).toBe(403);
      expect(
        await t.handle.sql`
          SELECT user_id FROM slack_user_bindings
          WHERE org_id = ${org.id} AND user_id = ${raceTarget.id}
        `,
      ).toHaveLength(0);

      // Same race check for `DELETE /api/org/slack-bindings/:userId` on an existing binding:
      const { user: raceAdmin2 } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.l28.example.test",
        subject: "sub-l32-race-admin",
        email: raceAdminEmail,
        displayName: "Race Admin",
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: raceTarget.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: "U99L32KEEP",
        actorUserId: raceAdmin2.id,
        requireOidcVerified: true,
        expectedOidcIssuer: "https://idp.l28.example.test",
      });
      const raceAdminCookie2 = `${sessionCookieName(raceAppHub.config)}=${signSessionCookie(
        raceSessionSecret,
        {
          userId: raceAdmin2.id,
          orgId: org.id,
          email: raceAdmin2.email,
          iss: "https://idp.l28.example.test",
          gen: raceAdmin2.sessionGeneration,
        },
      )}`;
      let lockHolderPidReady2!: (pid: number) => void;
      const lockHolderPidPromise2 = new Promise<number>((r) => {
        lockHolderPidReady2 = r;
      });
      let releaseRevokeTx2!: () => void;
      const allowRevokeCommit2 = new Promise<void>((r) => {
        releaseRevokeTx2 = r;
      });
      const adminRevokeTx2 = t.handle.sql.begin(async (sqlTx) => {
        const [pidRow] = await sqlTx<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
        await sqlTx`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${org.id}`}::text, 0))`;
        lockHolderPidReady2(pidRow?.pid ?? -1);
        await allowRevokeCommit2;
        await sqlTx`
          UPDATE users
          SET signed_in_at = NULL, session_generation = session_generation + 1
          WHERE id = ${raceAdmin2.id}
        `;
      });
      const revokePid2 = await lockHolderPidPromise2;
      const pendingUnbindReq = raceAppHub.app.request(
        `${APP_ORIGIN}/api/org/slack-bindings/${raceTarget.id}`,
        {
          method: "DELETE",
          headers: {
            Cookie: raceAdminCookie2,
            Origin: APP_ORIGIN,
            "X-Hub-Request": "1",
          },
        },
      );
      let unbindBlocked = false;
      for (let i = 0; i < 200; i++) {
        const waiters = await t.handle.sql<Array<{ pid: number }>>`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${revokePid2} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'
        `;
        if (waiters.length > 0) {
          unbindBlocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      releaseRevokeTx2();
      await adminRevokeTx2;
      expect(unbindBlocked).toBe(true);
      const unbindRaceRes = await pendingUnbindReq;
      expect(unbindRaceRes.status).toBe(403);
      const [keptBinding] = await t.handle.sql<Array<{ slack_user_id: string | null }>>`
        SELECT slack_user_id FROM slack_user_bindings
        WHERE org_id = ${org.id} AND user_id = ${raceTarget.id}
      `;
      expect(keptBinding?.slack_user_id).toBe("U99L32KEEP");
    } finally {
      await isoSlack.stop();
    }
  });

  it("Loop 33: durable Slack queue survives outages past retry budget, respects persisted next_attempt_at & exact lease ownership, and purges pending text on manual delete & retention purge with consumer stopped", async () => {
    const isoSlack = await new FakeSlack().start();
    try {
      const env = {
        ...baseEnv({
          AUTH_MODE: "dev",
          ALLOWED_EMAIL_DOMAINS: "nutrient.io",
          ORG_NAME: "Loop 33 Slack Org",
        }),
        ...isoSlack.env(),
      };
      const config = loadConfig(env);
      const made = slackFromEnv(env);
      if (!made) throw new Error("expected slack config");
      const org = await ensureOrg(t.db, { name: config.orgName });
      const { user: owner } = await signInUser(t.db, {
        orgId: org.id,
        email: "owner-l33@nutrient.io",
        displayName: "Owner L33",
      });
      const uOwner = isoSlack.addUser("owner-l33@nutrient.io");
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: owner.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uOwner,
        actorUserId: owner.id,
      });
      const blobs = new MemoryBlobStore();
      const coreDeps = { db: t.db, blobs };
      const pub1 = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Outage survival doc",
          bytes: new TextEncoder().encode("<p>Outage survival</p>"),
          mediaType: "text/html",
        },
      );
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pub1.item.id,
        channelId: "CL330001",
        messageTs: "1700003300.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });

      // 1. Loop 33 P1 #4: Fail `users.info` MORE times (4 failures) than `ingestRetryDelaysMs`
      //    length (2 entries: [5, 10]), then recover — durable row MUST NOT be deleted on budget
      //    exhaustion and MUST produce exactly 1 Hub comment after recovery!
      let remainingFailures = 4;
      const outageApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "userInfo") {
            return async (userId: string) => {
              if (remainingFailures > 0) {
                remainingFailures--;
                throw new SlackApiError("users.info", "unavailable", null, 503, "simulated 503");
              }
              return target.userInfo(userId);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const outageHandler = createSlackEvents({
        config,
        db: t.db,
        api: outageApi,
        verifier: made.verifier,
        ingestRetryDelaysMs: [5, 10],
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        const payload = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL33Outage1",
          event: {
            type: "message",
            channel: "CL330001",
            user: uOwner,
            ts: "1700003300.000200",
            thread_ts: "1700003300.000100",
            text: "Survived a prolonged outage past retry budget",
          },
        });
        const res = await outageHandler.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(payload) },
            body: payload,
          }),
        );
        expect(res.status).toBe(200);
        await outageHandler.idle();
        expect(remainingFailures).toBe(0);
        const threads = await listThreads(coreDeps, { kind: "user", userId: owner.id }, pub1.item.id);
        expect(threads.entries[0]?.comments.map((c) => c.body)).toEqual([
          "Survived a prolonged outage past retry budget",
        ]);
        expect(await countPendingSlackInboundReplies(t.db, org.id)).toBe(0);
      } finally {
        outageHandler.stop();
      }

      // 2. Loop 33 P2 #7: Atomic claim MUST enforce `next_attempt_at <= now`, reschedule/complete
      //    MUST require exact `lease_id` ownership, and worker MUST use DB `claimed.attempts`!
      const t0 = new Date("2026-12-07T10:00:00.000Z");
      const enq = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL330001",
        threadTs: "1700003300.000100",
        messageTs: "1700003300.000300",
        slackUserId: uOwner,
        bodyText: "Respect Retry-After across workers",
        eventId: "EvL33WorkerRace",
        now: t0,
      });
      expect(enq.inserted).toBe(true);
      expect(enq.id).toBeTruthy();
      const rowId = enq.id as string;
      const workerAClaim = await claimSlackInboundReply(t.db, {
        id: rowId,
        leaseId: "lease-worker-a",
        now: t0,
      });
      expect(workerAClaim?.attempts).toBe(0);
      // Stale worker with wrong leaseId MUST NOT reschedule or delete worker A's leased row:
      expect(
        await rescheduleSlackInboundReply(t.db, {
          id: rowId,
          leaseId: "lease-wrong",
          attempts: 99,
          nextAttemptAt: t0,
        }),
      ).toBe(false);
      expect(await completeSlackInboundReply(t.db, rowId, "lease-wrong")).toBe(false);
      // Worker A receives 429 (`Retry-After: 30s`) and reschedules with attempts = 1:
      const retryAt = new Date(t0.getTime() + 30_000);
      expect(
        await rescheduleSlackInboundReply(t.db, {
          id: rowId,
          leaseId: "lease-worker-a",
          attempts: 1,
          nextAttemptAt: retryAt,
          lastError: "rate_limited",
        }),
      ).toBe(true);
      // Even though `lease_id` is now NULL, a stale caller passing its old `leaseId` MUST fail!
      expect(await completeSlackInboundReply(t.db, rowId, "lease-worker-a")).toBe(false);
      // Worker B's stale timer firing 1s later (before `retryAt`) MUST NOT claim the row:
      expect(
        await claimSlackInboundReply(t.db, {
          id: rowId,
          leaseId: "lease-worker-b",
          now: new Date(t0.getTime() + 1_000),
        }),
      ).toBeNull();
      // Once `retryAt` arrives, Worker B claims the row and sees authoritative DB `attempts === 1`:
      const workerBClaim = await claimSlackInboundReply(t.db, {
        id: rowId,
        leaseId: "lease-worker-b",
        now: retryAt,
      });
      expect(workerBClaim?.attempts).toBe(1);
      expect(await completeSlackInboundReply(t.db, rowId, "lease-worker-b")).toBe(true);

      // 3. Loop 33 P2 #8: Pending Slack reply text MUST be purged on BOTH manual `deleteItem`
      //    AND automated `sweepExpiredRetentionItems` even with the Slack consumer completely
      //    stopped, AND enqueuing a reply for an already-deleted item MUST NOT store body text!
      const pubManual = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Manual delete queue purge doc",
          bytes: new TextEncoder().encode("<p>Manual delete</p>"),
          mediaType: "text/html",
        },
      );
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubManual.item.id,
        channelId: "CL330002",
        messageTs: "1700003301.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const queuedManual = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        channelId: "CL330002",
        threadTs: "1700003301.000100",
        messageTs: "1700003301.000200",
        slackUserId: uOwner,
        bodyText: "CONFIDENTIAL_MANUAL_DELETE_SECRET",
      });
      expect(queuedManual.inserted).toBe(true);
      expect(queuedManual.itemId).toBe(pubManual.item.id);
      await deleteItem(coreDeps, { kind: "user", userId: owner.id }, pubManual.item.id);
      const manualLeftovers = await t.handle.sql<Array<{ body_text: string }>>`
        SELECT body_text FROM slack_inbound_queue WHERE org_id = ${org.id} AND item_id = ${pubManual.item.id}
      `;
      expect(manualLeftovers).toEqual([]);
      // Late Slack event arriving AFTER deletion MUST NOT persist reply text:
      const postDeleteEnqueue = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL330002",
        threadTs: "1700003301.000100",
        messageTs: "1700003301.000300",
        slackUserId: uOwner,
        bodyText: "LATE_DELETED_ITEM_REPLY",
      });
      expect(postDeleteEnqueue.tracked).toBe(false);
      expect(postDeleteEnqueue.inserted).toBe(false);

      // 4. Loop 34 P2 #2: Reassigning a Slack member ID from User A to User B between reply
      //    acceptance and replay (with BOTH users eligible commenters!) MUST NOT attribute A's
      //    queued reply to B!
      const { user: userA } = await signInUser(t.db, {
        orgId: org.id,
        email: "rebind-a@nutrient.io",
        displayName: "User A",
      });
      const { user: userB } = await signInUser(t.db, {
        orgId: org.id,
        email: "rebind-b@nutrient.io",
        displayName: "User B",
      });
      const uRebind = isoSlack.addUser("rebind-a@nutrient.io");
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: userA.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uRebind,
        actorUserId: owner.id,
      });
      const pubRebind = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Rebind attribution doc",
          bytes: new TextEncoder().encode("<p>Rebind doc</p>"),
          mediaType: "text/html",
        },
      );
      await setGrant(coreDeps, { kind: "user", userId: owner.id }, pubRebind.item.id, {
        principalType: "user",
        principalId: userA.id,
        role: "commenter",
      });
      await setGrant(coreDeps, { kind: "user", userId: owner.id }, pubRebind.item.id, {
        principalType: "user",
        principalId: userB.id,
        role: "commenter",
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubRebind.item.id,
        channelId: "CL340001",
        messageTs: "1700003400.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      // Queue reply while U_REBIND is bound to User A (simulating outage before replay):
      const enqRebind = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL340001",
        threadTs: "1700003400.000100",
        messageTs: "1700003400.000200",
        slackUserId: uRebind,
        bodyText: "Reply written by User A before reassignment",
      });
      expect(enqRebind.inserted).toBe(true);
      expect(enqRebind.acceptedBindingMode).toBe("bound");
      expect(enqRebind.acceptedUserId).toBe(userA.id);
      // During the outage, admin unbinds User A and binds the same Slack ID to User B:
      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: userA.id,
        slackTeamId: isoSlack.teamId,
        actorUserId: owner.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uRebind,
        actorUserId: owner.id,
      });
      const rebindHandler = createSlackEvents({
        config,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await rebindHandler.resumePendingReplies();
        await rebindHandler.idle();
      } finally {
        rebindHandler.stop();
      }
      const rebindThreads = await listThreads(
        coreDeps,
        { kind: "user", userId: owner.id },
        pubRebind.item.id,
      );
      expect(rebindThreads.entries).toEqual([]);
      const rebindAudits = await t.handle.sql<
        Array<{ reason: string | null; actor_user_id: string | null; detail: Record<string, unknown> | null }>
      >`
        SELECT reason, actor_user_id, detail FROM audit_events
        WHERE org_id = ${org.id} AND item_id = ${pubRebind.item.id} AND action = 'slack.ingest'
      `;
      const bindingAudit = rebindAudits.find((a) => a.reason === "slack_binding_changed");
      expect(bindingAudit).toBeDefined();
      // Loop 35 P2 #5: Denial audit names acceptance-time actor (User A), NOT replacement User B!
      expect(bindingAudit?.actor_user_id).toBe(userA.id);
      expect(bindingAudit?.detail?.observed_user_id).toBe(userB.id);

      // Loop 35 P1 #5: Redelivering the IDENTICAL Slack event to a second fresh handler (empty
      // process-local `seen` cache) MUST hit the durable receipt and NEVER re-snapshot under User B!
      const secondReplicaHandler = createSlackEvents({
        config,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        const redeliveryPayload = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL35RedeliverAfterRebind",
          event: {
            type: "message",
            channel: "CL340001",
            user: uRebind,
            ts: "1700003400.000200",
            thread_ts: "1700003400.000100",
            text: "Reply written by User A before reassignment",
          },
        });
        expect(
          (
            await secondReplicaHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(redeliveryPayload) },
                body: redeliveryPayload,
              }),
            )
          ).status,
        ).toBe(200);
        await secondReplicaHandler.idle();
      } finally {
        secondReplicaHandler.stop();
      }
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubRebind.item.id)).entries,
      ).toEqual([]);
      expect(await countPendingSlackInboundReplies(t.db, org.id)).toBe(0);

      // Loop 35 P2 #5 (unbound -> B) + Loop 37 P2 #5:
      // In fallback mode (`requireBinding: false`), an unbound sender with NO Hub account is
      // immediately denied at acceptance with a body-free receipt (0 queued rows!), while an
      // `ingestSlackThreadReply` replay with `acceptedBindingMode: "unbound", expectedBoundUserId: null`
      // after binding to `userB` still records `actor_user_id: null` and `observed_user_id: userB.id`.
      const uUnboundToB = isoSlack.addUser("l35-unbound-to-b@nutrient.io", {
        real_name: "Unbound Then Bound B",
      });
      const enqUnboundUnknown = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL340001",
        threadTs: "1700003400.000100",
        messageTs: "1700003400.000301",
        slackUserId: uUnboundToB,
        bodyText: "SENSITIVE_UNKNOWN_FALLBACK_MUST_NOT_QUEUE",
        requireBinding: false,
        acceptedFallbackEmail: "l35-unbound-to-b@nutrient.io",
      });
      expect(enqUnboundUnknown.inserted).toBe(false);
      expect(enqUnboundUnknown.tracked).toBe(false);
      expect(
        await t.handle.sql`
          SELECT id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND channel_id = 'CL340001' AND message_ts = '1700003400.000301'
        `,
      ).toHaveLength(0);

      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        actorUserId: owner.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uUnboundToB,
        actorUserId: owner.id,
      });
      const directUnboundToB = await ingestSlackThreadReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL340001",
        threadTs: "1700003400.000100",
        messageTs: "1700003400.000300",
        slackUserId: uUnboundToB,
        authorEmail: "l35-unbound-to-b@nutrient.io",
        body: "Reply sent while unbound",
        acceptedBindingMode: "unbound",
        expectedBoundUserId: null,
        requireSlackBinding: false,
      });
      expect(directUnboundToB).toEqual({ status: "ignored", reason: "slack_binding_changed" });
      const unboundToBAudits = await t.handle.sql<
        Array<{ reason: string | null; actor_user_id: string | null; detail: Record<string, unknown> | null }>
      >`
        SELECT reason, actor_user_id, detail FROM audit_events
        WHERE org_id = ${org.id}
          AND item_id = ${pubRebind.item.id}
          AND action = 'slack.ingest'
          AND detail->>'slack_ts' = '1700003400.000300'
      `;
      expect(unboundToBAudits).toHaveLength(1);
      expect(unboundToBAudits[0]?.reason).toBe("slack_binding_changed");
      expect(unboundToBAudits[0]?.actor_user_id).toBeNull();
      expect(unboundToBAudits[0]?.detail?.observed_user_id).toBe(userB.id);

      // 5. Loop 34 P2 #4 + Loop 35 P2 #6: Drizzle-wrapped `cause.code = '22P02'` MUST fail BEFORE
      //    commit (rolling back Postgres -> 0 comments!), drop the poisoned row, and log `pg_22P02`
      //    without query parameters; `42703` MUST roll back (0 comments before retry) and succeed
      //    ONLY after the retry fires (1 comment after retry)!
      const pubErr = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "SQLSTATE classification doc",
          bytes: new TextEncoder().encode("<p>sqlstate</p>"),
          mediaType: "text/html",
        },
      );
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubErr.item.id,
        channelId: "CL340004",
        messageTs: "1700003404.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const errLogs: string[] = [];
      let injectDrizzleErr: { code: string } | null = null;
      const errRetryTimers: Array<{ fn: () => void; delayMs: number }> = [];
      let errClockNow = Date.now();
      const drizzleWrappedDb = new Proxy(t.db, {
        get(target, prop, receiver) {
          if (prop === "transaction" && injectDrizzleErr) {
            return async (cb: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
              return (
                target.transaction as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...a: unknown[]
                ) => Promise<unknown>
              )(
                async (tx) => {
                  const res = await cb(tx);
                  // Skip `enqueueSlackInboundReply` (`tracked`) and `claimSlackInboundReply` (`bodyText`),
                  // and throw INSIDE `ingestSlackThreadReply`'s transaction callback BEFORE commit!
                  if (res && typeof res === "object" && ("tracked" in res || "bodyText" in res)) return res;
                  const code = injectDrizzleErr?.code;
                  injectDrizzleErr = null;
                  if (code) {
                    throw new Error(
                      "Failed query: insert into comments ... params: SECRET_REPLY_PARAM_DO_NOT_LOG",
                      { cause: { code } },
                    );
                  }
                  return res;
                },
                ...rest,
              );
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const clsHandler = createSlackEvents({
        config,
        db: drizzleWrappedDb,
        api: made.api,
        verifier: made.verifier,
        ingestRetryDelaysMs: [25],
        now: () => errClockNow,
        scheduleTimer: (fn, delayMs) => {
          errRetryTimers.push({ fn, delayMs });
        },
        log: {
          log: (m) => errLogs.push(m),
          warn: (m) => errLogs.push(m),
          error: (m) => errLogs.push(m),
        },
      });
      try {
        // (5a) Drizzle-wrapped 22P02 -> rolls back before commit (0 comments!), dropped immediately,
        //      log contains pg_22P02 and NEVER query params:
        injectDrizzleErr = { code: "22P02" };
        const p22 = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL34Err22P02",
          event: {
            type: "message",
            channel: "CL340004",
            user: uOwner,
            ts: "1700003404.000500",
            thread_ts: "1700003404.000100",
            text: "Poisoned 22P02 message",
          },
        });
        expect(
          (
            await clsHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(p22) },
                body: p22,
              }),
            )
          ).status,
        ).toBe(200);
        await clsHandler.idle();
        expect(await countPendingSlackInboundReplies(t.db, org.id)).toBe(0);
        expect(errRetryTimers).toHaveLength(0);
        expect(
          (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubErr.item.id)).entries,
        ).toEqual([]);
        expect(errLogs.some((l) => l.includes("pg_22P02"))).toBe(true);
        expect(errLogs.some((l) => l.includes("SECRET_REPLY_PARAM_DO_NOT_LOG"))).toBe(false);

        // (5b) Drizzle-wrapped 42703 (rolling-deploy schema mismatch) -> rolls back before commit
        //      (0 comments while waiting for retry!), then imports exact 1 comment ONLY after retry!
        injectDrizzleErr = { code: "42703" };
        const p42 = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL34Err42703",
          event: {
            type: "message",
            channel: "CL340004",
            user: uOwner,
            ts: "1700003404.000600",
            thread_ts: "1700003404.000100",
            text: "Recovered after 42703 rolling migration",
          },
        });
        expect(
          (
            await clsHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(p42) },
                body: p42,
              }),
            )
          ).status,
        ).toBe(200);
        for (let w = 0; w < 50 && errRetryTimers.length < 1; w++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(errRetryTimers).toHaveLength(1);
        // BEFORE retry fires, 0 comments MUST exist (proving rollback occurred before commit!):
        expect(
          (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubErr.item.id)).entries,
        ).toEqual([]);
        expect(await countPendingSlackInboundReplies(t.db, org.id)).toBe(1);
        for (const tm of errRetryTimers.splice(0)) {
          errClockNow += tm.delayMs;
          tm.fn();
        }
        await clsHandler.idle();
        const threadsAfter42 = await listThreads(
          coreDeps,
          { kind: "user", userId: owner.id },
          pubErr.item.id,
        );
        expect(threadsAfter42.entries).toHaveLength(1);
        expect(threadsAfter42.entries[0]?.comments.map((c) => c.body)).toEqual([
          "Recovered after 42703 rolling migration",
        ]);
      } finally {
        clsHandler.stop();
      }

      // 6. Loop 34 P2 #1 + Loop 35 P1 #6: Populated 0044 -> 0045 migration upgrade test:
      //    Surviving 0044 live rows MUST be backfilled with `item_id` AND stamped `legacy_unverified`;
      //    rebind + replay MUST quarantine/deny them (`slack_attribution_unverified`, actor=null, 0
      //    comments, durable receipt), deleted-item rows MUST be purged during migration, and
      //    deleting a second surviving live item MUST purge its upgraded queue row!
      const pubUpgradeLive = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Upgrade 0044 live item",
          bytes: new TextEncoder().encode("<p>live</p>"),
          mediaType: "text/html",
        },
      );
      const pubUpgradeLive2 = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Upgrade 0044 live item 2",
          bytes: new TextEncoder().encode("<p>live2</p>"),
          mediaType: "text/html",
        },
      );
      const pubUpgradeDeleted = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Upgrade 0044 deleted item",
          bytes: new TextEncoder().encode("<p>deleted</p>"),
          mediaType: "text/html",
        },
      );
      await setGrant(coreDeps, { kind: "user", userId: owner.id }, pubUpgradeLive.item.id, {
        principalType: "user",
        principalId: userB.id,
        role: "commenter",
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubUpgradeLive.item.id,
        channelId: "CL340002",
        messageTs: "1700003402.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubUpgradeLive2.item.id,
        channelId: "CL340005",
        messageTs: "1700003405.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubUpgradeDeleted.item.id,
        channelId: "CL340003",
        messageTs: "1700003403.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      await deleteItem(coreDeps, { kind: "user", userId: owner.id }, pubUpgradeDeleted.item.id);
      const uLegacy = isoSlack.addUser("l35-legacy-0044@example.test", { real_name: "Legacy 0044" });
      await t.handle.sql`
        INSERT INTO "slack_inbound_queue" (id, org_id, item_id, channel_id, thread_ts, message_ts, slack_user_id, body_text, accepted_binding_mode)
        VALUES
          ('00000000-0000-4000-8000-000000000044', ${org.id}, ${pubUpgradeLive.item.id}, 'CL340002', '1700003402.000100', '1700003402.000200', ${uLegacy}, 'PRE_0045_LIVE_REPLY', 'legacy_unverified'),
          ('00000000-0000-4000-8000-000000000046', ${org.id}, ${pubUpgradeLive2.item.id}, 'CL340005', '1700003405.000100', '1700003405.000200', ${uOwner}, 'PRE_0045_DELETE_ME', 'legacy_unverified')
      `;
      const afterUpgradeRows = await t.handle.sql<
        Array<{ item_id: string; body_text: string; accepted_binding_mode: string }>
      >`
        SELECT item_id, body_text, accepted_binding_mode
        FROM slack_inbound_queue
        WHERE org_id = ${org.id}
        ORDER BY message_ts ASC
      `;
      expect(afterUpgradeRows).toEqual([
        {
          item_id: pubUpgradeLive.item.id,
          body_text: "PRE_0045_LIVE_REPLY",
          accepted_binding_mode: "legacy_unverified",
        },
        {
          item_id: pubUpgradeLive2.item.id,
          body_text: "PRE_0045_DELETE_ME",
          accepted_binding_mode: "legacy_unverified",
        },
      ]);
      // Deleting the second live item while consumer is stopped MUST purge its backfilled 0044 row:
      await deleteItem(coreDeps, { kind: "user", userId: owner.id }, pubUpgradeLive2.item.id);
      // Now bind `uLegacy` to eligible commenter `userB` AFTER upgrade and replay `PRE_0045_LIVE_REPLY`:
      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        actorUserId: owner.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uLegacy,
        actorUserId: owner.id,
      });
      const legacyReplayHandler = createSlackEvents({
        config,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await legacyReplayHandler.resumePendingReplies();
        await legacyReplayHandler.idle();
      } finally {
        legacyReplayHandler.stop();
      }
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubUpgradeLive.item.id)).entries,
      ).toEqual([]);
      expect(await countPendingSlackInboundReplies(t.db, org.id)).toBe(0);
      const legacyAudits = await t.handle.sql<Array<{ reason: string | null; actor_user_id: string | null }>>`
        SELECT reason, actor_user_id FROM audit_events
        WHERE org_id = ${org.id} AND item_id = ${pubUpgradeLive.item.id} AND action = 'slack.ingest'
      `;
      expect(legacyAudits).toEqual([{ reason: "slack_attribution_unverified", actor_user_id: null }]);
      const legacyReceipts = await t.handle.sql<Array<{ reason: string }>>`
        SELECT reason FROM slack_inbound_receipts
        WHERE org_id = ${org.id} AND channel_id = 'CL340002' AND message_ts = '1700003402.000200'
      `;
      expect(legacyReceipts).toEqual([{ reason: "slack_attribution_unverified" }]);

      // 7. Loop 35 P1 #7: Fresh unbound Slack reply in email-fallback mode (`AUTH_MODE=dev`) MUST
      //    pin the fallback Hub identity at acceptance, reject profile-email change during cooldown
      //    between two eligible commenters (Alice -> Bob), and return 503 if `users.info` fails at acceptance!
      const fbConfig = loadConfig(
        baseEnv({
          AUTH_MODE: "dev",
          ORG_NAME: "Loop 35 Fallback Org",
          ALLOWED_EMAIL_DOMAINS: "example.test",
          SLACK_TEAM_ID: isoSlack.teamId,
          SLACK_BOT_TOKEN: "xoxb-l35-fb",
          SLACK_SIGNING_SECRET: isoSlack.signingSecret,
          SLACK_API_URL: isoSlack.url,
        }),
      );
      const fbOrg = await ensureOrg(t.db, { name: fbConfig.orgName });
      const { user: fbOwner } = await signInUser(t.db, {
        orgId: fbOrg.id,
        email: "l35-fb-owner@example.test",
        displayName: "FB Owner",
      });
      const { user: fbAlice } = await signInUser(t.db, {
        orgId: fbOrg.id,
        email: "l35-fb-alice@example.test",
        displayName: "FB Alice",
      });
      const { user: fbBob } = await signInUser(t.db, {
        orgId: fbOrg.id,
        email: "l35-fb-bob@example.test",
        displayName: "FB Bob",
      });
      const pubFb = await publishItem(
        coreDeps,
        { kind: "user", userId: fbOwner.id },
        {
          kind: "html",
          title: "Loop 35 Unbound Fallback Doc",
          bytes: new TextEncoder().encode("<p>fb</p>"),
          mediaType: "text/html",
        },
      );
      for (const u of [fbAlice, fbBob]) {
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFb.item.id, {
          principalType: "user",
          principalId: u.id,
          role: "commenter",
        });
      }
      await recordSlackPost(t.db, {
        orgId: fbOrg.id,
        itemId: pubFb.item.id,
        channelId: "CL350001",
        messageTs: "1700003501.000100",
        postedByUserId: fbOwner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const uUnboundFb = isoSlack.addUser(fbAlice.email, {
        real_name: "Unbound Alice",
        updated: 1_700_003_400,
      });
      // (7a) Loop 57 P2 #6: If `users.info` fails (429) at acceptance for an unbound user in
      //      email-fallback mode, webhook MUST durably persist the reply BEFORE returning HTTP 200
      //      (never dropping the reply after Slack's finite retry window). When the background
      //      worker recovers:
      //      - with temporally valid `user.updated <= message_ts` -> reply IS attributed to Alice;
      //      - with `user.updated > message_ts` (profile modified after message) -> denied with
      //        body-free terminal receipt (`unverified_user`) and 0 comments!
      let failAcceptOnce = true;
      const deferredTimers: Array<{ fn: () => void; delayMs: number }> = [];
      let deferredNow = Date.now();
      const failAcceptApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "userInfo") {
            return async (id: string, opts?: unknown) => {
              if (failAcceptOnce) {
                throw new SlackApiError(
                  "users.info",
                  "rate_limited",
                  "rate_limited",
                  429,
                  "rate limited",
                  60,
                );
              }
              return target.userInfo(id, opts as never);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const failAcceptHandler = createSlackEvents({
        config: fbConfig,
        db: t.db,
        api: failAcceptApi,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
        now: () => deferredNow,
        scheduleTimer: (fn, delayMs) => {
          const id = setTimeout(() => {}, 60_000);
          deferredTimers.push({ fn, delayMs });
          return id;
        },
      });
      const pubFbDeferred = await publishItem(
        coreDeps,
        { kind: "user", userId: fbOwner.id },
        {
          kind: "html",
          title: "Loop 57 Deferred Fallback Doc",
          bytes: new TextEncoder().encode("<p>fb-deferred</p>"),
          mediaType: "text/html",
        },
      );
      for (const u of [fbAlice, fbBob]) {
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: u.id,
          role: "commenter",
        });
      }
      await recordSlackPost(t.db, {
        orgId: fbOrg.id,
        itemId: pubFbDeferred.item.id,
        channelId: "CL350002",
        messageTs: "1700003501.000105",
        postedByUserId: fbOwner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      try {
        const pValidDeferred = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL57FbValid",
          event: {
            type: "message",
            channel: "CL350002",
            user: uUnboundFb,
            ts: "1700003501.000150",
            thread_ts: "1700003501.000105",
            text: "Deferred fallback reply with valid profile timestamp",
          },
        });
        const validDeferredRes = await failAcceptHandler.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(pValidDeferred) },
            body: pValidDeferred,
          }),
        );
        expect(validDeferredRes.status).toBe(200);
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(1);
        // Outage clears -> advance clock past 60s retry-after and run deferred worker:
        failAcceptOnce = false;
        deferredNow += 61_000;
        for (const timer of deferredTimers.splice(0)) timer.fn();
        await failAcceptHandler.idle();
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(0);
        const threadsAfterValid = await listThreads(
          coreDeps,
          { kind: "user", userId: fbOwner.id },
          pubFbDeferred.item.id,
        );
        expect(
          threadsAfterValid.entries.some((e) =>
            e.comments.some((c) => c.body === "Deferred fallback reply with valid profile timestamp"),
          ),
        ).toBe(true);

        // Now repeat with `user.updated > message_ts` (profile changed during outage -> MUST deny!):
        failAcceptOnce = true;
        const pStaleProfile = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL57FbStaleProfile",
          event: {
            type: "message",
            channel: "CL350002",
            user: uUnboundFb,
            ts: "1700003501.000160",
            thread_ts: "1700003501.000105",
            text: "Deferred fallback reply after mid-outage profile mutation",
          },
        });
        const staleProfileRes = await failAcceptHandler.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(pStaleProfile) },
            body: pStaleProfile,
          }),
        );
        expect(staleProfileRes.status).toBe(200);
        // Simulate Slack profile mutation (`updated > 1700003501`) during the outage:
        const mutUser = isoSlack.users.get(uUnboundFb);
        if (mutUser) mutUser.updated = 1_700_003_550;
        failAcceptOnce = false;
        deferredNow += 61_000;
        for (const timer of deferredTimers.splice(0)) timer.fn();
        await failAcceptHandler.idle();
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(0);
        const threadsAfterStale = await listThreads(
          coreDeps,
          { kind: "user", userId: fbOwner.id },
          pubFbDeferred.item.id,
        );
        expect(
          threadsAfterStale.entries.some((e) =>
            e.comments.some((c) => c.body === "Deferred fallback reply after mid-outage profile mutation"),
          ),
        ).toBe(false);
        const staleReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000160'
        `;
        expect(staleReceipts[0]?.reason).toBe("unverified_user");

        // Loop 58 P2 #2: Same-second equality (`user.updated === floor(message_ts)`) MUST ALSO be
        // denied with a body-free `unverified_user` receipt because Slack's whole-second `updated`
        // cannot prove the email predated the message within that second!
        failAcceptOnce = true;
        const pSameSec = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL58FbSameSec",
          event: {
            type: "message",
            channel: "CL350002",
            user: uUnboundFb,
            ts: "1700003501.000170",
            thread_ts: "1700003501.000105",
            text: "Deferred fallback reply with same-second profile update",
          },
        });
        expect(
          (
            await failAcceptHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pSameSec) },
                body: pSameSec,
              }),
            )
          ).status,
        ).toBe(200);
        if (mutUser) mutUser.updated = 1_700_003_501; // exact same whole second as 1700003501.000170!
        failAcceptOnce = false;
        deferredNow += 61_000;
        for (const timer of deferredTimers.splice(0)) timer.fn();
        await failAcceptHandler.idle();
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(0);
        const sameSecReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000170'
        `;
        expect(sameSecReceipts[0]?.reason).toBe("unverified_user");
        // Restore profile timestamp for subsequent subtests:
        if (mutUser) mutUser.updated = 1_700_003_400;

        // Loop 58 P2 #3a: Unbound `viewer` deferred during `users.info` outage and promoted to
        // `commenter` BEFORE retry MUST be denied with body-free `insufficient_role`!
        const { user: fbViewer } = await signInUser(t.db, {
          orgId: fbOrg.id,
          email: "fb-viewer-l58@example.test",
          displayName: "FB Viewer L58",
        });
        const uFbViewer = isoSlack.addUser(fbViewer.email);
        const fbViewerObj = isoSlack.users.get(uFbViewer);
        if (fbViewerObj) fbViewerObj.updated = 1_700_003_400;
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: fbViewer.id,
          role: "viewer",
        });
        failAcceptOnce = true;
        const pViewerDeferred = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL58FbViewerPromo",
          event: {
            type: "message",
            channel: "CL350002",
            user: uFbViewer,
            ts: "1700003501.000180",
            thread_ts: "1700003501.000105",
            text: "Viewer reply sent before promotion during outage",
          },
        });
        expect(
          (
            await failAcceptHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pViewerDeferred) },
                body: pViewerDeferred,
              }),
            )
          ).status,
        ).toBe(200);
        // Promote viewer to commenter AFTER deferral, BEFORE retry:
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: fbViewer.id,
          role: "commenter",
        });
        failAcceptOnce = false;
        deferredNow += 61_000;
        for (const timer of deferredTimers.splice(0)) timer.fn();
        await failAcceptHandler.idle();
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(0);
        const viewerPromoReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000180'
        `;
        expect(viewerPromoReceipts[0]?.reason).toBe("insufficient_role");

        // Loop 58 P2 #3b: If a Slack binding is created while `users.info` is in flight, the
        // second admission call (`deferFallbackIdentity: true`) MUST reject with body-free
        // `slack_binding_changed` instead of upgrading the reply to `bound`!
        const { user: fbLateBound } = await signInUser(t.db, {
          orgId: fbOrg.id,
          email: "fb-latebound-l58@example.test",
          displayName: "FB LateBound L58",
        });
        const uFbLateBound = isoSlack.addUser(fbLateBound.email);
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: fbLateBound.id,
          role: "commenter",
        });
        // First admission sees unbound -> returns `needsFallbackIdentity: true`:
        const firstCheck = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000190",
          slackUserId: uFbLateBound,
          bodyText: "Reply racing late binding",
          requireBinding: false,
        });
        expect(firstCheck.needsFallbackIdentity).toBe(true);
        // Binding is created while `users.info` is in flight:
        await bindSlackUser(t.db, {
          orgId: fbOrg.id,
          userId: fbLateBound.id,
          slackTeamId: isoSlack.teamId,
          slackUserId: uFbLateBound,
          actorUserId: fbOwner.id,
        });
        // Second admission call (`deferFallbackIdentity: true`) MUST reject (`slack_binding_changed`):
        const secondCheck = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000190",
          slackUserId: uFbLateBound,
          bodyText: "Reply racing late binding",
          requireBinding: false,
          deferFallbackIdentity: true,
        });
        expect(secondCheck.inserted).toBe(false);
        expect(secondCheck.tracked).toBe(false);
        const lateBindReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000190'
        `;
        expect(lateBindReceipts[0]?.reason).toBe("slack_binding_changed");

        // Loop 59 P1 #2: Webhook retry to Replica B while Replica A's `users.info` is held after
        // observing unbound MUST honor the persisted `pending_unbound` sentinel and reject a late
        // binding created mid-lookup with `slack_binding_changed` (NEVER admitting as `bound`)!
        const fbRetryRaceUser = await signInUser(t.db, {
          orgId: fbOrg.id,
          email: "fb-retry-race-l59@example.test",
          displayName: "FB RetryRace L59",
        });
        const uFbRetryRace = isoSlack.addUser(fbRetryRaceUser.user.email, { updated: 1_700_003_400 });
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: fbRetryRaceUser.user.id,
          role: "commenter",
        });
        // Replica A first admission sees unbound -> writes body-free `pending_unbound` sentinel:
        const replicaAFirst = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000195",
          slackUserId: uFbRetryRace,
          bodyText: "Reply retried to replica B after late bind",
          requireBinding: false,
        });
        expect(replicaAFirst.needsFallbackIdentity).toBe(true);
        // Bind the Slack sender while Replica A's `users.info` is still in flight:
        await bindSlackUser(t.db, {
          orgId: fbOrg.id,
          userId: fbRetryRaceUser.user.id,
          slackTeamId: isoSlack.teamId,
          slackUserId: uFbRetryRace,
          actorUserId: fbOwner.id,
        });
        // Slack redelivers the same event to Replica B (fresh first-pass admission WITHOUT
        // `deferFallbackIdentity`) -> MUST reject with `slack_binding_changed`, NOT admit as `bound`!
        const replicaBRetry = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000195",
          slackUserId: uFbRetryRace,
          bodyText: "Reply retried to replica B after late bind",
          requireBinding: false,
        });
        expect(replicaBRetry.inserted).toBe(false);
        expect(replicaBRetry.tracked).toBe(false);
        expect(replicaBRetry.needsFallbackIdentity).toBe(false);
        // Replica A's continuation also sees the terminal `slack_binding_changed` receipt:
        const replicaACont = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000195",
          slackUserId: uFbRetryRace,
          bodyText: "Reply retried to replica B after late bind",
          requireBinding: false,
          acceptedFallbackEmail: fbRetryRaceUser.user.email,
        });
        expect(replicaACont.inserted).toBe(false);
        expect(replicaACont.tracked).toBe(false);
        const retryRaceReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000195'
        `;
        expect(retryRaceReceipts[0]?.reason).toBe("slack_binding_changed");
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(0);

        // Loop 59 P2 #1: Successful first `users.info` lookup with `user.updated >= floor(message_ts)`
        // MUST reject BEFORE pinning `acceptedFallbackEmail` and record body-free `unverified_user`!
        failAcceptOnce = false;
        if (mutUser) mutUser.updated = 1_700_003_502; // newer than 1700003501.000198!
        const pDirectNewerProfile = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL59DirectNewerProfile",
          event: {
            type: "message",
            channel: "CL350002",
            user: uUnboundFb,
            ts: "1700003501.000198",
            thread_ts: "1700003501.000105",
            text: "Old reply delivered after profile email changed",
          },
        });
        expect(
          (
            await failAcceptHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pDirectNewerProfile) },
                body: pDirectNewerProfile,
              }),
            )
          ).status,
        ).toBe(200);
        await failAcceptHandler.idle();
        expect(await countPendingSlackInboundReplies(t.db, fbOrg.id)).toBe(0);
        const directNewerReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000198'
        `;
        expect(directNewerReceipts[0]?.reason).toBe("unverified_user");
        if (mutUser) mutUser.updated = 1_700_003_400;

        // Loop 59 P2 #2: On an org-wide commenter item (BOTH org link AND explicit org grant),
        // when EVERY Hub user in the org already has a Slack binding (no eligible fallback author),
        // deferred fallback admission MUST deny immediately WITHOUT storing `body_text`!
        const allBoundOrg = await ensureOrg(t.db, { name: "Loop 59 All-Bound Org" });
        const { user: abOwner } = await signInUser(t.db, {
          orgId: allBoundOrg.id,
          email: "ab-owner-l59@example.test",
          displayName: "AllBound Owner",
        });
        const uAbOwner = isoSlack.addUser(abOwner.email);
        await bindSlackUser(t.db, {
          orgId: allBoundOrg.id,
          userId: abOwner.id,
          slackTeamId: isoSlack.teamId,
          slackUserId: uAbOwner,
          actorUserId: abOwner.id,
        });
        const uAbUnboundSender = isoSlack.addUser("unmatched-l59@example.test");
        // (a) Org link `organisation: "commenter"`:
        const pubAbLink = await publishItem(
          coreDeps,
          { kind: "user", userId: abOwner.id },
          {
            kind: "html",
            title: "L59 All-Bound Org Link",
            bytes: new TextEncoder().encode("<p>ab-link</p>"),
            mediaType: "text/html",
          },
        );
        await updateSharing(coreDeps, { kind: "user", userId: abOwner.id }, pubAbLink.item.id, {
          organisation: "commenter",
        });
        await recordSlackPost(t.db, {
          orgId: allBoundOrg.id,
          itemId: pubAbLink.item.id,
          channelId: "CL59AB01",
          messageTs: "1700005901.000100",
          postedByUserId: abOwner.id,
          postedByAgentId: null,
          notifiedThrough: 0,
        });
        const abLinkDef = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB01",
          threadTs: "1700005901.000100",
          messageTs: "1700005901.000200",
          slackUserId: uAbUnboundSender,
          bodyText: "Must not store body when all org users are bound (org link)",
          requireBinding: false,
          deferFallbackIdentity: true,
        });
        expect(abLinkDef.inserted).toBe(false);
        expect(abLinkDef.tracked).toBe(false);
        expect(await countPendingSlackInboundReplies(t.db, allBoundOrg.id)).toBe(0);
        // (b) Explicit org grant `principalType: "org", role: "commenter"`:
        const pubAbGrant = await publishItem(
          coreDeps,
          { kind: "user", userId: abOwner.id },
          {
            kind: "html",
            title: "L59 All-Bound Org Grant",
            bytes: new TextEncoder().encode("<p>ab-grant</p>"),
            mediaType: "text/html",
          },
        );
        await setGrant(coreDeps, { kind: "user", userId: abOwner.id }, pubAbGrant.item.id, {
          principalType: "org",
          principalId: allBoundOrg.id,
          role: "commenter",
        });
        await recordSlackPost(t.db, {
          orgId: allBoundOrg.id,
          itemId: pubAbGrant.item.id,
          channelId: "CL59AB02",
          messageTs: "1700005902.000100",
          postedByUserId: abOwner.id,
          postedByAgentId: null,
          notifiedThrough: 0,
        });
        const abGrantDef = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB02",
          threadTs: "1700005902.000100",
          messageTs: "1700005902.000200",
          slackUserId: uAbUnboundSender,
          bodyText: "Must not store body when all org users are bound (org grant)",
          requireBinding: false,
          deferFallbackIdentity: true,
        });
        expect(abGrantDef.inserted).toBe(false);
        expect(abGrantDef.tracked).toBe(false);
        expect(await countPendingSlackInboundReplies(t.db, allBoundOrg.id)).toBe(0);

        // Loop 60 P2 #2: A grant promoted DURING the first `users.info` lookup MUST NOT authorize
        // an older reply on EITHER the successful continuation OR the deferred continuation!
        const { user: midLookupViewer } = await signInUser(t.db, {
          orgId: fbOrg.id,
          email: "mid-lookup-viewer-l60@example.test",
          displayName: "MidLookup Viewer L60",
        });
        const uMidLookupViewer = isoSlack.addUser(midLookupViewer.email, { updated: 1_700_003_400 });
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: midLookupViewer.id,
          role: "viewer",
        });
        // (a) First observation while viewer -> records `pending_unbound` snapshot (excluding viewer):
        const midFirstA = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000205",
          slackUserId: uMidLookupViewer,
          bodyText: "Viewer promoted during users.info (successful continuation)",
          requireBinding: false,
          isEmailAllowed: (e) => e.endsWith("@example.test"),
        });
        expect(midFirstA.needsFallbackIdentity).toBe(true);
        const midFirstB = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000206",
          slackUserId: uMidLookupViewer,
          bodyText: "Viewer promoted during users.info (deferred continuation)",
          requireBinding: false,
          isEmailAllowed: (e) => e.endsWith("@example.test"),
        });
        expect(midFirstB.needsFallbackIdentity).toBe(true);
        // Promote viewer to commenter WHILE `users.info` is held:
        await setGrant(coreDeps, { kind: "user", userId: fbOwner.id }, pubFbDeferred.item.id, {
          principalType: "user",
          principalId: midLookupViewer.id,
          role: "commenter",
        });
        // Successful continuation MUST deny with `insufficient_role` (0 queued rows):
        const midSuccCont = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000205",
          slackUserId: uMidLookupViewer,
          bodyText: "Viewer promoted during users.info (successful continuation)",
          requireBinding: false,
          isEmailAllowed: (e) => e.endsWith("@example.test"),
          acceptedFallbackEmail: midLookupViewer.email,
        });
        expect(midSuccCont.inserted).toBe(false);
        expect(midSuccCont.tracked).toBe(false);
        const midSuccRec = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350002' AND message_ts = '1700003501.000205'
        `;
        expect(midSuccRec[0]?.reason).toBe("insufficient_role");
        // Deferred continuation MUST intersect with first-observation snapshot (excluding viewer):
        const midDefCont = await enqueueSlackInboundReply(t.db, {
          orgId: fbOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL350002",
          threadTs: "1700003501.000105",
          messageTs: "1700003501.000206",
          slackUserId: uMidLookupViewer,
          bodyText: "Viewer promoted during users.info (deferred continuation)",
          requireBinding: false,
          isEmailAllowed: (e) => e.endsWith("@example.test"),
          deferFallbackIdentity: true,
        });
        expect(midDefCont.inserted).toBe(true);
        const [midDefRow] = await t.handle.sql<Array<{ deferred_auth_user_ids: string[] | null }>>`
          SELECT deferred_auth_user_ids FROM slack_inbound_queue WHERE id = ${midDefCont.id as string}
        `;
        expect(midDefRow?.deferred_auth_user_ids).not.toContain(midLookupViewer.id);
        await t.handle.sql`DELETE FROM slack_inbound_queue WHERE id = ${midDefCont.id as string}`;

        // Loop 60 P2 #3: Narrowed `isEmailAllowed` domain policy with an older out-of-domain
        // unbound account (and every in-domain user already bound) MUST deny WITHOUT storing
        // `body_text` across ALL THREE grant forms: org link, explicit org grant, and direct grant!
        const { user: outOfDomainUser } = await signInUser(t.db, {
          orgId: allBoundOrg.id,
          email: "legacy-external-l60@old-domain.test",
          displayName: "Legacy External L60",
        });
        const strictDomain = (e: string) => e.endsWith("@example.test");
        // (a) Org link:
        const domLink = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB01",
          threadTs: "1700005901.000100",
          messageTs: "1700005901.000301",
          slackUserId: uAbUnboundSender,
          bodyText: "Must not store body (narrow domain, org link)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
          deferFallbackIdentity: true,
        });
        expect(domLink.inserted).toBe(false);
        expect(domLink.tracked).toBe(false);
        // (b) Explicit org grant:
        const domOrgGrant = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB02",
          threadTs: "1700005902.000100",
          messageTs: "1700005902.000302",
          slackUserId: uAbUnboundSender,
          bodyText: "Must not store body (narrow domain, org grant)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
          deferFallbackIdentity: true,
        });
        expect(domOrgGrant.inserted).toBe(false);
        expect(domOrgGrant.tracked).toBe(false);
        // (c) Direct grant to the out-of-domain unbound user on a restricted item:
        const pubAbDirect = await publishItem(
          coreDeps,
          { kind: "user", userId: abOwner.id },
          {
            kind: "html",
            title: "L60 Narrow Domain Direct Grant",
            bytes: new TextEncoder().encode("<p>ab-direct</p>"),
            mediaType: "text/html",
          },
        );
        await setGrant(coreDeps, { kind: "user", userId: abOwner.id }, pubAbDirect.item.id, {
          principalType: "user",
          principalId: outOfDomainUser.id,
          role: "commenter",
        });
        await recordSlackPost(t.db, {
          orgId: allBoundOrg.id,
          itemId: pubAbDirect.item.id,
          channelId: "CL59AB03",
          messageTs: "1700005903.000100",
          postedByUserId: abOwner.id,
          postedByAgentId: null,
          notifiedThrough: 0,
        });
        const domDirect = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB03",
          threadTs: "1700005903.000100",
          messageTs: "1700005903.000303",
          slackUserId: uAbUnboundSender,
          bodyText: "Must not store body (narrow domain, direct grant)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
          deferFallbackIdentity: true,
        });
        expect(domDirect.inserted).toBe(false);
        expect(domDirect.tracked).toBe(false);
        expect(await countPendingSlackInboundReplies(t.db, allBoundOrg.id)).toBe(0);

        // Loop 61 P2 #3: Org-wide commenter fallback MUST persist concrete first-observation user
        // IDs (never a `["*"]` wildcard) so a Hub account created while `users.info` is in flight
        // is denied on BOTH immediate continuation AND deferred continuation!
        const { user: preExistingOrgUser } = await signInUser(t.db, {
          orgId: allBoundOrg.id,
          email: "existing-unbound-l61@example.test",
          displayName: "Existing Unbound L61",
        });
        const orgImmFirst = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB01",
          threadTs: "1700005901.000100",
          messageTs: "1700005901.000401",
          slackUserId: uAbUnboundSender,
          bodyText: "Org-wide reply sent before late Hub account existed (immediate)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
        });
        expect(orgImmFirst.needsFallbackIdentity).toBe(true);
        const orgDefFirst = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB01",
          threadTs: "1700005901.000100",
          messageTs: "1700005901.000402",
          slackUserId: uAbUnboundSender,
          bodyText: "Org-wide reply sent before late Hub account existed (deferred)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
        });
        expect(orgDefFirst.needsFallbackIdentity).toBe(true);
        // Brand-new Hub account created while `users.info` is in flight:
        const { user: lateCreatedOrgUser } = await signInUser(t.db, {
          orgId: allBoundOrg.id,
          email: "late-created-l61@example.test",
          displayName: "Late Created L61",
        });
        // (a) Immediate continuation MUST deny the newly created account:
        const orgImmCont = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB01",
          threadTs: "1700005901.000100",
          messageTs: "1700005901.000401",
          slackUserId: uAbUnboundSender,
          bodyText: "Org-wide reply sent before late Hub account existed (immediate)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
          acceptedFallbackEmail: lateCreatedOrgUser.email,
        });
        expect(orgImmCont.inserted).toBe(false);
        expect(orgImmCont.tracked).toBe(false);
        // (b) Deferred continuation MUST intersect concrete IDs (only preExistingOrgUser, NEVER lateCreatedOrgUser or "*"):
        const orgDefCont = await enqueueSlackInboundReply(t.db, {
          orgId: allBoundOrg.id,
          slackTeamId: isoSlack.teamId,
          channelId: "CL59AB01",
          threadTs: "1700005901.000100",
          messageTs: "1700005901.000402",
          slackUserId: uAbUnboundSender,
          bodyText: "Org-wide reply sent before late Hub account existed (deferred)",
          requireBinding: false,
          isEmailAllowed: strictDomain,
          deferFallbackIdentity: true,
        });
        expect(orgDefCont.inserted).toBe(true);
        const [orgDefRow] = await t.handle.sql<Array<{ deferred_auth_user_ids: string[] | null }>>`
          SELECT deferred_auth_user_ids FROM slack_inbound_queue WHERE id = ${orgDefCont.id as string}
        `;
        expect(orgDefRow?.deferred_auth_user_ids).toContain(preExistingOrgUser.id);
        expect(orgDefRow?.deferred_auth_user_ids).not.toContain("*");
        expect(orgDefRow?.deferred_auth_user_ids).not.toContain(lateCreatedOrgUser.id);
        await t.handle.sql`DELETE FROM slack_inbound_queue WHERE id = ${orgDefCont.id as string}`;
        expect(await countPendingSlackInboundReplies(t.db, allBoundOrg.id)).toBe(0);
      } finally {
        failAcceptHandler.stop();
      }

      // (7b) Acceptance succeeds while `uUnboundFb` holds Alice's email -> DB glitch defers ingest
      //      onto cooldown -> profile email changes to Bob (also eligible commenter) -> replay denies!
      const fbTimers: Array<{ fn: () => void; delayMs: number }> = [];
      let fbClockNow = Date.now();
      let failFirstFbIngest = true;
      const fbFlakyDb = new Proxy(t.db, {
        get(target, prop, receiver) {
          if (prop === "transaction" && failFirstFbIngest) {
            return async (cb: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
              (
                target.transaction as (
                  fn: (tx: unknown) => Promise<unknown>,
                  ...a: unknown[]
                ) => Promise<unknown>
              )(
                async (tx) => {
                  const res = await cb(tx);
                  if (res && typeof res === "object" && "tracked" in res) return res;
                  failFirstFbIngest = false;
                  throw new Error("ECONNRESET transient fb ingest error");
                },
                ...rest,
              );
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const fbHandler = createSlackEvents({
        config: fbConfig,
        db: fbFlakyDb,
        api: made.api,
        verifier: made.verifier,
        ingestRetryDelaysMs: [50],
        now: () => fbClockNow,
        scheduleTimer: (fn, delayMs) => {
          fbTimers.push({ fn, delayMs });
        },
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        const pFb = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL35FbEmailShift",
          event: {
            type: "message",
            channel: "CL350001",
            user: uUnboundFb,
            ts: "1700003501.000200",
            thread_ts: "1700003501.000100",
            text: "Reply written while unbound Slack user held Alice email",
          },
        });
        expect(
          (
            await fbHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pFb) },
                body: pFb,
              }),
            )
          ).status,
        ).toBe(200);
        for (let w = 0; w < 50 && fbTimers.length < 1; w++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(fbTimers).toHaveLength(1);
        // Change the unbound Slack user's profile email from Alice to Bob during cooldown:
        const fbUserRecord = isoSlack.users.get(uUnboundFb);
        if (fbUserRecord?.profile) fbUserRecord.profile.email = fbBob.email;
        for (const tm of fbTimers.splice(0)) {
          fbClockNow += tm.delayMs;
          tm.fn();
        }
        await fbHandler.idle();
      } finally {
        fbHandler.stop();
      }
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: fbOwner.id }, pubFb.item.id)).entries,
      ).toEqual([]);
      const fbAudits = await t.handle.sql<
        Array<{ reason: string | null; actor_user_id: string | null; detail: Record<string, unknown> | null }>
      >`
        SELECT reason, actor_user_id, detail FROM audit_events
        WHERE org_id = ${fbOrg.id} AND item_id = ${pubFb.item.id} AND action = 'slack.ingest'
      `;
      expect(fbAudits).toHaveLength(1);
      expect(fbAudits[0]?.reason).toBe("slack_binding_changed");
      expect(fbAudits[0]?.actor_user_id).toBe(fbAlice.id);
      expect(fbAudits[0]?.detail?.observed_user_id).toBe(fbBob.id);

      // 8. Loop 36 P2 #4 & P2 #5:
      //    (8a) Unbound OIDC sender (`requireBinding: true`) with an UNAVAILABLE Slack API (`users.info`
      //         throwing 503) MUST immediately write a body-free receipt (`unbound_slack_user`), store
      //         ZERO rows in `slack_inbound_queue` (no body_text retained!), and return HTTP 200.
      //         Redelivering the same message AFTER enrolling the sender (to a fresh replica) MUST
      //         create ZERO comments and ZERO queue rows!
      const pubL36Oidc = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Loop 36 OIDC Immediate Denial Doc",
          bytes: new TextEncoder().encode("<p>l36-oidc</p>"),
          mediaType: "text/html",
        },
      );
      await setGrant(coreDeps, { kind: "user", userId: owner.id }, pubL36Oidc.item.id, {
        principalType: "user",
        principalId: userB.id,
        role: "commenter",
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: pubL36Oidc.item.id,
        channelId: "CL360001",
        messageTs: "1700003601.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const uL36UnboundOidc = isoSlack.addUser("l36-unbound-oidc@example.test", {
        real_name: "L36 Unbound OIDC",
      });
      const downSlackApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "userInfo") {
            return async () => {
              throw new SlackApiError("users.info", "unavailable", null, 503, "down");
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const pL36Unbound = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "EvL36UnboundOidc",
        event: {
          type: "message",
          channel: "CL360001",
          user: uL36UnboundOidc,
          ts: "1700003601.000200",
          thread_ts: "1700003601.000100",
          text: "SENSITIVE_UNBOUND_OIDC_BODY_MUST_NOT_BE_QUEUED",
        },
      });
      const l36OidcConfig = loadConfig(
        baseEnv({
          AUTH_MODE: "oidc",
          ORG_NAME: config.orgName,
          ALLOWED_EMAIL_DOMAINS: "example.test",
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: "https://idp.example.test",
          OIDC_CLIENT_ID: "l36-client",
          OIDC_CLIENT_SECRET: "l36-secret",
          SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
          SLACK_TEAM_ID: isoSlack.teamId,
          SLACK_BOT_TOKEN: "xoxb-l36-oidc",
          SLACK_SIGNING_SECRET: isoSlack.signingSecret,
          SLACK_API_URL: isoSlack.url,
        }),
      );
      const l36DownHandler = createSlackEvents({
        config: l36OidcConfig,
        db: t.db,
        api: downSlackApi,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        expect(
          (
            await l36DownHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pL36Unbound) },
                body: pL36Unbound,
              }),
            )
          ).status,
        ).toBe(200);
        await l36DownHandler.idle();
      } finally {
        l36DownHandler.stop();
      }
      // Assert ZERO queue rows (no body persisted!) and durable receipt recorded:
      const l36OidcQueued = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM slack_inbound_queue
        WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000200'
      `;
      expect(l36OidcQueued).toHaveLength(0);
      const l36OidcReceipt = await t.handle.sql<Array<{ reason: string }>>`
        SELECT reason FROM slack_inbound_receipts
        WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000200'
      `;
      expect(l36OidcReceipt).toEqual([{ reason: "unbound_slack_user" }]);

      // Now enroll `uL36UnboundOidc` -> `userB` (commenter!) and redeliver to a fresh replica:
      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        actorUserId: owner.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: userB.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uL36UnboundOidc,
        actorUserId: owner.id,
      });
      const l36RedeliverHandler = createSlackEvents({
        config: l36OidcConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        expect(
          (
            await l36RedeliverHandler.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pL36Unbound) },
                body: pL36Unbound,
              }),
            )
          ).status,
        ).toBe(200);
        await l36RedeliverHandler.idle();
      } finally {
        l36RedeliverHandler.stop();
      }
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubL36Oidc.item.id)).entries,
      ).toEqual([]);

      //    (8b) P2 #4 (`unverified_user` preflight denial receipt): An unbound fallback-mode sender
      //         whose Slack profile has NO email is terminally denied (`unverified_user`) with a
      //         durable receipt; after gaining a valid commenter email, redelivery to a fresh replica
      //         MUST create ZERO comments!
      const uNoEmail = isoSlack.addUser("", { real_name: "Initially No Email" });
      const noEmailRec = isoSlack.users.get(uNoEmail);
      if (noEmailRec?.profile) noEmailRec.profile.email = undefined;
      const pNoEmail = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "EvL36UnverifiedPreflight",
        event: {
          type: "message",
          channel: "CL350001",
          user: uNoEmail,
          ts: "1700003501.000400",
          thread_ts: "1700003501.000100",
          text: "Sent while Slack profile lacked verified email",
        },
      });
      const noEmailH1 = createSlackEvents({
        config: fbConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        expect(
          (
            await noEmailH1.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pNoEmail) },
                body: pNoEmail,
              }),
            )
          ).status,
        ).toBe(200);
        await noEmailH1.idle();
      } finally {
        noEmailH1.stop();
      }
      const noEmailReceipt = await t.handle.sql<Array<{ reason: string }>>`
        SELECT reason FROM slack_inbound_receipts
        WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350001' AND message_ts = '1700003501.000400'
      `;
      expect(noEmailReceipt).toEqual([{ reason: "unverified_user" }]);
      // Now give `uNoEmail` Alice's eligible email and redeliver to a fresh replica:
      if (noEmailRec?.profile) noEmailRec.profile.email = fbAlice.email;
      const noEmailH2 = createSlackEvents({
        config: fbConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        expect(
          (
            await noEmailH2.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pNoEmail) },
                body: pNoEmail,
              }),
            )
          ).status,
        ).toBe(200);
        await noEmailH2.idle();
      } finally {
        noEmailH2.stop();
      }
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: fbOwner.id }, pubFb.item.id)).entries,
      ).toEqual([]);

      // 9. Loop 36 P2 #6: Changing `SLACK_TEAM_ID` (`T_OLD` -> `T_NEW`) MUST NOT let the new
      //    workspace's recovery worker claim or delete a reply queued for `T_OLD`, while a pre-0046
      //    row with `slack_team_id IS NULL` (`legacy_unverified`) IS quarantined cleanly!
      const enqOldTeam = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL360001",
        threadTs: "1700003601.000100",
        messageTs: "1700003601.000500",
        slackUserId: uOwner,
        bodyText: "Queued for old Slack workspace T_OLD",
        requireBinding: false,
      });
      expect(enqOldTeam.inserted).toBe(true);
      const newTeamConfig = loadConfig(
        baseEnv({
          AUTH_MODE: "oidc",
          ORG_NAME: config.orgName,
          ALLOWED_EMAIL_DOMAINS: "example.test",
          OIDC_PROVIDER: "oidc",
          OIDC_ISSUER: "https://idp.example.test",
          OIDC_CLIENT_ID: "l34-client",
          OIDC_CLIENT_SECRET: "l34-secret",
          SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
          SLACK_TEAM_ID: "T0NEWCUT99",
          SLACK_BOT_TOKEN: "xoxb-new-team",
          SLACK_SIGNING_SECRET: isoSlack.signingSecret,
          SLACK_API_URL: isoSlack.url,
        }),
      );
      // Insert a pre-0046 row with `slack_team_id = NULL` & `accepted_binding_mode = 'legacy_unverified'`:
      // Make the row unambiguously due. PostgreSQL's default now() can be a fraction of
      // a millisecond ahead of the JS clock when recovery claims it immediately.
      await t.handle.sql`
        INSERT INTO slack_inbound_queue (
          id, org_id, item_id, slack_team_id, channel_id, thread_ts, message_ts,
          slack_user_id, body_text, accepted_user_id, accepted_binding_mode, next_attempt_at
        )
        VALUES (
          '00000000-0000-4000-8000-000000000047', ${org.id}, ${pubL36Oidc.item.id}, NULL,
          'CL360001', '1700003601.000100', '1700003601.000600',
          ${uOwner}, 'PRE_0046_NULL_TEAM_ROW', ${owner.id}, 'legacy_unverified', now() - interval '1 minute'
        )
      `;
      const newTeamHandler = createSlackEvents({
        config: newTeamConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await newTeamHandler.resumePendingReplies();
        await newTeamHandler.idle();
      } finally {
        newTeamHandler.stop();
      }
      // The `T_OLD` queued reply MUST still be intact in `slack_inbound_queue` (not deleted by `T_NEW`!):
      const oldTeamStillQueued = await t.handle.sql<Array<{ id: string }>>`
        SELECT id FROM slack_inbound_queue
        WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000500'
      `;
      expect(oldTeamStillQueued).toHaveLength(1);
      // The pre-0046 NULL-team row MUST have been quarantined (`slack_attribution_unverified`, 0 comments):
      const pre0046Receipt = await t.handle.sql<Array<{ reason: string }>>`
        SELECT reason FROM slack_inbound_receipts
        WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000600'
      `;
      expect(pre0046Receipt).toEqual([{ reason: "slack_attribution_unverified" }]);
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubL36Oidc.item.id)).entries,
      ).toEqual([]);

      // 10. Loop 37 regressions (P1 #2, P1 #3, P2 #6, P2 #7):
      //     (10a) P1 #2: Revoking a delegated bearer token during Slack audience lookup MUST refuse
      //           `slackPosts.post`, release the claim, and send ZERO `chat.postMessage` calls!
      const pubL37Post = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          kind: "html",
          title: "Loop 37 Revoked Post Doc",
          bytes: new TextEncoder().encode("<p>post</p>"),
          mediaType: "text/html",
        },
      );
      const chL37Post = isoSlack.addChannel([isoSlack.botId, uOwner], { is_private: true });
      const postTok = await createAgentToken(
        t.db,
        { kind: "user", userId: owner.id },
        {
          name: "l37-post-revoke-tok",
          kind: "delegated",
          scopes: ["read", "share"],
        },
      );
      const postPrincipal = await resolveAgentToken(t.db, postTok.rawToken, { expectedOrgId: org.id });
      expect(postPrincipal).not.toBeNull();
      let postMessageCalls = 0;
      let revokedDuringLookup = false;
      const revokingApi = new Proxy(made.api, {
        get(target, prop) {
          if (prop === "postMessage") {
            return async (...args: unknown[]) => {
              postMessageCalls++;
              return (target.postMessage as (...a: unknown[]) => Promise<string>)(...args);
            };
          }
          if (prop === "conversationMembers") {
            return async (...args: unknown[]) => {
              const res = await (target.conversationMembers as (...a: unknown[]) => Promise<unknown>)(
                ...args,
              );
              if (!revokedDuringLookup) {
                revokedDuringLookup = true;
                await t.handle.sql`
                  UPDATE agent_tokens SET revoked_at = now()
                  WHERE org_id = ${org.id} AND id = ${postTok.tokenId}
                `;
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const l37PostEvents = createSlackEvents({
        config,
        db: t.db,
        api: revokingApi,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      const l37Posts = createSlackPosts({
        config,
        db: t.db,
        deps: coreDeps,
        api: revokingApi,
        events: l37PostEvents,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await expect(
          l37Posts.post(postPrincipal as NonNullable<typeof postPrincipal>, pubL37Post.item.id, chL37Post),
        ).rejects.toThrow();
        expect(postMessageCalls).toBe(0);
        // Verify the post claim was released so no stale `posting` claim remains:
        const lingeringClaims = await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM slack_post_claims WHERE item_id = ${pubL37Post.item.id} AND channel_id = ${chL37Post}
        `;
        expect(lingeringClaims).toHaveLength(0);
      } finally {
        l37PostEvents.stop();
      }

      //     (10b) P1 #3: A Slack reply denied with `user_revoked` MUST record a durable terminal
      //           receipt so reassigning the Slack binding to an eligible commenter and redelivering
      //           to a fresh receiver creates ZERO comments!
      const { user: revokedOidcUser } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.example.test",
        subject: "l37-revoked-slack-sub",
        email: "l37-revoked-slack@example.test",
      });
      await setGrant(coreDeps, { kind: "user", userId: owner.id }, pubL36Oidc.item.id, {
        principalType: "user",
        principalId: revokedOidcUser.id,
        role: "commenter",
      });
      const uL37Revoked = isoSlack.addUser("l37-revoked-slack@example.test", {
        real_name: "L37 Revoked OIDC",
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: revokedOidcUser.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uL37Revoked,
        actorUserId: owner.id,
      });
      // Revoke the OIDC user's `signed_in_at`:
      await t.handle.sql`UPDATE users SET signed_in_at = NULL WHERE id = ${revokedOidcUser.id}`;
      const pL37Revoked = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "EvL37UserRevokedReceipt",
        event: {
          type: "message",
          channel: "CL360001",
          user: uL37Revoked,
          ts: "1700003601.000700",
          thread_ts: "1700003601.000100",
          text: "Sent while bound OIDC user was revoked",
        },
      });
      const revH1 = createSlackEvents({
        config: l36OidcConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        expect(
          (
            await revH1.handle(
              new Request(`${APP_ORIGIN}/slack/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...isoSlack.sign(pL37Revoked) },
                body: pL37Revoked,
              }),
            )
          ).status,
        ).toBe(200);
        await revH1.idle();
      } finally {
        revH1.stop();
      }
      expect(
        await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000700'
        `,
      ).toEqual([{ reason: "user_revoked" }]);
      // Reassign `uL37Revoked` to an eligible active OIDC commenter and redeliver to a fresh replica:
      const { user: eligibleReplacement } = await signInOidcUser(t.db, {
        orgId: org.id,
        issuer: "https://idp.example.test",
        subject: "l37-eligible-repl-sub",
        email: "l37-eligible-repl@example.test",
      });
      await setGrant(coreDeps, { kind: "user", userId: owner.id }, pubL36Oidc.item.id, {
        principalType: "user",
        principalId: eligibleReplacement.id,
        role: "commenter",
      });
      await unbindSlackUser(t.db, {
        orgId: org.id,
        userId: revokedOidcUser.id,
        slackTeamId: isoSlack.teamId,
        actorUserId: owner.id,
      });
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: eligibleReplacement.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uL37Revoked,
        actorUserId: owner.id,
      });
      const revH2 = createSlackEvents({
        config: l36OidcConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await revH2.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(pL37Revoked) },
            body: pL37Revoked,
          }),
        );
        await revH2.idle();
      } finally {
        revH2.stop();
      }
      expect(
        (await listThreads(coreDeps, { kind: "user", userId: owner.id }, pubL36Oidc.item.id)).entries,
      ).toEqual([]);

      //     (10c) P2 #6: Two concurrent receivers finishing profile lookup together for the SAME
      //           denied message MUST emit exactly ONE receipt and ONE denial audit row!
      const pConcurrentDeny = JSON.stringify({
        type: "event_callback",
        team_id: isoSlack.teamId,
        event_id: "EvL37ConcDeny",
        event: {
          type: "message",
          channel: "CL350001",
          user: uNoEmail,
          ts: "1700003501.000500",
          thread_ts: "1700003501.000100",
          text: "Concurrent unverified preflight denial",
        },
      });
      if (noEmailRec?.profile) noEmailRec.profile.email = undefined;
      const concH1 = createSlackEvents({
        config: fbConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      const concH2 = createSlackEvents({
        config: fbConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await Promise.all([
          concH1.handle(
            new Request(`${APP_ORIGIN}/slack/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...isoSlack.sign(pConcurrentDeny) },
              body: pConcurrentDeny,
            }),
          ),
          concH2.handle(
            new Request(`${APP_ORIGIN}/slack/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...isoSlack.sign(pConcurrentDeny) },
              body: pConcurrentDeny,
            }),
          ),
        ]);
        await Promise.all([concH1.idle(), concH2.idle()]);
      } finally {
        concH1.stop();
        concH2.stop();
      }
      expect(
        await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${fbOrg.id} AND channel_id = 'CL350001' AND message_ts = '1700003501.000500'
        `,
      ).toEqual([{ reason: "unverified_user" }]);
      expect(
        await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM audit_events
          WHERE org_id = ${fbOrg.id}
            AND action = 'slack.ingest'
            AND detail->>'slack_ts' = '1700003501.000500'
        `,
      ).toHaveLength(1);

      //     (10d) P2 #7: Teamless `enqueueSlackInboundReply` (omitting `slackTeamId`) MUST stamp
      //           `legacy_unverified` and be claimed & quarantined by the configured worker!
      const enqTeamless = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        channelId: "CL360001",
        threadTs: "1700003601.000100",
        messageTs: "1700003601.000800",
        slackUserId: uOwner,
        bodyText: "Teamless enqueue must be stamped legacy_unverified and claimable",
      });
      expect(enqTeamless.inserted).toBe(true);
      expect(enqTeamless.acceptedBindingMode).toBe("legacy_unverified");
      const teamlessWorker = createSlackEvents({
        config: l36OidcConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        await teamlessWorker.resumePendingReplies();
        await teamlessWorker.idle();
      } finally {
        teamlessWorker.stop();
      }
      expect(
        await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000800'
        `,
      ).toHaveLength(0);
      expect(
        await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${org.id} AND channel_id = 'CL360001' AND message_ts = '1700003601.000800'
        `,
      ).toEqual([{ reason: "slack_attribution_unverified" }]);

      // 11. Loop 38 P1 #4 & P2 #4:
      //     (11a) Viewer reply denied for `insufficient_role` MUST write a durable receipt AND
      //           delete its queue row in the same tx; promoting the viewer to `commenter` and
      //           redelivering the same `message_ts` MUST NOT import the reply or double-audit!
      const { user: l38Viewer } = await signInUser(t.db, {
        orgId: org.id,
        email: "l38-viewer@nutrient.io",
      });
      const uL38Viewer = "UL38VIEW01";
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: l38Viewer.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uL38Viewer,
        actorUserId: owner.id,
      });
      const l38Item = await publishItem(
        coreDeps,
        { kind: "user", userId: owner.id },
        {
          title: "Loop 38 Slack Receipt Item",
          kind: "html",
          bytes: Buffer.from("<p>l38</p>"),
          mediaType: "text/html",
          share: { people: [{ email: l38Viewer.email, role: "viewer" }] },
        },
      );
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: l38Item.item.id,
        channelId: "CL380001",
        messageTs: "1700003800.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const enqRoleDenied = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL380001",
        threadTs: "1700003800.000100",
        messageTs: "1700003800.000200",
        slackUserId: uL38Viewer,
        bodyText: "Viewer reply that must stay denied forever",
        requireBinding: false,
      });
      // Loop 47 P2 #2: Admission now denies ineligible viewer replies immediately with a body-free
      // terminal receipt (0 queued rows!), so no plaintext is ever persisted in `slack_inbound_queue`.
      expect(enqRoleDenied.inserted).toBe(false);
      // Direct replay call with the same `messageTs` hits the recorded terminal receipt (`duplicate`):
      const roleDenial = await ingestSlackThreadReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL380001",
        threadTs: "1700003800.000100",
        messageTs: "1700003800.000200",
        slackUserId: uL38Viewer,
        authorEmail: l38Viewer.email,
        body: "Viewer reply that must stay denied forever",
        acceptedBindingMode: "bound",
        expectedBoundUserId: l38Viewer.id,
        requireSlackBinding: false,
      });
      expect(roleDenial).toEqual({
        status: "ignored",
        reason: "duplicate",
      });
      // Queue row was atomically deleted inside the denial transaction (no plaintext left behind):
      expect(
        await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND channel_id = 'CL380001' AND message_ts = '1700003800.000200'
        `,
      ).toHaveLength(0);
      expect(
        await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${org.id} AND channel_id = 'CL380001' AND message_ts = '1700003800.000200'
        `,
      ).toEqual([{ reason: "insufficient_role" }]);
      // Promote viewer -> commenter and redeliver the exact same message_ts: MUST remain blocked!
      await updateSharing(coreDeps, { kind: "user", userId: owner.id }, l38Item.item.id, {
        people: [{ email: l38Viewer.email, role: "commenter" }],
      });
      const redelivered = await ingestSlackThreadReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL380001",
        threadTs: "1700003800.000100",
        messageTs: "1700003800.000200",
        slackUserId: uL38Viewer,
        authorEmail: l38Viewer.email,
        body: "Viewer reply that must stay denied forever",
        acceptedBindingMode: "bound",
        expectedBoundUserId: l38Viewer.id,
        requireSlackBinding: false,
      });
      expect(redelivered).toEqual({ status: "ignored", reason: "duplicate" });
      expect(
        await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM audit_events
          WHERE org_id = ${org.id} AND item_id = ${l38Item.item.id}
            AND action = 'slack.ingest' AND detail->>'slack_ts' = '1700003800.000200'
        `,
      ).toHaveLength(1);

      //     (11b) P2 #4: If an orphaned queue row exists alongside a durable receipt (simulated
      //           crash before deletion), `claimSlackInboundReply` MUST discard & delete it
      //           immediately without calling Slack or retaining plaintext!
      const enqOrphan = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL380001",
        threadTs: "1700003800.000100",
        messageTs: "1700003800.000300",
        slackUserId: uL38Viewer,
        bodyText: "Orphaned plaintext that must be purged on claim",
        requireBinding: false,
      });
      expect(enqOrphan.inserted).toBe(true);
      await t.handle.sql`
        INSERT INTO slack_inbound_receipts (org_id, channel_id, message_ts, reason)
        VALUES (${org.id}, 'CL380001', '1700003800.000300', 'unverified_user')
      `;
      const claimedOrphan = await claimSlackInboundReply(t.db, {
        id: enqOrphan.id as string,
        leaseId: "lease-l38-orphan",
        slackTeamId: isoSlack.teamId,
      });
      expect(claimedOrphan).toBeNull();
      expect(
        await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND channel_id = 'CL380001' AND message_ts = '1700003800.000300'
        `,
      ).toHaveLength(0);

      //     (12) Loop 43 P2 #6: An expired worker A MUST NOT commit a Hub comment or delete a
      //          queued reply after worker B has claimed the row with a new leaseId!
      const enqLease = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL380001",
        threadTs: "1700003800.000100",
        messageTs: "1700003800.000400",
        slackUserId: uL38Viewer,
        bodyText: "Stale worker reply that must not commit after takeover",
        requireBinding: false,
      });
      expect(enqLease.inserted).toBe(true);
      const leaseT0 = new Date(Date.now() + 1_000);
      const claimA = await claimSlackInboundReply(t.db, {
        id: enqLease.id as string,
        leaseId: "lease-worker-a",
        slackTeamId: isoSlack.teamId,
        leaseMs: 1_000,
        now: leaseT0,
      });
      expect(claimA).not.toBeNull();
      // Worker A's lease expires; Worker B claims the row with `lease-worker-b`:
      const leaseT1 = new Date(leaseT0.getTime() + 5_000);
      const claimB = await claimSlackInboundReply(t.db, {
        id: enqLease.id as string,
        leaseId: "lease-worker-b",
        slackTeamId: isoSlack.teamId,
        leaseMs: 60_000,
        now: leaseT1,
      });
      expect(claimB).not.toBeNull();
      // Stale Worker A resumes and calls `ingestSlackThreadReply` with its old lease -> MUST return
      // `lease_lost` and leave Worker B's queue row intact!
      const staleIngest = await ingestSlackThreadReply(t.db, {
        orgId: org.id,
        channelId: "CL380001",
        threadTs: "1700003800.000100",
        messageTs: "1700003800.000400",
        slackTeamId: isoSlack.teamId,
        slackUserId: uL38Viewer,
        authorEmail: l38Viewer.email,
        body: "Stale worker reply that must not commit after takeover",
        acceptedBindingMode: "bound",
        expectedBoundUserId: l38Viewer.id,
        requireSlackBinding: false,
        queueLease: { id: enqLease.id as string, leaseId: "lease-worker-a", now: leaseT1 },
      });
      expect(staleIngest).toEqual({ status: "ignored", reason: "lease_lost" });
      expect(
        await t.handle.sql<Array<{ lease_id: string | null }>>`
          SELECT lease_id FROM slack_inbound_queue WHERE id = ${enqLease.id as string}
        `,
      ).toEqual([{ lease_id: "lease-worker-b" }]);

      //     (13) Loop 44 P2 #2: A concurrent webhook-side denial (no `queueLease`) arriving AFTER
      //          another replica already accepted and queued the message MUST return `duplicate`
      //          and MUST NOT write a denial receipt or delete the queued row!
      const webhookDenialAfterQueue = await recordSlackInboundDenialReceipt(t.db, {
        orgId: org.id,
        itemId: l38Item.item.id,
        channelId: "CL380001",
        messageTs: "1700003800.000400",
        slackUserId: uL38Viewer,
        reason: "unverified_user",
      });
      expect(webhookDenialAfterQueue).toBe("duplicate");
      expect(
        await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM slack_inbound_queue WHERE id = ${enqLease.id as string}
        `,
      ).toHaveLength(1);
      expect(
        await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${org.id} AND channel_id = 'CL380001' AND message_ts = '1700003800.000400'
        `,
      ).toHaveLength(0);

      //     (14) Loop 44 P1 #3: Concurrent `deleteItem` and `sweepExpiredRetentionItems` vs leased
      //          `ingestSlackThreadReply` on the same item MUST acquire locks in canonical order
      //          (`items` before `slack_inbound_queue`) with zero PostgreSQL deadlocks (40P01).
      const raceDelItem = (
        await publishItem(
          coreDeps,
          { kind: "user", userId: owner.id },
          {
            kind: "html",
            title: "L44 Deadlock Race Manual Delete",
            dataClass: "working",
            bytes: new TextEncoder().encode("<p>race-delete</p>"),
            mediaType: "text/html",
          },
        )
      ).item;
      await updateSharing(coreDeps, { kind: "user", userId: owner.id }, raceDelItem.id, {
        organisation: "commenter",
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: raceDelItem.id,
        channelId: "CL44RACE1",
        messageTs: "1700004400.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const raceDelEnq = await enqueueSlackInboundReply(t.db, {
        orgId: org.id,
        slackTeamId: isoSlack.teamId,
        channelId: "CL44RACE1",
        threadTs: "1700004400.000100",
        messageTs: "1700004400.000200",
        slackUserId: uL38Viewer,
        bodyText: "Concurrent reply racing manual delete",
        requireBinding: false,
      });
      const raceDelNow = new Date(Date.now() + 1_000);
      await claimSlackInboundReply(t.db, {
        id: raceDelEnq.id as string,
        leaseId: "lease-l44-del-race",
        slackTeamId: isoSlack.teamId,
        leaseMs: 60_000,
        now: raceDelNow,
      });
      const [delOutcome, ingestDelOutcome] = await Promise.all([
        deleteItem(coreDeps, { kind: "user", userId: owner.id }, raceDelItem.id),
        ingestSlackThreadReply(t.db, {
          orgId: org.id,
          channelId: "CL44RACE1",
          threadTs: "1700004400.000100",
          messageTs: "1700004400.000200",
          slackTeamId: isoSlack.teamId,
          slackUserId: uL38Viewer,
          authorEmail: l38Viewer.email,
          body: "Concurrent reply racing manual delete",
          acceptedBindingMode: "bound",
          expectedBoundUserId: l38Viewer.id,
          requireSlackBinding: false,
          queueLease: { id: raceDelEnq.id as string, leaseId: "lease-l44-del-race", now: raceDelNow },
        }),
      ]);
      expect(delOutcome.blobsPurged + delOutcome.blobsKept).toBeGreaterThanOrEqual(1);
      expect(["created", "ignored"]).toContain(ingestDelOutcome.status);

      // 8. Loop 47 P2 #2: A Slack reply posted by a viewer (or on a non-working item) MUST be
      //    denied immediately at admission with a body-free terminal receipt (0 queued rows!), so
      //    promoting the viewer to commenter during a `users.info` outage CANNOT authorize the old reply!
      const promoItem = (
        await publishItem(
          coreDeps,
          { kind: "user", userId: owner.id },
          {
            kind: "html",
            title: "L47 Viewer Promotion Outage Guard",
            dataClass: "working",
            bytes: new TextEncoder().encode("<p>promo-guard</p>"),
            mediaType: "text/html",
          },
        )
      ).item;
      // Grant `l38Viewer` ONLY `viewer` role initially:
      await updateSharing(coreDeps, { kind: "user", userId: owner.id }, promoItem.id, {
        people: [{ email: l38Viewer.email, role: "viewer" }],
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: promoItem.id,
        channelId: "CL47PROMO",
        messageTs: "1700004701.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      const promoEvents = createSlackEvents({
        config: loadConfig(baseEnv({ ...isoSlack.env(), ORG_NAME: org.name })),
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        // `users.info` fails (outage), viewer sends a reply via `/slack/events` webhook:
        isoSlack.failNext("users.info", { status: 500 });
        const promoMsgTs = "1700004701.000200";
        const promoPayload = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL47Promo1",
          event: {
            type: "message",
            channel: "CL47PROMO",
            user: uL38Viewer,
            ts: promoMsgTs,
            thread_ts: "1700004701.000100",
            text: "Viewer reply sent during users.info outage",
          },
        });
        const promoRes = await promoEvents.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(promoPayload) },
            body: promoPayload,
          }),
        );
        expect(promoRes.status).toBe(200);
        await promoEvents.idle();
        // Zero plaintext queued in `slack_inbound_queue` AND terminal `insufficient_role` receipt recorded!
        const queuedPromo = await t.handle.sql<Array<{ id: string }>>`
          SELECT id FROM slack_inbound_queue
          WHERE org_id = ${org.id} AND channel_id = 'CL47PROMO' AND message_ts = ${promoMsgTs}
        `;
        expect(queuedPromo).toHaveLength(0);
        const promoReceipts = await t.handle.sql<Array<{ reason: string }>>`
          SELECT reason FROM slack_inbound_receipts
          WHERE org_id = ${org.id} AND channel_id = 'CL47PROMO' AND message_ts = ${promoMsgTs}
        `;
        expect(promoReceipts.map((r) => r.reason)).toEqual(["insufficient_role"]);

        // Promote the viewer to `commenter` AFTER they posted the reply, then replay webhook / recovery:
        await updateSharing(coreDeps, { kind: "user", userId: owner.id }, promoItem.id, {
          people: [{ email: l38Viewer.email, role: "commenter" }],
        });
        const promoRetry = await promoEvents.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(promoPayload) },
            body: promoPayload,
          }),
        );
        expect(promoRetry.status).toBe(200);
        await promoEvents.idle();
        expect(await promoEvents.resumePendingReplies()).toBe(0);
        const importedPromoComments = await t.handle.sql<Array<{ body: string }>>`
          SELECT body FROM comments WHERE item_id = ${promoItem.id}
        `;
        expect(importedPromoComments).toHaveLength(0);
      } finally {
        promoEvents.stop();
      }

      // 9. Loop 48 P1 #2: An already-revoked bound OIDC commenter replying during a `users.info`
      //    HTTP 429 outage MUST be denied at admission with a body-free `user_revoked` receipt
      //    (0 rows in `slack_inbound_queue`), so signing back in before retry CANNOT import the reply!
      const revokedCommenter = (
        await signInOidcUser(t.db, {
          orgId: org.id,
          issuer: "https://idp.example.test",
          subject: "l48-revoked-commenter-sub",
          email: "l48-revoked-commenter@example.test",
        })
      ).user;
      const uL48Revoked = isoSlack.addUser(revokedCommenter.email);
      await bindSlackUser(t.db, {
        orgId: org.id,
        userId: revokedCommenter.id,
        slackTeamId: isoSlack.teamId,
        slackUserId: uL48Revoked,
        actorUserId: owner.id,
      });
      const revAdmissionItem = (
        await publishItem(
          coreDeps,
          { kind: "user", userId: owner.id },
          {
            kind: "html",
            title: "L48 Revoked OIDC Admission Guard",
            dataClass: "working",
            bytes: new TextEncoder().encode("<p>revoked-admission</p>"),
            mediaType: "text/html",
          },
        )
      ).item;
      await updateSharing(coreDeps, { kind: "user", userId: owner.id }, revAdmissionItem.id, {
        people: [{ email: revokedCommenter.email, role: "commenter" }],
      });
      await recordSlackPost(t.db, {
        orgId: org.id,
        itemId: revAdmissionItem.id,
        channelId: "CL48REV",
        messageTs: "1700004801.000100",
        postedByUserId: owner.id,
        postedByAgentId: null,
        notifiedThrough: 0,
      });
      // Revoke the bound OIDC commenter (leaving binding and commenter grant intact):
      await t.handle.sql`UPDATE users SET signed_in_at = NULL WHERE id = ${revokedCommenter.id}`;
      const revOidcEvents = createSlackEvents({
        config: l36OidcConfig,
        db: t.db,
        api: made.api,
        verifier: made.verifier,
        log: { log: () => {}, warn: () => {}, error: () => {} },
      });
      try {
        isoSlack.failNext("users.info", { status: 429 });
        const revMsgTs = "1700004801.000200";
        const revPayload = JSON.stringify({
          type: "event_callback",
          team_id: isoSlack.teamId,
          event_id: "EvL48RevokedOutage1",
          event: {
            type: "message",
            channel: "CL48REV",
            user: uL48Revoked,
            ts: revMsgTs,
            thread_ts: "1700004801.000100",
            text: "Reply sent while OIDC user was revoked during users.info 429",
          },
        });
        const revRes = await revOidcEvents.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(revPayload) },
            body: revPayload,
          }),
        );
        expect(revRes.status).toBe(200);
        await revOidcEvents.idle();
        // Zero plaintext queued AND body-free `user_revoked` receipt persisted!
        expect(
          await t.handle.sql<Array<{ id: string }>>`
            SELECT id FROM slack_inbound_queue
            WHERE org_id = ${org.id} AND channel_id = 'CL48REV' AND message_ts = ${revMsgTs}
          `,
        ).toHaveLength(0);
        expect(
          await t.handle.sql<Array<{ reason: string }>>`
            SELECT reason FROM slack_inbound_receipts
            WHERE org_id = ${org.id} AND channel_id = 'CL48REV' AND message_ts = ${revMsgTs}
          `,
        ).toEqual([{ reason: "user_revoked" }]);

        // Same user signs back in AFTER sending the reply; redelivery MUST NOT import the old reply!
        await signInOidcUser(t.db, {
          orgId: org.id,
          issuer: "https://idp.example.test",
          subject: "l48-revoked-commenter-sub",
          email: "l48-revoked-commenter@example.test",
        });
        const revRetry = await revOidcEvents.handle(
          new Request(`${APP_ORIGIN}/slack/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...isoSlack.sign(revPayload) },
            body: revPayload,
          }),
        );
        expect(revRetry.status).toBe(200);
        await revOidcEvents.idle();
        expect(
          await t.handle.sql<Array<{ body: string }>>`
            SELECT body FROM comments WHERE item_id = ${revAdmissionItem.id}
          `,
        ).toHaveLength(0);
      } finally {
        revOidcEvents.stop();
      }
    } finally {
      await isoSlack.stop();
    }
  });
});
