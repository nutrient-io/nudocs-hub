// The people picker's search (piece 3), through the app against real Postgres
// and a fake Slack (packages/core/test/fake-slack.ts). Nothing here calls Slack.

import { type SlackUser, slackFromEnv } from "@artifact-hub/core";
import { FakeSlack } from "@artifact-hub/core/testing/slack";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  PEOPLE_QUERY_MAX,
  PEOPLE_RESULTS_MAX,
  PEOPLE_SEARCH_WINDOW_MS,
  PEOPLE_SEARCHES_PER_WINDOW,
  PerCallerRate,
  searchPeople,
} from "../src/people.js";
import { createSlackEvents } from "../src/slack.js";
import { baseEnv, devAgent, email, type Hub, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();
let slack: FakeSlack;

beforeAll(async () => {
  slack = await new FakeSlack().start();
});
afterAll(async () => {
  await slack?.stop();
});

/** A hub with Slack configured as server.ts configures it, and its own directory. */
function rig(extra: Partial<Parameters<typeof makeHub>[2]> = {}): Hub {
  const log = { log: () => {}, warn: () => {}, error: () => {} };
  const hubEnv = slack.env();
  const config = loadConfig(baseEnv(hubEnv));
  const { api, verifier } = slackFromEnv(hubEnv);
  const events = createSlackEvents({ config, db: t.db, api, verifier, log });
  return makeHub(t.db, { ...hubEnv, ORG_NAME: config.orgName }, { slackEvents: events, log, ...extra });
}

interface Answer {
  available: boolean;
  people: { email: string; name: string }[];
}

async function search(hub: Hub, who: string, q: string) {
  return hub.app.request(`/api/people?q=${encodeURIComponent(q)}`, { headers: session(who) });
}

async function found(hub: Hub, who: string, q: string): Promise<string[]> {
  const res = await search(hub, who, q);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Answer;
  expect(body.available).toBe(true);
  return body.people.map((p) => p.email);
}

describe("GET /api/people", () => {
  it("finds a Nutrient person by real name, display name or email, and fills in the email", async () => {
    const hub = rig();
    const me = email("searcher");
    const tag = `zq${Date.now().toString(36)}`;
    const byName = `${tag}-a@nutrient.io`;
    const byDisplay = `${tag}-b@nutrient.io`;
    slack.addUser(byName, { real_name: "Margarethe Okonkwo", profile: { real_name: "Margarethe Okonkwo" } });
    slack.addUser(byDisplay, { real_name: "P. Lindqvist", profile: { display_name: "pernilla-docs" } });

    const res = await search(hub, me, "margarethe");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      available: true,
      people: [{ email: byName, name: "Margarethe Okonkwo" }],
    });
    expect(await found(hub, me, "PERNILLA")).toEqual([byDisplay]);
    expect(await found(hub, me, `${tag}-b@nutr`)).toEqual([byDisplay]);
    expect(await found(hub, me, "okonk")).toEqual([byName]);
  });

  it("lists only Nutrient people (S2): no guest, bot, deactivated member, stranger, other workspace or outside address", async () => {
    const hub = rig();
    const me = email("searcher");
    const name = `Xanthippe${Date.now().toString(36)}`;
    const person = email("xan-person");
    const p = { profile: { real_name: name, display_name: name } };
    slack.addUser(person, { real_name: name, ...p });
    slack.addUser(email("xan-guest"), { real_name: name, is_restricted: true, ...p });
    slack.addUser(email("xan-single"), { real_name: name, is_ultra_restricted: true, ...p });
    slack.addUser(email("xan-bot"), { real_name: name, is_bot: true, ...p });
    slack.addUser(email("xan-gone"), { real_name: name, deleted: true, ...p });
    slack.addUser(email("xan-stranger"), { real_name: name, is_stranger: true, ...p });
    slack.addUser(email("xan-other-team"), { real_name: name, team_id: "T0OTHER99", ...p });
    slack.addUser(`xan.outside.${Date.now().toString(36)}@example.com`, { real_name: name, ...p });
    slack.addUser(null, { real_name: name, ...p });

    expect(await found(hub, me, name)).toEqual([person]);
  });

  it("lists nobody for a query under two characters, and refuses one that is too long", async () => {
    const hub = rig();
    const me = email("searcher");
    slack.addUser(email("q-short"));
    expect(await found(hub, me, "q")).toEqual([]);
    expect(await found(hub, me, "  ")).toEqual([]);
    const missing = await hub.app.request("/api/people", { headers: session(me) });
    expect(((await missing.json()) as Answer).people).toEqual([]);
    const long = await search(hub, me, "a".repeat(PEOPLE_QUERY_MAX + 1));
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: { code: string } }).error.code).toBe("invalid");
  });

  it("falls back to registered Postgres org users without Slack, and asks Slack nothing", async () => {
    const hub = makeHub(t.db);
    const before = slack.calls("users.list").length;
    const tag = `pg${Date.now().toString(36)}`;
    const alice = `${tag}-alice@nutrient.io`;
    const bob = `${tag}-bob@nutrient.io`;
    // First sign-in creates both users in Postgres for this organisation.
    expect((await hub.app.request("/api/me", { headers: session(alice) })).status).toBe(200);
    expect((await hub.app.request("/api/me", { headers: session(bob) })).status).toBe(200);

    const res = await search(hub, alice, `${tag}-b`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Answer;
    expect(body.available).toBe(true);
    expect(body.people.map((p) => p.email)).toEqual([bob]);
    expect(slack.calls("users.list").length).toBe(before);
  });

  it("/api/config advertises people_search both with Slack and with the Postgres directory fallback", async () => {
    const who = session(email("config"));
    const withSlack = (await (await rig().app.request("/api/config", { headers: who })).json()) as {
      people_search: boolean;
    };
    expect(withSlack.people_search).toBe(true);
    const without = (await (await makeHub(t.db).app.request("/api/config", { headers: who })).json()) as {
      people_search: boolean;
    };
    expect(without.people_search).toBe(true);
  });

  it("is for people only: an agent token is refused, and so is a request that is not signed in", async () => {
    const hub = rig();
    const owner = email("owner");
    const agent = await hub.app.request("/api/cli/people?q=owner", {
      headers: devAgent(owner, ["read", "share"]),
    });
    expect(agent.status).toBe(403);
    expect(((await agent.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    const anonymous = await hub.app.request("/api/people?q=owner");
    expect(anonymous.status).toBe(401);
  });

  it("does not audit a search", async () => {
    const hub = rig();
    const me = email("searcher");
    slack.addUser(email("audit-target"));
    await found(hub, me, "audit"); // the first request creates the person's row (user.create)
    const count = async () =>
      ((await t.db.$client`SELECT count(*)::int AS n FROM audit_events`) as unknown as { n: number }[])[0]?.n;
    const before = await count();
    expect((await found(hub, me, "audit-target")).length).toBe(1);
    expect(await count()).toBe(before);
  });

  it("bounds searches per person: the one over the bound is a 429 with Retry-After, and nobody else is affected", async () => {
    let now = 1_000_000;
    const hub = rig({
      peopleRate: new PerCallerRate(PEOPLE_SEARCHES_PER_WINDOW, PEOPLE_SEARCH_WINDOW_MS, () => now),
    });
    const me = email("busy");
    const other = email("calm");
    for (let i = 0; i < PEOPLE_SEARCHES_PER_WINDOW; i++)
      expect((await search(hub, me, "ab")).status).toBe(200);
    now += 4000;
    const refused = await search(hub, me, "ab");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("6");
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("too_many_searches");
    expect((await search(hub, other, "ab")).status).toBe(200);
    now += 6000;
    expect((await search(hub, me, "ab")).status).toBe(200);
  });

  it("sweeps the directory once for many searches", async () => {
    const hub = rig();
    const me = email("searcher");
    const before = slack.calls("users.list").length;
    await found(hub, me, "aa");
    const afterFirst = slack.calls("users.list").length;
    expect(afterFirst).toBeGreaterThan(before);
    await found(hub, me, "bb");
    await found(hub, me, "cc");
    expect(slack.calls("users.list").length).toBe(afterFirst);
  });
});

describe("searchPeople", () => {
  const user = (id: string, realName: string, displayName: string, mail: string | null): SlackUser => ({
    id,
    teamId: "T1",
    deleted: false,
    isBot: false,
    isGuest: false,
    isStranger: false,
    email: mail,
    realName,
    displayName,
  });
  const emailOf = (u: SlackUser) => u.email;

  it("puts names and emails that start with the query first, then orders by name", () => {
    const members = [
      user("U1", "Joanna Smith", "jo", "joanna@nutrient.io"),
      user("U2", "Ann Lee", "annl", "ann@nutrient.io"),
      user("U3", "Anna Berg", "", "aberg@nutrient.io"),
      user("U4", "Brianna Cole", "", "bcole@nutrient.io"),
    ];
    expect(searchPeople(members, emailOf, "ann").map((p) => p.email)).toEqual([
      "ann@nutrient.io",
      "aberg@nutrient.io",
      "bcole@nutrient.io",
      "joanna@nutrient.io",
    ]);
    // A later word of a name counts as a start.
    expect(searchPeople(members, emailOf, "berg").map((p) => p.email)).toEqual(["aberg@nutrient.io"]);
  });

  it("returns at most the limit, one entry per email, and the display name when there is no real name", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      user(`U${i}`, `Sam Number${String(i).padStart(2, "0")}`, "", `sam${i}@nutrient.io`),
    );
    expect(searchPeople(many, emailOf, "sam")).toHaveLength(PEOPLE_RESULTS_MAX);
    const twice = [user("U1", "", "dee", "dee@nutrient.io"), user("U2", "Dee Two", "", "dee@nutrient.io")];
    const out = searchPeople(twice, emailOf, "dee");
    expect(out).toHaveLength(1);
    expect(searchPeople([user("U1", "", "dee", "dee@nutrient.io")], emailOf, "dee")).toEqual([
      { email: "dee@nutrient.io", name: "dee" },
    ]);
  });

  it("skips anyone emailOf refuses", () => {
    const members = [
      user("U1", "Kit One", "", "kit1@nutrient.io"),
      user("U2", "Kit Two", "", "kit2@nutrient.io"),
    ];
    expect(searchPeople(members, (u) => (u.id === "U2" ? null : u.email), "kit")).toEqual([
      { email: "kit1@nutrient.io", name: "Kit One" },
    ]);
  });
});
