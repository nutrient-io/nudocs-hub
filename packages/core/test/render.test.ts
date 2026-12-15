import { legacyFixtureId } from "./helpers.js";
// Slice 4b: the per-item interactive opt-in, the prepared read that audits only what
// is delivered, and the joined names on item, version and audit views.

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, it } from "vitest";
import {
  addVersion,
  createAgentToken,
  ForbiddenError,
  getItem,
  InvalidError,
  listItemAuditEvents,
  listItems,
  listItemsPage,
  listVersions,
  MIGRATIONS_FOLDER,
  migrateDatabase,
  NotFoundError,
  publishItem,
  readVersionPrepared,
  resolveAgentToken,
  type Scope,
  setGrant,
  setHtmlInteractive,
  type UserPrincipal,
} from "../src/index.js";
import { bytes, createTestDatabase, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (title: string, dataClass: "working" | "confidential" = "working") => ({
  kind: "html" as const,
  title,
  bytes: bytes(`<p>${title}</p>`),
  mediaType: "text/html",
  dataClass,
});

async function agentFor(user: UserPrincipal, scopes: Scope[], name = scopes.join("+")) {
  const created = await createAgentToken(t.db, user, { name, scopes, kind: "delegated" });
  const principal = await resolveAgentToken(t.db, created.rawToken);
  if (!principal) throw new Error("token did not resolve");
  return principal;
}

async function auditFor(itemId: string) {
  return t.handle.sql<
    {
      action: string;
      outcome: string;
      reason: string | null;
      actor_user_id: string | null;
      actor_agent_id: string | null;
      version_id: string | null;
      detail: Record<string, unknown>;
    }[]
  >`SELECT action, outcome, reason, actor_user_id, actor_agent_id, version_id, detail
    FROM audit_events WHERE item_id = ${itemId} ORDER BY at, id`;
}

async function flag(itemId: string): Promise<boolean> {
  const [row] = await t.handle.sql<
    { html_interactive: boolean }[]
  >`SELECT html_interactive FROM items WHERE id = ${itemId}`;
  return row?.html_interactive as boolean;
}

describe("setHtmlInteractive", () => {
  it("the owner in person turns it on and off; each change is audited with before, after and dataClass", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Secret", "confidential"));
    expect(item.htmlInteractive).toBe(false);

    expect(await setHtmlInteractive(deps, w.alice, item.id, true)).toEqual({
      itemId: item.id,
      before: false,
      after: true,
      dataClass: "confidential",
    });
    expect(await flag(item.id)).toBe(true);
    expect((await getItem(deps, w.alice, item.id)).htmlInteractive).toBe(true);
    await setHtmlInteractive(deps, w.alice, item.id, false);
    expect(await flag(item.id)).toBe(false);

    const rows = (await auditFor(item.id)).filter((r) => r.action === "item.render_mode");
    expect(rows).toEqual([
      expect.objectContaining({
        outcome: "allowed",
        actor_user_id: w.alice.userId,
        actor_agent_id: null,
        version_id: item.currentVersionId,
        detail: { before: false, after: true, dataClass: "confidential" },
      }),
      expect.objectContaining({
        outcome: "allowed",
        detail: { before: true, after: false, dataClass: "confidential" },
      }),
    ]);
  });

  it("an editor, a stranger and the owner's own agent (even with share) are refused; nothing changes; each denial is audited", async () => {
    const w = await makeOrg(t.db, ["alice", "bob", "carol"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Secret", "confidential"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "editor",
    });
    const agent = await agentFor(w.alice, ["read", "publish", "share"]);

    await expect(setHtmlInteractive(deps, w.bob, item.id, true)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setHtmlInteractive(deps, w.carol, item.id, true)).rejects.toBeInstanceOf(NotFoundError);
    await expect(setHtmlInteractive(deps, agent, item.id, true)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await flag(item.id)).toBe(false);

    const denials = (await auditFor(item.id)).filter((r) => r.action === "item.render_mode");
    expect(denials.map((r) => [r.outcome, r.reason, r.actor_user_id, r.actor_agent_id])).toEqual([
      ["denied", "not_owner", w.bob.userId, null],
      ["denied", "no_access", w.carol.userId, null],
      ["denied", "owner_in_person_only", w.alice.userId, agent.agentId],
    ]);
  });

  it("an agent is refused with 403 even for an id that does not exist (it learns nothing)", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const agent = await agentFor(w.alice, ["share"]);
    await expect(
      setHtmlInteractive(deps, agent, "itm_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", true),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("non-html items are invalid; customer items cannot be turned interactive (refusal audited), only off", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const pdf = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "Report",
      bytes: bytes("%PDF-1.7"),
      mediaType: "application/pdf",
    });
    await expect(setHtmlInteractive(deps, w.alice, pdf.item.id, true)).rejects.toBeInstanceOf(InvalidError);
    expect((await auditFor(pdf.item.id)).map((r) => r.action)).toEqual(["item.publish"]);

    // The API refuses to create customer items, so the row is changed directly.
    const { item } = await publishItem(deps, w.alice, html("Customer page", "confidential"));
    await t.handle.sql`UPDATE items SET data_class = 'customer' WHERE id = ${item.id}`;
    const err = await setHtmlInteractive(deps, w.alice, item.id, true).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidError);
    expect((err as Error).message).toBe("customer items always render in static mode");
    expect(await flag(item.id)).toBe(false);
    const rows = (await auditFor(item.id)).filter((r) => r.action === "item.render_mode");
    expect(rows.map((r) => [r.outcome, r.reason])).toEqual([["denied", "customer_static_only"]]);

    await t.handle.sql`UPDATE items SET html_interactive = true WHERE id = ${item.id}`;
    await setHtmlInteractive(deps, w.alice, item.id, false);
    expect(await flag(item.id)).toBe(false);
  });

  it("refuses a non-boolean", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("x"));
    await expect(setHtmlInteractive(deps, w.alice, item.id, "yes" as never)).rejects.toBeInstanceOf(
      InvalidError,
    );
  });
});

describe("readVersionPrepared", () => {
  it("audits one allowed read, after preparation, with the extra detail", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Page"));
    const r = await readVersionPrepared(deps, w.alice, item.id, null, {
      purpose: "open",
      prepare: (b, view) => ({ upper: text(b).toUpperCase(), kind: view.kind }),
      auditDetail: () => ({ mode: "static" }),
    });
    expect(r.result).toEqual({ upper: "<P>PAGE</P>", kind: "html" });
    expect(r.versionId).toBe(version.id);
    const opens = (await auditFor(item.id)).filter((x) => x.action === "item.open");
    expect(opens).toEqual([
      expect.objectContaining({
        outcome: "allowed",
        version_id: version.id,
        detail: expect.objectContaining({ role: "original", mode: "static" }),
      }),
    ]);
  });

  it("a failed preparation leaves no allowed row; with a refusal reason it records a denied one", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Page"));
    const boom = new Error("cannot prepare");
    await expect(
      readVersionPrepared(deps, w.alice, item.id, version.id, {
        purpose: "open",
        prepare: () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect((await auditFor(item.id)).filter((x) => x.action === "item.open")).toEqual([]);

    await expect(
      readVersionPrepared(deps, w.alice, item.id, version.id, {
        purpose: "open",
        prepare: () => {
          throw boom;
        },
        refusalReason: (e) => (e === boom ? "cannot_render_static" : null),
      }),
    ).rejects.toBe(boom);
    const opens = (await auditFor(item.id)).filter((x) => x.action === "item.open");
    expect(opens.map((x) => [x.outcome, x.reason, x.version_id])).toEqual([
      ["denied", "cannot_render_static", version.id],
    ]);
  });

  it("accept refuses before anything is read or audited as a read; no access is a denied open", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Page"));
    let prepared = false;
    await expect(
      readVersionPrepared(deps, w.alice, item.id, null, {
        purpose: "open",
        accept: () => {
          throw new InvalidError("not this kind");
        },
        prepare: () => {
          prepared = true;
        },
      }),
    ).rejects.toBeInstanceOf(InvalidError);
    expect(prepared).toBe(false);
    await expect(
      readVersionPrepared(deps, w.bob, item.id, null, { purpose: "open", prepare: () => (prepared = true) }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(prepared).toBe(false);
    const opens = (await auditFor(item.id)).filter((x) => x.action === "item.open");
    expect(opens.map((x) => [x.outcome, x.reason, x.actor_user_id])).toEqual([
      ["denied", "no_access", w.bob.userId],
    ]);
  });
});

describe("joined names", () => {
  it("items carry owner, current version number and updated_at; versions carry author and agent", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Page"));
    expect(item.owner).toEqual({ email: "alice@example.test", name: "alice" });
    expect(item.currentVersionNumber).toBe(1);
    expect(item.updatedAt).toBeInstanceOf(Date);

    const agent = await agentFor(w.alice, ["publish"], "claude-code");
    const v2 = await addVersion(deps, agent, item.id, { bytes: bytes("<p>2</p>"), mediaType: "text/html" });
    expect(v2.author).toEqual({ email: "alice@example.test", name: "alice" });
    expect(v2.agent).toEqual({ id: agent.agentId, name: "claude-code" });

    const got = await getItem(deps, w.alice, item.id);
    expect(got.currentVersionNumber).toBe(2);
    expect(got.updatedAt?.getTime()).toBe(v2.createdAt.getTime());
    expect(got.owner.email).toBe("alice@example.test");

    const versions = await listVersions(deps, w.alice, item.id);
    expect(versions.map((v) => [v.number, v.author.email, v.agent?.name ?? null])).toEqual([
      [1, "alice@example.test", null],
      [2, "alice@example.test", "claude-code"],
    ]);

    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    for (const list of [await listItems(deps, w.bob), (await listItemsPage(deps, w.bob)).entries]) {
      expect(list.map((i) => [i.id, i.owner.email, i.currentVersionNumber, i.role])).toEqual([
        [item.id, "alice@example.test", 2, "viewer"],
      ]);
    }
  });

  it("audit events carry the actor and the agent", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const agent = await agentFor(w.alice, ["publish"], "nightly-bot");
    const { item } = await publishItem(deps, agent, html("Page"));
    const page = await listItemAuditEvents(deps, w.alice, item.id);
    expect(page.entries.map((e) => [e.action, e.actor, e.agent])).toEqual([
      [
        "item.publish",
        { email: "alice@example.test", name: "alice" },
        { id: agent.agentId, name: "nightly-bot" },
      ],
    ]);
  });
});

describe("migration 0004", () => {
  it("adds html_interactive = false to items that already exist", async () => {
    const fresh = await createTestDatabase({ migrate: false });
    const dir = await mkdtemp(join(tmpdir(), "ah-migrations-"));
    try {
      // Apply 0000-0003 only, as a database created before this slice would have.
      await cp(MIGRATIONS_FOLDER, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { tag: string }[] };
      journal.entries = journal.entries.filter((e) => e.tag < "0004");
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(fresh.db, { migrationsFolder: dir });
      await fresh.sql`INSERT INTO orgs (id, org_id, name) VALUES (${legacyFixtureId("org_m")}, ${legacyFixtureId("org_m")}, 'm')`;
      await fresh.sql`INSERT INTO users (id, org_id, email, display_name) VALUES (${legacyFixtureId("usr_m")}, ${legacyFixtureId("org_m")}, 'm@example.test', 'm')`;
      await fresh.sql`INSERT INTO items (id, org_id, kind, title, owner_user_id, data_class)
        VALUES (${legacyFixtureId("itm_m")}, ${legacyFixtureId("org_m")}, 'html', 'Old', ${legacyFixtureId("usr_m")}, 'confidential')`;

      await migrateDatabase(fresh.db);
      const [row] = await fresh.sql<
        { html_interactive: boolean }[]
      >`SELECT html_interactive FROM items WHERE id = ${legacyFixtureId("itm_m")}`;
      expect(row?.html_interactive).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await fresh.drop();
    }
  });
});
