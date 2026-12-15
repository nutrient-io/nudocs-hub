// Additive core functions used by the HTTP API (slice 2): sign-in, invitations, sharing
// view, paged lists, the item audit trail and the token list.
import { describe, expect, it } from "vitest";
import {
  createAgentToken,
  describePrincipal,
  effectiveRole,
  ensureOrg,
  ForbiddenError,
  findUserByEmail,
  getItem,
  InvalidError,
  listAgentTokens,
  listGrants,
  listItemAuditEvents,
  listItemsPage,
  NotFoundError,
  publishItem,
  removeGrantForEmail,
  resolveAgentToken,
  setGrantForEmail,
  signInUser,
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
const asUser = (id: string): UserPrincipal => ({ kind: "user", userId: id });

describe("ensureOrg", () => {
  it("creates the organisation once and returns the same one afterwards, even concurrently", async () => {
    const name = `hub-${Math.random().toString(16).slice(2)}`;
    const results = await Promise.all([1, 2, 3, 4].map(() => ensureOrg(t.db, { name })));
    expect(new Set(results.map((o) => o.id)).size).toBe(1);
    const again = await ensureOrg(t.db, { name });
    expect(again.id).toBe(results[0]?.id);
    const rows = await t.handle.sql`SELECT count(*)::int AS n FROM orgs WHERE name = ${name}`;
    expect(rows[0]?.n).toBe(1);
  });
});

describe("signInUser", () => {
  it("creates the user at first sign-in (lower-cased email), then reuses it", async () => {
    const org = await ensureOrg(t.db, { name: `o-${Math.random()}` });
    const first = await signInUser(t.db, { orgId: org.id, email: "  Alice@Nutrient.IO " });
    expect(first.created).toBe(true);
    expect(first.firstSignIn).toBe(true);
    expect(first.user.email).toBe("alice@nutrient.io");
    expect(first.user.displayName).toBe("alice");
    expect(first.user.signedInAt).toBeInstanceOf(Date);
    const second = await signInUser(t.db, { orgId: org.id, email: "alice@nutrient.io" });
    expect(second).toMatchObject({ created: false, firstSignIn: false });
    expect(second.user.id).toBe(first.user.id);
    const audit = await t.handle.sql`
      SELECT action FROM audit_events WHERE org_id = ${org.id} AND action IN ('user.create','user.sign_in')`;
    expect(audit.map((r) => r.action).sort()).toEqual(["user.create", "user.sign_in"]);
  });

  it("concurrent first sign-ins with one email create exactly one user", async () => {
    const org = await ensureOrg(t.db, { name: `o-${Math.random()}` });
    const all = await Promise.all(
      [1, 2, 3].map(() => signInUser(t.db, { orgId: org.id, email: "race@nutrient.io" })),
    );
    expect(new Set(all.map((r) => r.user.id)).size).toBe(1);
    expect(all.filter((r) => r.firstSignIn).length).toBe(1);
  });

  it("rejects an email without exactly one @", async () => {
    const org = await ensureOrg(t.db, { name: `o-${Math.random()}` });
    await expect(signInUser(t.db, { orgId: org.id, email: "a@b@nutrient.io" })).rejects.toBeInstanceOf(
      InvalidError,
    );
  });
});

describe("setGrantForEmail and removeGrantForEmail", () => {
  it("granting to a never-signed-in email creates an invited user; the grant applies at first sign-in", async () => {
    const w = await makeOrg(t.db, ["owner"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html("Invite"));
    const r = await setGrantForEmail(deps, w.owner, item.id, {
      email: "New.Person@nutrient.io",
      role: "viewer",
    });
    expect(r).toMatchObject({ before: null, after: "viewer", invited: true });
    const invited = await findUserByEmail(t.db, w.orgId, "new.person@nutrient.io");
    expect(invited?.signedInAt).toBeNull();
    expect(invited?.invitedByUserId).toBe(w.owner.userId);

    const signedIn = await signInUser(t.db, { orgId: w.orgId, email: "new.person@nutrient.io" });
    expect(signedIn).toMatchObject({ created: false, firstSignIn: true });
    expect(signedIn.user.id).toBe(r.userId);
    expect(await effectiveRole(t.db, asUser(signedIn.user.id), item.id)).toBe("viewer");

    // A second grant to the same email reuses the row.
    const again = await setGrantForEmail(deps, w.owner, item.id, {
      email: "new.person@nutrient.io",
      role: "editor",
    });
    expect(again).toMatchObject({ before: "viewer", after: "editor", invited: false, userId: r.userId });
  });

  it("a stranger gets NotFound and no user row is created", async () => {
    const w = await makeOrg(t.db, ["owner", "stranger"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html("Private"));
    await expect(
      setGrantForEmail(deps, w.stranger, item.id, { email: "probe@nutrient.io", role: "viewer" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await findUserByEmail(t.db, w.orgId, "probe@nutrient.io")).toBeNull();
  });

  it("the owner cannot be granted or removed by email; removing an unknown email returns false", async () => {
    const w = await makeOrg(t.db, ["owner"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html("Owner"));
    await expect(
      setGrantForEmail(deps, w.owner, item.id, { email: "owner@example.test", role: "viewer" }),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(
      removeGrantForEmail(deps, w.owner, item.id, { email: "owner@example.test" }),
    ).rejects.toThrow(/cannot remove the owner/);
    expect(await removeGrantForEmail(deps, w.owner, item.id, { email: "nobody@nutrient.io" })).toBe(false);
  });

  it("removeGrantForEmail removes the grant", async () => {
    const w = await makeOrg(t.db, ["owner", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html("Remove"));
    await setGrantForEmail(deps, w.owner, item.id, { email: "bob@example.test", role: "viewer" });
    expect(await effectiveRole(t.db, w.bob, item.id)).toBe("viewer");
    expect(await removeGrantForEmail(deps, w.owner, item.id, { email: "BOB@example.test" })).toBe(true);
    expect(await effectiveRole(t.db, w.bob, item.id)).toBe("none");
  });
});

describe("listGrants", () => {
  it("shows owner, link mode and grants to the owner; Forbidden for a grantee, NotFound for a stranger", async () => {
    const w = await makeOrg(t.db, ["owner", "editor", "stranger"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html("Grants"));
    await setGrantForEmail(deps, w.owner, item.id, { email: "editor@example.test", role: "editor" });
    await setGrantForEmail(deps, w.owner, item.id, { email: "pending@nutrient.io", role: "viewer" });
    const view = await listGrants(deps, w.owner, item.id);
    expect(view.owner.userId).toBe(w.owner.userId);
    expect(view.linkMode).toBe("restricted");
    expect(view.grants.map((g) => [g.email, g.role, g.signedIn])).toEqual([
      ["editor@example.test", "editor", false],
      ["pending@nutrient.io", "viewer", false],
    ]);
    await expect(listGrants(deps, w.editor, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listGrants(deps, w.stranger, item.id)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("listItemsPage", () => {
  it("pages newest first with an opaque cursor and covers every visible item exactly once", async () => {
    const w = await makeOrg(t.db, ["owner"]);
    const deps = memoryDeps(t.db);
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await publishItem(deps, w.owner, html(`p${i}`))).item.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listItemsPage(deps, w.owner, { limit: 3, ...(cursor ? { cursor } : {}) });
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([...ids].reverse());
  });

  it("rejects limit above 100 and a malformed cursor", async () => {
    const w = await makeOrg(t.db, ["owner"]);
    const deps = memoryDeps(t.db);
    await expect(listItemsPage(deps, w.owner, { limit: 101 })).rejects.toBeInstanceOf(InvalidError);
    await expect(listItemsPage(deps, w.owner, { cursor: "not-a-cursor" })).rejects.toBeInstanceOf(
      InvalidError,
    );
  });
});

describe("listItemAuditEvents", () => {
  it("returns the item's events newest first to the owner only, paged", async () => {
    const w = await makeOrg(t.db, ["owner", "viewer", "stranger"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.owner, html("Audit"));
    await setGrantForEmail(deps, w.owner, item.id, { email: "viewer@example.test", role: "viewer" });
    await expect(getItem(deps, w.stranger, item.id)).rejects.toBeInstanceOf(NotFoundError);
    const first = await listItemAuditEvents(deps, w.owner, item.id, { limit: 2 });
    expect(first.entries.map((e) => e.action)).toEqual(["item.get", "grant.set"]);
    expect(first.entries[0]?.outcome).toBe("denied");
    expect(first.nextCursor).not.toBeNull();
    const rest = await listItemAuditEvents(deps, w.owner, item.id, { cursor: first.nextCursor as string });
    expect(rest.entries.map((e) => e.action)).toEqual(["item.publish"]);
    expect(rest.nextCursor).toBeNull();
    await expect(listItemAuditEvents(deps, w.viewer, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listItemAuditEvents(deps, w.stranger, item.id)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("listAgentTokens and describePrincipal", () => {
  it("lists the person's tokens without the raw value or hash; describes users and agents", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const created = await createAgentToken(t.db, w.alice, {
      name: "cli",
      scopes: ["read"],
      kind: "delegated",
    });
    const list = await listAgentTokens(t.db, w.alice);
    expect(list.map((x) => x.id)).toEqual([created.tokenId]);
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain(created.rawToken.split(".")[2]);
    expect(Object.keys(list[0] ?? {})).not.toContain("tokenHash");
    expect(await listAgentTokens(t.db, w.bob)).toEqual([]);

    const me = await describePrincipal(t.db, w.alice);
    expect(me).toMatchObject({ type: "user", user: { email: "alice@example.test" } });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    const desc = await describePrincipal(t.db, agent as NonNullable<typeof agent>);
    expect(desc).toMatchObject({
      type: "agent",
      agent: { id: created.agentId, kind: "delegated", name: "cli" },
      scopes: ["read"],
      tokenId: created.tokenId,
      actsFor: { id: w.alice.userId },
    });
  });
});
