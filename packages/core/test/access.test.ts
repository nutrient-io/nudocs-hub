import { describe, expect, it } from "vitest";
import {
  addVersion,
  createAgentToken,
  effectiveRole,
  ForbiddenError,
  getItem,
  InvalidError,
  listItems,
  NotFoundError,
  publishItem,
  readVersionBytes,
  removeGrant,
  resolveAgentToken,
  type Scope,
  setGrant,
  setLinkMode,
  type UserPrincipal,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

async function agentFor(user: UserPrincipal, scopes: Scope[], kind: "delegated" | "service" = "delegated") {
  const created = await createAgentToken(t.db, user, { name: `${kind}-${scopes.join("+")}`, scopes, kind });
  const principal = await resolveAgentToken(t.db, created.rawToken);
  if (!principal) throw new Error("token did not resolve");
  return principal;
}

describe("organisation link mode", () => {
  it("organisation link mode gives same-org users the link role and a service agent nothing", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const outsider = await makeOrg(t.db, ["eve"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Org link"));
    const nuri = await agentFor(w.alice, ["read", "comment", "publish", "share"], "service");

    expect(await effectiveRole(t.db, w.bob, item.id)).toBe("none");
    await setLinkMode(deps, w.alice, item.id, { mode: "organisation", role: "commenter" });

    expect(await effectiveRole(t.db, w.bob, item.id)).toBe("commenter");
    expect((await getItem(deps, w.bob, item.id)).role).toBe("commenter");
    await readVersionBytes(deps, w.bob, item.id, version.id);
    await expect(
      addVersion(deps, w.bob, item.id, { bytes: bytes("x"), mediaType: "text/html" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // Not enumerated: the link role applies to people who have the link.
    expect((await listItems(deps, w.bob)).map((i) => i.id)).not.toContain(item.id);

    // A service agent in the same org gets nothing from the link, and nothing leaks.
    expect(await effectiveRole(t.db, nuri, item.id)).toBe("none");
    await expect(getItem(deps, nuri, item.id)).rejects.toBeInstanceOf(NotFoundError);
    // Another organisation gets nothing either.
    expect(await effectiveRole(t.db, outsider.eve, item.id)).toBe("none");

    // Back to restricted removes it again.
    await setLinkMode(deps, w.alice, item.id, { mode: "restricted" });
    expect(await effectiveRole(t.db, w.bob, item.id)).toBe("none");
  });

  it("a service agent has only its own explicit grants", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("For Nuri"));
    const nuri = await agentFor(w.alice, ["read", "comment"], "service");
    expect(await effectiveRole(t.db, nuri, item.id)).toBe("none");
    await setGrant(deps, w.alice, item.id, {
      principalType: "agent",
      principalId: nuri.agentId,
      role: "viewer",
    });
    expect(await effectiveRole(t.db, nuri, item.id)).toBe("viewer");
    expect((await listItems(deps, nuri)).map((i) => i.id)).toEqual([item.id]);
    // A service agent cannot publish (it cannot own an item).
    await expect(publishItem(deps, nuri, html("by nuri"))).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("delegated agents", () => {
  it("delegated agent without publish cannot publish", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const reader = await agentFor(w.alice, ["read", "comment", "share"]);
    await expect(publishItem(deps, reader, html("nope"))).rejects.toBeInstanceOf(ForbiddenError);
    const [ev] = await t.handle.sql`SELECT outcome, reason, actor_user_id, actor_agent_id FROM audit_events
      WHERE org_id = ${w.orgId} AND action = 'item.publish'`;
    expect(ev).toMatchObject({
      outcome: "denied",
      reason: "missing_scope:publish",
      actor_user_id: w.alice.userId,
      actor_agent_id: reader.agentId,
    });

    // With publish it can, and the person owns the result while the agent is recorded as actor.
    const publisher = await agentFor(w.alice, ["publish"]);
    const { item, version } = await publishItem(deps, publisher, html("by agent"));
    expect(item.ownerUserId).toBe(w.alice.userId);
    expect(version).toMatchObject({ authorUserId: w.alice.userId, actorAgentId: publisher.agentId });
  });

  it("delegated agent can never exceed its user (user is viewer, token has every scope -> still viewer)", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Alice's"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const bobsAgent = await agentFor(w.bob, ["read", "comment", "publish", "share"]);

    expect(await effectiveRole(t.db, bobsAgent, item.id)).toBe("viewer");
    expect((await getItem(deps, bobsAgent, item.id)).role).toBe("viewer");
    await expect(
      addVersion(deps, bobsAgent, item.id, { bytes: bytes("x"), mediaType: "text/html" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a delegated agent's token scopes cap its user's role", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Owner's own"));
    expect(await effectiveRole(t.db, await agentFor(w.alice, ["read"]), item.id)).toBe("viewer");
    expect(await effectiveRole(t.db, await agentFor(w.alice, ["read", "comment"]), item.id)).toBe(
      "commenter",
    );
    expect(await effectiveRole(t.db, await agentFor(w.alice, ["publish"]), item.id)).toBe("editor");
    expect(await effectiveRole(t.db, await agentFor(w.alice, ["share"]), item.id)).toBe("none");
    const commenter = await agentFor(w.alice, ["read", "comment"]);
    await expect(
      addVersion(deps, commenter, item.id, { bytes: bytes("x"), mediaType: "text/html" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    const [ev] = await t.handle
      .sql`SELECT reason FROM audit_events WHERE item_id = ${item.id} AND action = 'version.create' AND outcome = 'denied'`;
    expect(ev?.reason).toBe("token_scope");
  });

  it("agent with share scope but whose user is not owner cannot change grants", async () => {
    const w = await makeOrg(t.db, ["alice", "bob", "carol"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Not bob's"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "editor",
    });
    const bobsAgent = await agentFor(w.bob, ["read", "comment", "publish", "share"]);

    await expect(
      setGrant(deps, bobsAgent, item.id, {
        principalType: "user",
        principalId: w.carol.userId,
        role: "viewer",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setLinkMode(deps, bobsAgent, item.id, { mode: "organisation" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await effectiveRole(t.db, w.carol, item.id)).toBe("none");
    const denials = await t.handle.sql`SELECT action, reason FROM audit_events
      WHERE item_id = ${item.id} AND outcome = 'denied' ORDER BY at, id`;
    expect(denials.map((d) => [d.action, d.reason])).toEqual([
      ["grant.set", "not_owner"],
      ["item.link_mode", "not_owner"],
    ]);

    // Positive control: the owner's agent with `share` can share; without `share` it cannot.
    const alicesSharer = await agentFor(w.alice, ["read", "share"]);
    await setGrant(deps, alicesSharer, item.id, {
      principalType: "user",
      principalId: w.carol.userId,
      role: "viewer",
    });
    expect(await effectiveRole(t.db, w.carol, item.id)).toBe("viewer");
    const alicesPublisher = await agentFor(w.alice, ["read", "publish"]);
    await expect(
      removeGrant(deps, alicesPublisher, item.id, { principalType: "user", principalId: w.carol.userId }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("grants", () => {
  it("setGrant and removeGrant audit before and after, and the owner cannot be removed", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Grants"));
    expect(
      await setGrant(deps, w.alice, item.id, {
        principalType: "user",
        principalId: w.bob.userId,
        role: "viewer",
      }),
    ).toEqual({
      before: null,
      after: "viewer",
    });
    expect(
      await setGrant(deps, w.alice, item.id, {
        principalType: "user",
        principalId: w.bob.userId,
        role: "editor",
      }),
    ).toEqual({
      before: "viewer",
      after: "editor",
    });
    expect(
      await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId }),
    ).toBe(true);
    expect(await effectiveRole(t.db, w.bob, item.id)).toBe("none");

    await expect(
      removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.alice.userId }),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(
      setGrant(deps, w.alice, item.id, {
        principalType: "user",
        principalId: w.alice.userId,
        role: "viewer",
      }),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(
      setGrant(deps, w.alice, item.id, {
        principalType: "user",
        principalId: w.bob.userId,
        role: "owner" as "editor",
      }),
    ).rejects.toBeInstanceOf(InvalidError);
    expect(await effectiveRole(t.db, w.alice, item.id)).toBe("owner");

    const events = await t.handle.sql`SELECT action, detail FROM audit_events
      WHERE item_id = ${item.id} AND action LIKE 'grant.%' ORDER BY at, id`;
    expect(events.map((e) => [e.action, e.detail.before, e.detail.after])).toEqual([
      ["grant.set", null, "viewer"],
      ["grant.set", "viewer", "editor"],
      ["grant.remove", "editor", null],
    ]);
  });

  it("a user with no access cannot change sharing and gets NotFound", async () => {
    const w = await makeOrg(t.db, ["alice", "mallory"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Hidden"));
    await expect(
      setGrant(deps, w.mallory, item.id, {
        principalType: "user",
        principalId: w.mallory.userId,
        role: "editor",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await effectiveRole(t.db, w.mallory, item.id)).toBe("none");
  });
});
