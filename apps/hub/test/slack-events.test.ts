// Slack events and unfurls (piece 1), end to end through the app against
// real Postgres and a fake Slack (packages/core/test/fake-slack.ts). Nothing here calls Slack.

import { type SlackApi, slackFromEnv } from "@artifact-hub/core";
import { FakeSlack } from "@artifact-hub/core/testing/slack";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  createSlackEvents,
  RESTRICTED_UNFURL,
  SLACK_QUEUE_RUNNING,
  SLACK_QUEUE_WAITING,
  SLACK_REFUSAL_LOG_INTERVAL_MS,
  type SlackEvents,
} from "../src/slack.js";
import {
  APP_ORIGIN,
  baseEnv,
  email,
  type Hub,
  json,
  makeHub,
  publishHtml,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();
let slack: FakeSlack;

beforeAll(async () => {
  slack = await new FakeSlack().start();
});
beforeEach(() => {
  const bot = slack.users.get(slack.botId);
  slack.users.clear();
  if (bot) slack.users.set(slack.botId, bot);
});
afterAll(async () => {
  await slack?.stop();
});

interface Rig {
  hub: Hub;
  events: SlackEvents;
  lines: string[];
}

function rig(
  env: Record<string, string> = {},
  opts: { now?: () => number; wrapApi?: (api: SlackApi) => SlackApi } = {},
): Rig {
  const lines: string[] = [];
  const log = {
    log: (l: string) => lines.push(l),
    warn: (l: string) => lines.push(l),
    error: (l: string) => lines.push(l),
  };
  const hubEnv = { ...slack.env(), ...env };
  // Built as server.ts builds it: config from the environment, client and verifier from slackFromEnv.
  const config = loadConfig(baseEnv(hubEnv));
  const made = slackFromEnv(hubEnv);
  const api = opts.wrapApi ? opts.wrapApi(made.api) : made.api;
  const events = createSlackEvents({
    config,
    db: t.db,
    api,
    verifier: made.verifier,
    log,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const hub = makeHub(
    t.db,
    { ...hubEnv, ORG_NAME: config.orgName },
    { slackEvents: events, log: { ...log } },
  );
  return { hub, events, lines };
}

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

async function post(r: Rig, body: string, headers: Record<string, string> = slack.sign(body)) {
  const res = await r.hub.app.request("/slack/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
  await r.events.idle();
  return res;
}

const link = (id: string) => `${APP_ORIGIN}/i/${id}`;

/** An item owned by `owner`, optionally shared with anyone at the organisation and/or people. */
async function item(
  r: Rig,
  owner: string,
  opts: { org?: boolean; people?: string[]; title?: string; dataClass?: "working" | "confidential" } = {},
) {
  const res = await r.hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: opts.title ?? "Quarterly plan",
        html: "<p>x</p>",
        data_class: opts.dataClass ?? "working",
      },
      session(owner),
    ),
  );
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { item: { id: string } }).item.id;
  if (opts.org) {
    const s = await r.hub.app.request(
      `/api/items/${id}/link`,
      json("PUT", { mode: "organisation" }, session(owner)),
    );
    expect(s.status).toBe(200);
  }
  for (const p of opts.people ?? []) {
    const s = await r.hub.app.request(
      `/api/items/${id}/grants`,
      json("PUT", { principal: { type: "user", email: p }, role: "viewer" }, session(owner)),
    );
    expect(s.status).toBe(200);
  }
  return id;
}

async function audits(itemId: string) {
  return t.handle.sql<
    { outcome: string; reason: string | null; actor_user_id: string | null; detail: unknown }[]
  >`
    SELECT outcome, reason, actor_user_id, detail FROM audit_events
    WHERE item_id = ${itemId} AND action = 'slack.unfurl' ORDER BY at, id`;
}

describe("request verification (S5)", () => {
  it("refuses unsigned, wrongly signed, stale and altered requests with 401 before reading the event", async () => {
    const r = rig();
    const owner = email("owner");
    const uid = slack.addUser(owner);
    const ch = slack.addChannel([uid]);
    const id = await item(r, owner, { org: true });
    const body = slack.linkShared({ channel: ch, user: uid, urls: [link(id)] });
    const before = slack.requests.length;

    expect((await post(r, body, {})).status).toBe(401);
    const wrong = { ...slack.sign(body) };
    wrong["X-Slack-Signature"] = `v0=${"0".repeat(64)}`;
    expect((await post(r, body, wrong)).status).toBe(401);
    expect((await post(r, body, slack.sign(body, Math.floor(Date.now() / 1000) - 301))).status).toBe(401);
    expect((await post(r, body, slack.sign(body, Math.floor(Date.now() / 1000) + 301))).status).toBe(401);
    expect((await post(r, `${body} `, slack.sign(body))).status).toBe(401);

    expect(slack.requests.length).toBe(before); // nothing reached Slack
    // The route is public: five refusals in a row are one log line, not five.
    expect(r.lines.filter((l) => l.includes("request refused"))).toEqual([
      "hub: slack: request refused (missing_headers)",
    ]);
    for (const l of r.lines) {
      expect(l).not.toContain(slack.signingSecret);
      expect(l).not.toContain(slack.token);
    }
  });

  it("logs refused requests at most once a minute, and then says how many it left out", async () => {
    let clock = 1_000_000;
    const r = rig({}, { now: () => clock });
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const refused = () => r.lines.filter((l) => l.includes("request refused"));
    for (let i = 0; i < 4; i++) expect((await post(r, body, {})).status).toBe(401);
    expect(refused()).toEqual(["hub: slack: request refused (missing_headers)"]);
    clock += SLACK_REFUSAL_LOG_INTERVAL_MS - 1;
    expect((await post(r, body, {})).status).toBe(401);
    expect(refused()).toHaveLength(1);
    clock += 1;
    const wrong = { ...slack.sign(body), "X-Slack-Signature": `v0=${"0".repeat(64)}` };
    expect((await post(r, body, wrong)).status).toBe(401);
    expect(refused()).toEqual([
      "hub: slack: request refused (missing_headers)",
      "hub: slack: request refused (signature_mismatch); 4 more refused since the last line",
    ]);
  });

  it("answers the url_verification challenge only when signed", async () => {
    const r = rig();
    const body = JSON.stringify({ type: "url_verification", challenge: "abc123", token: "legacy" });
    expect((await post(r, body, {})).status).toBe(401);
    const res = await post(r, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: "abc123" });
  });

  it("without the Slack secrets /slack/events is behind sign-in like any unknown path", async () => {
    const plain = makeHub(t.db);
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const res = await plain.app.request("/slack/events", { method: "POST", body, headers: slack.sign(body) });
    expect(res.status).toBe(401); // the sign-in middleware answered: the route is not exempt
    const r = rig();
    expect((await r.hub.app.request("/slack/events", { method: "GET" })).status).toBe(401);
  });
});

describe("unfurls (S2, S3, S4)", () => {
  it("uses the configured brand as escaped text on restricted cards", async () => {
    const r = rig({ BRAND_NAME: "R&D <Team>" });
    const owner = email("owner");
    const user = slack.addUser(owner);
    const channel = slack.addChannel([user]);
    const url = link(await item(r, owner, { dataClass: "confidential" }));
    await post(r, slack.linkShared({ channel, user, urls: [url] }));
    expect(JSON.stringify(slack.unfurls.at(-1)?.unfurls[url])).toContain(
      "*R&amp;D &lt;Team&gt;* · restricted",
    );
  });

  it("shows the title when everyone in the channel can open the item", async () => {
    const r = rig();
    const owner = email("owner");
    const colleague = email("colleague"); // never signed in: the organisation link still covers them
    const a = slack.addUser(owner);
    const b = slack.addUser(colleague);
    const ch = slack.addChannel([a, b]);
    const id = await item(r, owner, { org: true, title: "Plan <!here> & more" });
    const res = await post(
      r,
      slack.linkShared({ channel: ch, user: a, urls: [link(id)], messageTs: "111.222" }),
    );
    expect(res.status).toBe(200);

    const u = slack.unfurls.at(-1);
    expect(u?.channel).toBe(ch);
    expect(u?.ts).toBe("111.222");
    const card = JSON.stringify(u?.unfurls[link(id)]);
    expect(card).toContain("Plan &lt;!here&gt; &amp; more"); // escaped: no mention, no link
    expect(card).not.toContain("<!here>");
    expect(card).toContain("version 1");
    const rows = await audits(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("allowed");
    expect(rows[0]?.actor_user_id).not.toBeNull();
    expect(rows[0]?.detail).toEqual({
      slack_channel: ch,
      slack_user: a,
      members: 2,
      source: "conversations_history",
    });
    expect(JSON.stringify(rows[0])).not.toContain("Plan");
  });

  it("links the card to the item's own address, whatever query the pasted link carried", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const ch = slack.addChannel([a]);
    const id = await item(r, owner, { org: true });
    const pasted = `${link(id)}?from=a|b&x=<!channel>`;
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [pasted] }));
    const u = slack.unfurls.at(-1);
    // Slack is answered under the address it sent; the card itself carries the canonical one.
    expect(Object.keys(u?.unfurls ?? {})).toEqual([pasted]);
    const card = JSON.stringify(u?.unfurls[pasted]);
    expect(card).toContain(`*<${link(id)}|Quarterly plan>*`);
    expect(card).not.toContain("from=a");
    expect(card).not.toContain("<!channel>");
  });

  it("shows the title for a private item in a private channel when every member was given access, and restricted when one was not", async () => {
    const r = rig();
    const owner = email("owner");
    const friend = email("friend");
    const other = email("other");
    const a = slack.addUser(owner);
    const b = slack.addUser(friend);
    const c = slack.addUser(other);
    const id = await item(r, owner, { people: [friend] });

    const priv = { is_private: true };
    await post(r, slack.linkShared({ channel: slack.addChannel([a, b], priv), user: a, urls: [link(id)] }));
    expect(JSON.stringify(slack.unfurls.at(-1)?.unfurls[link(id)])).toContain("Quarterly plan");

    await post(
      r,
      slack.linkShared({ channel: slack.addChannel([a, b, c], priv), user: a, urls: [link(id)] }),
    );
    expect(slack.unfurls.at(-1)?.unfurls[link(id)]).toEqual(RESTRICTED_UNFURL);
    const rows = await audits(id);
    expect(rows.map((x) => [x.outcome, x.reason])).toEqual([
      ["allowed", null],
      ["denied", "audience_no_access"],
    ]);
  });

  it("restricts a public channel unless the item is open to anyone at the organisation", async () => {
    // Everyone at the workspace can read a public channel without joining it, so its members
    // being able to open the item is not enough.
    const r = rig();
    const owner = email("owner");
    const friend = email("friend");
    const a = slack.addUser(owner);
    const b = slack.addUser(friend);
    const shared = await item(r, owner, { people: [friend] });
    const open = await item(r, owner, { org: true, title: "Open to all" });
    const pub = slack.addChannel([a, b]);

    await post(r, slack.linkShared({ channel: pub, user: a, urls: [link(shared), link(open)] }));
    const u = slack.unfurls.at(-1)?.unfurls ?? {};
    expect(u[link(shared)]).toEqual(RESTRICTED_UNFURL);
    expect(JSON.stringify(u[link(open)])).toContain("Open to all");
    expect((await audits(shared)).map((x) => [x.outcome, x.reason])).toEqual([["denied", "channel_public"]]);
    expect((await audits(open)).map((x) => [x.outcome, x.reason])).toEqual([["allowed", null]]);

    // A direct message and a group message are private: the members decide, as in a private channel.
    for (const kind of [{ is_im: true }, { is_mpim: true }]) {
      await post(
        r,
        slack.linkShared({ channel: slack.addChannel([a, b], kind), user: a, urls: [link(shared)] }),
      );
      expect(JSON.stringify(slack.unfurls.at(-1)?.unfurls[link(shared)])).toContain("Quarterly plan");
    }
  });

  it("gives a private item and a non-existent one the same restricted card", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const b = slack.addUser(email("someone"));
    const ch = slack.addChannel([a, b]);
    const id = await item(r, owner);
    const ghost = "itm_00000000-0000-7000-8000-000000000000";
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [link(id), link(ghost)] }));
    const u = slack.unfurls.at(-1)?.unfurls ?? {};
    expect(u[link(id)]).toEqual(RESTRICTED_UNFURL);
    expect(JSON.stringify(u[link(ghost)])).toBe(JSON.stringify(u[link(id)]));
    expect((await audits(ghost)).map((x) => x.reason)).toEqual(["not_found"]);
    expect((await audits(id)).map((x) => x.reason)).toEqual(["audience_no_access"]);
  });

  it("restricts when anyone in the channel is a guest, a stranger, in another workspace or outside the email domains", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const id = await item(r, owner, { org: true });
    const outsiders = [
      slack.addUser(email("guest"), { is_restricted: true }),
      slack.addUser(email("single"), { is_ultra_restricted: true }),
      slack.addUser(email("stranger"), { is_stranger: true }),
      slack.addUser(email("elsewhere"), { team_id: "TOTHER0001" }),
      slack.addUser("someone@example.com"),
      slack.addUser(null),
    ];
    for (const x of outsiders) {
      await post(r, slack.linkShared({ channel: slack.addChannel([a, x]), user: a, urls: [link(id)] }));
      expect(slack.unfurls.at(-1)?.unfurls[link(id)]).toEqual(RESTRICTED_UNFURL);
    }
    expect((await audits(id)).map((x) => x.reason)).toEqual(
      Array(outsiders.length).fill("audience_unverified"),
    );
  });

  it("does not count this workspace's bots or deactivated members as audience", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const bot = slack.addUser(null, { is_bot: true });
    const gone = slack.addUser("gone@example.com", { deleted: true });
    const id = await item(r, owner);
    await post(
      r,
      slack.linkShared({
        channel: slack.addChannel([a, bot, gone], { is_private: true }),
        user: a,
        urls: [link(id)],
      }),
    );
    expect(JSON.stringify(slack.unfurls.at(-1)?.unfurls[link(id)])).toContain("Quarterly plan");
  });

  it("restricts shared channels, channels over the member limit, and confidential items", async () => {
    const r = rig({ SLACK_UNFURL_MAX_MEMBERS: "3" });
    const owner = email("owner");
    const a = slack.addUser(owner);
    const b = slack.addUser(email("b"));
    const id = await item(r, owner, { org: true });
    const conf = await item(r, owner, { org: true, dataClass: "confidential" });
    for (const flag of ["is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared"] as const) {
      await post(
        r,
        slack.linkShared({ channel: slack.addChannel([a, b], { [flag]: true }), user: a, urls: [link(id)] }),
      );
      expect(slack.unfurls.at(-1)?.unfurls[link(id)]).toEqual(RESTRICTED_UNFURL);
    }
    const big = [a, slack.addUser(email("c")), slack.addUser(email("d")), slack.addUser(email("e"))];
    await post(r, slack.linkShared({ channel: slack.addChannel(big), user: a, urls: [link(id)] }));
    // the same when Slack does not give a member count and the listing runs past the limit
    await post(
      r,
      slack.linkShared({
        channel: slack.addChannel(big, { hideNumMembers: true }),
        user: a,
        urls: [link(id)],
      }),
    );
    await post(
      r,
      slack.linkShared({
        channel: slack.addChannel([a, b], { is_private: true }),
        user: a,
        urls: [link(conf)],
      }),
    );
    expect(slack.unfurls.at(-1)?.unfurls[link(conf)]).toEqual(RESTRICTED_UNFURL);
    expect((await audits(id)).map((x) => x.reason)).toEqual([
      "channel_shared",
      "channel_shared",
      "channel_shared",
      "channel_shared",
      "audience_too_large",
      "audience_too_large",
    ]);
    expect((await audits(conf)).map((x) => x.reason)).toEqual(["data_class"]);
  });

  it("restricts when the conversation or a member cannot be read", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const id = await item(r, owner, { org: true });
    const ch = slack.addChannel([a]);
    slack.failNext("conversations.info", { error: "missing_scope" });
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [link(id)] }));
    slack.failNext("conversations.members", { status: 500 });
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [link(id)] }));
    await post(
      r,
      slack.linkShared({ channel: slack.addChannel([a, "U99999999"]), user: a, urls: [link(id)] }),
    );
    expect(slack.unfurls.slice(-3).map((u) => u.unfurls[link(id)])).toEqual([
      RESTRICTED_UNFURL,
      RESTRICTED_UNFURL,
      RESTRICTED_UNFURL,
    ]);
    expect((await audits(id)).map((x) => x.reason)).toEqual([
      "audience_unknown",
      "audience_unknown",
      "audience_unverified",
    ]);
  });

  it("ignores composer previews, other workspaces, retries, other events and links that are not hub items", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const ch = slack.addChannel([a]);
    const id = await item(r, owner, { org: true });
    const before = slack.unfurls.length;
    await post(r, slack.linkShared({ channel: "COMPOSER", user: a, urls: [link(id)], source: "composer" }));
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [link(id)], teamId: "TOTHER0001" }));
    await post(
      r,
      slack.linkShared({ channel: ch, user: a, urls: ["https://example.com/i/x", `${APP_ORIGIN}/settings`] }),
    );
    await post(
      r,
      JSON.stringify({
        type: "event_callback",
        team_id: slack.teamId,
        event_id: "Ev1",
        event: { type: "app_mention" },
      }),
    );
    expect(slack.unfurls.length).toBe(before);

    const once = slack.linkShared({ channel: ch, user: a, urls: [link(id)], eventId: "EvRETRY1" });
    await post(r, once);
    await post(r, once, { ...slack.sign(once), "X-Slack-Retry-Num": "1" });
    expect(slack.unfurls.length).toBe(before + 1);
  });

  it("answers 503 when the queue is full, so that Slack's retry of that event is taken", async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const r = rig(
      {},
      {
        wrapApi: (api) =>
          withMethods(api, {
            conversationInfo: async (channel) => {
              await gate;
              return api.conversationInfo(channel);
            },
          }),
      },
    );
    const owner = email("owner");
    const a = slack.addUser(owner);
    const ch = slack.addChannel([a]);
    const id = await item(r, owner, { org: true });
    const send = (body: string, extra: Record<string, string> = {}) =>
      r.hub.app.request("/slack/events", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...slack.sign(body), ...extra },
        body,
      });
    // Every running job waits at the gate, so the queue fills.
    for (let i = 0; i < SLACK_QUEUE_RUNNING + SLACK_QUEUE_WAITING; i++) {
      const filler = slack.linkShared({ channel: ch, user: a, urls: [link(id)], messageTs: `1.${i}` });
      expect((await send(filler)).status).toBe(200);
    }
    const late = slack.linkShared({ channel: ch, user: a, urls: [link(id)], messageTs: "999.000001" });
    const refused = await send(late);
    expect(refused.status).toBe(503);
    expect(r.lines.filter((l) => l.includes("unfurl queue full"))).toHaveLength(1);

    open();
    await r.events.idle();
    const answered = () => slack.unfurls.filter((u) => u.ts === "999.000001").length;
    expect(answered()).toBe(0);
    // Slack sends the same event again, with the same event id.
    expect(
      (await send(late, { "X-Slack-Retry-Num": "1", "X-Slack-Retry-Reason": "http_error" })).status,
    ).toBe(200);
    await r.events.idle();
    expect(answered()).toBe(1);
    // And a further repeat of it, now that it was taken, is dropped.
    expect((await send(late, { "X-Slack-Retry-Num": "2" })).status).toBe(200);
    await r.events.idle();
    expect(answered()).toBe(1);
  });

  it("never logs the token, even when Slack's error echoes it", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const id = await item(r, owner, { org: true });
    slack.echoSecrets = true;
    try {
      slack.failNext("chat.unfurl", { error: "cannot_unfurl_url" });
      await post(r, slack.linkShared({ channel: slack.addChannel([a]), user: a, urls: [link(id)] }));
    } finally {
      slack.echoSecrets = false;
    }
    const failed = r.lines.filter((l) => l.includes("unfurl failed"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("cannot_unfurl_url");
    for (const l of r.lines) expect(l).not.toContain(slack.token);
    expect(await audits(id)).toHaveLength(0); // nothing delivered, nothing audited as delivered
  });

  it("puts the unfurl in the owner's Activity trail", async () => {
    const r = rig();
    const owner = email("owner");
    const a = slack.addUser(owner);
    const pub = await publishHtml(r.hub, session(owner), "Notes");
    await post(
      r,
      slack.linkShared({
        channel: slack.addChannel([a], { is_private: true }),
        user: a,
        urls: [link(pub.item.id)],
      }),
    );
    const res = await r.hub.app.request(`/api/items/${pub.item.id}/audit`, { headers: session(owner) });
    const body = (await res.json()) as { events: { action: string; outcome: string }[] };
    expect(body.events.some((e) => e.action === "slack.unfurl" && e.outcome === "allowed")).toBe(true);
  });
  it("unfurls show the renamed title for working items while confidential items remain restricted (N20 / S3/S4)", async () => {
    const r = rig();
    const owner = email("rename-unfurl-owner");
    const a = slack.addUser(owner);
    const ch = slack.addChannel([a], { is_private: true });

    const workingId = await item(r, owner, { title: "Old Working Title" });
    const confId = await item(r, owner, { title: "Old Confidential Title", dataClass: "confidential" });

    // Rename both items.
    expect(
      (
        await r.hub.app.request(
          `/api/items/${workingId}`,
          json("PATCH", { title: "New Working Title" }, session(owner)),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await r.hub.app.request(
          `/api/items/${confId}`,
          json("PATCH", { title: "New Confidential Title" }, session(owner)),
        )
      ).status,
    ).toBe(200);

    // Working item unfurls with the new title.
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [link(workingId)] }));
    const workingCard = JSON.stringify(slack.unfurls.at(-1)?.unfurls[link(workingId)]);
    expect(workingCard).toContain("New Working Title");
    expect(workingCard).not.toContain("Old Working Title");

    // Confidential item still unfurls as restricted (S3/S4/S10).
    await post(r, slack.linkShared({ channel: ch, user: a, urls: [link(confId)] }));
    expect(slack.unfurls.at(-1)?.unfurls[link(confId)]).toEqual(RESTRICTED_UNFURL);
    expect(JSON.stringify(slack.unfurls.at(-1)?.unfurls[link(confId)])).not.toContain("Confidential");
  });
});
