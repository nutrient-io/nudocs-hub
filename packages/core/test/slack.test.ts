// The Slack seam in core: the signature verifier, the Web API client against the fake
// Slack, slackFromEnv, and the audience check against real Postgres. Nothing here calls Slack.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkItemAudience,
  deleteItem,
  publishItem,
  SlackApiError,
  SlackConfigError,
  SlackSignatureVerifier,
  SlackWebClient,
  setGrant,
  setGrantForEmail,
  setLinkMode,
  signSlackRequest,
  slackFromEnv,
  slackOutcomeUnknown,
  slackPermanentRefusal,
  type UserPrincipal,
} from "../src/index.js";
import { FakeSlack } from "./fake-slack.js";
import { makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

describe("SlackSignatureVerifier", () => {
  const secret = "test_signing_secret_0123456789";
  const now = 1_800_000_000_000;
  const v = new SlackSignatureVerifier(secret, { now: () => now });
  const body = new TextEncoder().encode('{"type":"event_callback"}');
  const headersFor = (b: Uint8Array, ts = now / 1000) => {
    const h = signSlackRequest(secret, b, ts);
    return { signature: h["X-Slack-Signature"], timestamp: h["X-Slack-Request-Timestamp"] };
  };

  it("accepts Slack's v0 signature within five minutes either side", () => {
    expect(v.check(headersFor(body), body)).toEqual({ ok: true });
    expect(v.check(headersFor(body, now / 1000 - 300), body)).toEqual({ ok: true });
    expect(v.check(headersFor(body, now / 1000 + 300), body)).toEqual({ ok: true });
  });

  it("refuses a changed body, another secret, an old or future timestamp, and malformed headers", () => {
    const h = headersFor(body);
    expect(v.check(h, new TextEncoder().encode('{"type":"event_callback" }'))).toEqual({
      ok: false,
      reason: "signature_mismatch",
    });
    const other = signSlackRequest("another_secret", body, now / 1000);
    expect(v.check({ signature: other["X-Slack-Signature"], timestamp: h.timestamp }, body)).toEqual({
      ok: false,
      reason: "signature_mismatch",
    });
    expect(v.check(headersFor(body, now / 1000 - 301), body)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(v.check(headersFor(body, now / 1000 + 301), body)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(v.check({ signature: null, timestamp: h.timestamp }, body)).toEqual({
      ok: false,
      reason: "missing_headers",
    });
    expect(v.check({ signature: h.signature, timestamp: "12a" }, body)).toEqual({
      ok: false,
      reason: "bad_timestamp",
    });
    expect(v.check({ signature: h.signature.replace("v0=", "v1="), timestamp: h.timestamp }, body)).toEqual({
      ok: false,
      reason: "bad_signature_format",
    });
    // A signature for the right body under a different timestamp does not carry over.
    const shifted = headersFor(body, now / 1000 - 1);
    expect(v.check({ signature: shifted.signature, timestamp: h.timestamp }, body)).toEqual({
      ok: false,
      reason: "signature_mismatch",
    });
  });
});

describe("SlackWebClient against the fake Slack", () => {
  let slack: FakeSlack;
  let client: SlackWebClient;
  beforeAll(async () => {
    slack = await new FakeSlack().start();
    client = new SlackWebClient({ token: slack.token, baseUrl: `${slack.url}/api` });
  });
  afterAll(async () => slack.stop());

  it("follows member and user pages, and cuts at the limit", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => slack.addUser(`p${i}@nutrient.io`));
    const ch = slack.addChannel(ids);
    const all = await client.conversationMembers(ch, 1000);
    expect(all).toEqual({ members: ids, complete: true });
    expect(slack.calls("conversations.members").map((c) => c.args.limit)).toEqual(["200", "200", "200"]);
    expect(await client.conversationMembers(ch, 300)).toEqual({
      members: ids.slice(0, 300),
      complete: false,
    });
    const listed = await client.listUsers();
    expect(listed.complete).toBe(true);
    expect(listed.users.map((u) => u.id)).toEqual([...slack.users.keys()]);
    expect(listed.users.find((u) => u.id === ids[0])).toMatchObject({
      email: "p0@nutrient.io",
      teamId: slack.teamId,
      isGuest: false,
    });
  });

  it("reads the four shared flags and the member count", async () => {
    const u = slack.addUser("x@nutrient.io");
    expect(await client.conversationInfo(slack.addChannel([u]))).toMatchObject({
      shared: false,
      numMembers: 1,
    });
    for (const f of ["is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared"]) {
      expect((await client.conversationInfo(slack.addChannel([u], { [f]: true }))).shared).toBe(true);
    }
  });

  it("takes a conversation for public unless Slack marks it private", async () => {
    const u = slack.addUser("y@nutrient.io");
    expect((await client.conversationInfo(slack.addChannel([u]))).isPublic).toBe(true);
    for (const f of ["is_private", "is_im", "is_mpim"]) {
      expect((await client.conversationInfo(slack.addChannel([u], { [f]: true }))).isPublic).toBe(false);
    }
  });

  it("tells refusals that cannot change from failures that may pass", () => {
    const failed = (kind: SlackApiError["kind"], code: string | null, status = 200) =>
      new SlackApiError("chat.postMessage", kind, code, status, "slack chat.postMessage: failed");
    for (const code of ["channel_not_found", "not_in_channel"]) {
      expect(slackPermanentRefusal(failed("not_found", code))).toEqual({ scope: "conversation", code });
    }
    for (const code of ["is_archived", "thread_not_found"]) {
      expect(slackPermanentRefusal(failed("rejected", code))).toEqual({ scope: "conversation", code });
    }
    for (const code of ["invalid_blocks", "message_not_found", "cant_update_message"]) {
      expect(slackPermanentRefusal(failed("rejected", code))).toEqual({ scope: "message", code });
    }
    // An outage, a rate limit, a refused token, an unlisted code and a non-Slack error may all pass later.
    expect(slackPermanentRefusal(failed("unavailable", null, 500))).toBeNull();
    expect(slackPermanentRefusal(failed("rate_limited", "ratelimited", 429))).toBeNull();
    expect(slackPermanentRefusal(failed("auth", "invalid_auth"))).toBeNull();
    expect(slackPermanentRefusal(failed("rejected", "internal_error"))).toBeNull();
    expect(slackPermanentRefusal(new Error("is_archived"))).toBeNull();
  });

  it("says which failed posts leave the outcome unknown (Slack may have taken them)", async () => {
    const failed = (kind: SlackApiError["kind"], code: string | null, status = 200) =>
      new SlackApiError("chat.postMessage", kind, code, status, "slack chat.postMessage: failed");
    for (const code of [
      "internal_error",
      "fatal_error",
      "service_unavailable",
      "request_timeout",
      "unknown_error",
    ]) {
      expect(slackOutcomeUnknown(failed("rejected", code)), code).toBe(true);
    }
    expect(slackOutcomeUnknown(failed("unavailable", null, 500))).toBe(true);
    expect(slackOutcomeUnknown(new Error("anything"))).toBe(true);
    // Answers that establish nothing was posted.
    expect(slackOutcomeUnknown(failed("not_found", "not_in_channel"))).toBe(false);
    expect(slackOutcomeUnknown(failed("auth", "invalid_auth"))).toBe(false);
    expect(slackOutcomeUnknown(failed("rate_limited", "ratelimited", 429))).toBe(false);
    expect(slackOutcomeUnknown(failed("rejected", "invalid_blocks"))).toBe(false);
    expect(slackOutcomeUnknown(failed("rejected", "is_archived"))).toBe(false);
    // The client's parsing: an ok: false answer with no code becomes unknown_error.
    slack.failNext("chat.postMessage", { error: "" });
    const err = await client.postMessage("C0NOWHERE", { text: "x", blocks: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    expect((err as SlackApiError).code).toBe("unknown_error");
    expect(slackOutcomeUnknown(err)).toBe(true);
  });

  it("sorts failures by kind and never puts the token in a message", async () => {
    slack.echoSecrets = true;
    try {
      let clockMs = 1_000_000;
      const clockedClient = new SlackWebClient({
        token: slack.token,
        baseUrl: `${slack.url}/api`,
        now: () => clockMs,
      });
      const kinds: string[] = [];
      const messages: string[] = [];
      const attempt = async (f: () => Promise<unknown>) => {
        try {
          await f();
          kinds.push("ok");
        } catch (err) {
          kinds.push((err as SlackApiError).kind);
          messages.push((err as Error).message);
        }
      };
      await attempt(() => clockedClient.conversationInfo("CNOPE"));
      slack.failNext("users.info", { status: 429 });
      await attempt(() => clockedClient.userInfo("U1"));
      const callsAfter429 = slack.calls("users.info").length;
      // During the 1s `Retry-After` cooldown, the shared client refuses locally with 0 HTTP calls:
      slack.failNext("users.info", { status: 503 });
      await attempt(() => clockedClient.userInfo("U1"));
      expect(slack.calls("users.info").length).toBe(callsAfter429);
      // After the cooldown expires, the next call reaches Slack and observes the queued 503:
      clockMs += 1_001;
      await attempt(() => clockedClient.userInfo("U1"));
      slack.failNext("chat.unfurl", { error: "cannot_unfurl_url" });
      await attempt(() => clockedClient.unfurl({ channel: "C1", ts: "1.2" }, {}));
      await attempt(() =>
        new SlackWebClient({ token: "xoxb-wrong-token", baseUrl: `${slack.url}/api` }).userInfo("U1"),
      );
      expect(kinds).toEqual(["not_found", "rate_limited", "rate_limited", "unavailable", "rejected", "auth"]);
      for (const m of messages) {
        expect(m).not.toContain(slack.token);
        expect(m).not.toContain("xoxb-wrong-token");
        expect(m).not.toMatch(/xox[a-z]-/);
      }
      expect(messages[4]).toContain("cannot_unfurl_url");
    } finally {
      slack.echoSecrets = false;
    }
  });

  it("sends chat.unfurl to the message with the unfurls as JSON", async () => {
    await client.unfurl({ channel: "C9", ts: "9.9" }, { "https://x/i/1": { blocks: [{ type: "divider" }] } });
    expect(slack.unfurls.at(-1)).toEqual({
      channel: "C9",
      ts: "9.9",
      unfurls: { "https://x/i/1": { blocks: [{ type: "divider" }] } },
    });
  });
});

describe("slackFromEnv", () => {
  it("names what is missing and never a value", () => {
    const secret = "xoxb-should-not-appear-1234";
    try {
      slackFromEnv({ SLACK_BOT_TOKEN: secret, SLACK_API_URL: "ftp://nope" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(SlackConfigError);
      expect((err as Error).message).toBe(
        "Slack configuration: missing SLACK_SIGNING_SECRET; SLACK_API_URL must be an http(s) URL",
      );
      expect((err as Error).message).not.toContain(secret);
    }
    const built = slackFromEnv({ SLACK_BOT_TOKEN: secret, SLACK_SIGNING_SECRET: "s3cret-value" });
    expect(JSON.stringify(built)).not.toContain(secret);
    expect(JSON.stringify(built)).not.toContain("s3cret-value");
    expect(built.api.redact(`x ${secret} y`)).toBe("x [redacted] y");
  });
});

describe("checkItemAudience (S3)", () => {
  const t = useTestDatabase();
  const publish = async (deps: ReturnType<typeof memoryDeps>, owner: UserPrincipal, title = "T") =>
    (
      await publishItem(deps, owner, {
        kind: "html",
        title,
        bytes: new TextEncoder().encode("<p>x</p>"),
        mediaType: "text/html",
      })
    ).item;

  it("answers per email with the access rule: owner, grants, organisation grant and link", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["owner"]);
    const item = await publish(deps, w.owner, "Secret plan");
    const owner = "owner@example.test";
    const newcomer = "newcomer@example.test"; // no hub row yet
    const check = (emails: string[]) => checkItemAudience(t.db, { orgId: w.orgId, itemId: item.id, emails });

    expect(await check([owner.toUpperCase()])).toMatchObject({
      found: true,
      everyoneCanView: true,
      openToOrganisation: false,
      viewers: 1,
      item: { title: "Secret plan", versionNumber: 1, kind: "html" },
    });
    expect(await check([owner, newcomer])).toMatchObject({ everyoneCanView: false, viewers: 1 });

    await setGrantForEmail(deps, w.owner, item.id, { email: "friend@example.test", role: "viewer" });
    expect(await check([owner, "friend@example.test", newcomer])).toMatchObject({
      everyoneCanView: false,
      viewers: 2,
    });
    // Everyone asked about can open it, and it is still not open to the organisation.
    expect(await check([owner, "friend@example.test"])).toMatchObject({
      everyoneCanView: true,
      viewers: 2,
      openToOrganisation: false,
    });

    await setLinkMode(deps, w.owner, item.id, { mode: "organisation" });
    expect(await check([owner, newcomer])).toMatchObject({ everyoneCanView: true, openToOrganisation: true });
    await setLinkMode(deps, w.owner, item.id, { mode: "restricted" });
    expect(await check([newcomer])).toMatchObject({ everyoneCanView: false, openToOrganisation: false });
    await setGrant(deps, w.owner, item.id, { principalType: "org", principalId: w.orgId, role: "viewer" });
    expect(await check([newcomer])).toMatchObject({ everyoneCanView: true, openToOrganisation: true });
  });

  it("does not find a deleted item or one in another organisation", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["owner"]);
    const other = await makeOrg(t.db, ["owner"]);
    const item = await publish(deps, w.owner);
    expect(
      await checkItemAudience(t.db, { orgId: other.orgId, itemId: item.id, emails: ["owner@example.test"] }),
    ).toEqual({ found: false });
    await deleteItem(deps, w.owner, item.id);
    expect(
      await checkItemAudience(t.db, { orgId: w.orgId, itemId: item.id, emails: ["owner@example.test"] }),
    ).toEqual({
      found: false,
    });
  });
});
