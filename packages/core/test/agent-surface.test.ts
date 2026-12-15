// Core behaviour added for the agent surface (slice 3): sharing on publish, the opt-in
// audit of explicit metadata reads, updateSharing, and reading the current version with a
// size limit.

import { describe, expect, it } from "vitest";
import {
  addVersion,
  createAgentToken,
  ForbiddenError,
  getItem,
  InvalidError,
  listGrants,
  listItems,
  NotFoundError,
  publishItem,
  readVersionBytes,
  resolveAgentToken,
  type Scope,
  TooLargeError,
  type UserPrincipal,
  updateSharing,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

async function agentFor(user: UserPrincipal, scopes: Scope[]) {
  const created = await createAgentToken(t.db, user, { name: scopes.join("+"), scopes, kind: "delegated" });
  const principal = await resolveAgentToken(t.db, created.rawToken);
  if (!principal) throw new Error("token did not resolve");
  return principal;
}

async function auditFor(itemId: string) {
  return t.handle.sql<
    { action: string; outcome: string; reason: string | null; actor_agent_id: string | null }[]
  >`SELECT action, outcome, reason, actor_agent_id FROM audit_events WHERE item_id = ${itemId} ORDER BY at, id`;
}

async function countItems(orgId: string): Promise<number> {
  const [row] = await t.handle.sql<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM items WHERE org_id = ${orgId}`;
  return row?.n ?? -1;
}

describe("publish with share", () => {
  it("writes the grants and link mode in the publish transaction, with their usual audit rows", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const agent = await agentFor(w.alice, ["publish", "share"]);
    const { item, sharing } = await publishItem(deps, agent, {
      ...html("Shared on publish"),
      share: {
        people: [
          { email: "BOB@example.test", role: "commenter" },
          { email: "carol@example.test", role: "viewer" },
        ],
        organisation: "viewer",
      },
    });
    expect(item.linkMode).toBe("organisation");
    expect(item.linkRole).toBe("viewer");
    expect(sharing?.granted.map((g) => [g.email, g.after, g.invited])).toEqual([
      ["bob@example.test", "commenter", false],
      ["carol@example.test", "viewer", true],
    ]);
    expect((await getItem(deps, w.bob, item.id)).role).toBe("commenter");
    const events = await auditFor(item.id);
    expect(events.map((e) => e.action)).toEqual([
      "item.publish",
      "user.invite",
      "grant.set",
      "grant.set",
      "item.link_mode",
    ]);
    expect(events.every((e) => e.outcome === "allowed" && e.actor_agent_id === agent.agentId)).toBe(true);
  });

  it("a token without the share scope is refused before anything is created, and the denial is audited", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const agent = await agentFor(w.alice, ["publish"]);
    const err = await publishItem(deps, agent, {
      ...html("No share scope"),
      share: { organisation: "viewer" },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(await countItems(w.orgId)).toBe(0);
    expect(deps.blobs.size).toBe(0);
    const denials = await t.handle.sql<{ reason: string; actor_agent_id: string }[]>`
      SELECT reason, actor_agent_id FROM audit_events
      WHERE org_id = ${w.orgId} AND action = 'item.publish' AND outcome = 'denied'`;
    expect(denials).toEqual([{ reason: "missing_scope:share", actor_agent_id: agent.agentId }]);
    // The same token publishes fine without share, and the item stays private.
    const ok = await publishItem(deps, agent, html("Private"));
    expect(ok.item.linkMode).toBe("restricted");
    expect(ok.sharing).toBeNull();
  });

  it("invalid share input rolls the whole publish back (and the owner cannot share with themself)", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    for (const share of [
      { people: [{ email: "not-an-email", role: "viewer" as const }] },
      { people: [{ email: "bob@example.test", role: "owner" as never }] },
      {
        people: [
          { email: "bob@example.test", role: "viewer" as const },
          { email: "Bob@example.test", role: "editor" as const },
        ],
      },
      { people: [{ email: "alice@example.test", role: "viewer" as const }] },
      {},
    ]) {
      await expect(publishItem(deps, w.alice, { ...html("Bad share"), share })).rejects.toBeInstanceOf(
        InvalidError,
      );
    }
    expect(await countItems(w.orgId)).toBe(0);
    const [users] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM users WHERE org_id = ${w.orgId} AND email = 'bob@example.test'`;
    expect(users?.n).toBe(0);
  });
});

describe("getItem audit opt-in", () => {
  it("writes an allowed item.get only when asked; internal lookups add nothing", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const agent = await agentFor(w.alice, ["publish"]);
    const { item, version } = await publishItem(deps, agent, html("Audited read"));
    await getItem(deps, agent, item.id);
    expect((await auditFor(item.id)).map((e) => e.action)).toEqual(["item.publish"]);
    await getItem(deps, agent, item.id, { audit: true });
    await addVersion(deps, agent, item.id, { bytes: bytes("<p>2</p>"), mediaType: "text/html" });
    await readVersionBytes(deps, agent, item.id, version.id);
    const events = await auditFor(item.id);
    expect(events.map((e) => [e.action, e.outcome])).toEqual([
      ["item.publish", "allowed"],
      ["item.get", "allowed"],
      ["version.create", "allowed"],
      ["item.open", "allowed"],
    ]);
    expect(events[1]?.actor_agent_id).toBe(agent.agentId);
  });

  it("a denial is still audited once, with or without the opt-in", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Private"));
    await expect(getItem(deps, w.bob, item.id, { audit: true })).rejects.toBeInstanceOf(NotFoundError);
    const events = await auditFor(item.id);
    expect(events.map((e) => [e.action, e.outcome, e.reason])).toEqual([
      ["item.publish", "allowed", null],
      ["item.get", "denied", "no_access"],
    ]);
  });
});

describe("updateSharing", () => {
  it("applies grants, removals and link mode together, or none of them", async () => {
    const w = await makeOrg(t.db, ["alice", "bob", "carol"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Bulk"));
    const r = await updateSharing(deps, w.alice, item.id, {
      people: [{ email: "bob@example.test", role: "viewer" }],
      organisation: "commenter",
    });
    expect(r.granted).toHaveLength(1);
    expect(r.link).toEqual({ mode: "organisation", role: "commenter" });

    // Removing the owner fails, so the grant to carol in the same call must not stick.
    await expect(
      updateSharing(deps, w.alice, item.id, {
        people: [{ email: "carol@example.test", role: "editor" }],
        removePeople: ["alice@example.test"],
      }),
    ).rejects.toBeInstanceOf(InvalidError);
    const s = await listGrants(deps, w.alice, item.id);
    expect(s.grants.map((g) => g.email)).toEqual(["bob@example.test"]);

    const off = await updateSharing(deps, w.alice, item.id, {
      removePeople: ["bob@example.test", "nobody@example.test"],
      organisation: "off",
    });
    expect(off.removed).toEqual([
      { email: "bob@example.test", removed: true },
      { email: "nobody@example.test", removed: false },
    ]);
    expect(off.link).toEqual({ mode: "restricted", role: null });
    expect((await listItems(deps, w.bob)).map((i) => i.id)).not.toContain(item.id);
    await expect(updateSharing(deps, w.alice, item.id, {})).rejects.toBeInstanceOf(InvalidError);
  });

  it("needs the owner or a share-scoped token; a stranger gets NotFound", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Gate"));
    const noShare = await agentFor(w.alice, ["publish"]);
    await expect(updateSharing(deps, noShare, item.id, { organisation: "viewer" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(updateSharing(deps, w.bob, item.id, { organisation: "viewer" })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const withShare = await agentFor(w.alice, ["read", "share"]);
    expect((await updateSharing(deps, withShare, item.id, { organisation: "viewer" })).link?.mode).toBe(
      "organisation",
    );
  });
});

describe("readVersionBytes", () => {
  it("null version means current; maxBytes refuses before auditing or reading", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Current"));
    const v2 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>v2</p>"),
      mediaType: "text/html",
    });
    const read = await readVersionBytes(deps, w.alice, item.id, null, "original", "download");
    expect(read.versionId).toBe(v2.id);
    expect(text(read.bytes)).toBe("<p>v2</p>");
    const err = await readVersionBytes(deps, w.alice, item.id, null, "original", "download", {
      maxBytes: 3,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TooLargeError);
    const downloads = (await auditFor(item.id)).filter((e) => e.action === "item.download");
    expect(downloads).toHaveLength(1);
  });
});
