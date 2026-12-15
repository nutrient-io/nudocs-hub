import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { blobKey, storageNamespace } from "../src/blobstore/types.js";
import { legacyId } from "../src/ids.js";
import {
  addVersion,
  type CoreDeps,
  createAgentToken,
  DataClassNotEnabledError,
  DocxEditConflictError,
  deleteItem,
  ForbiddenError,
  getItem,
  getOrBuildRendition,
  InvalidError,
  InvalidPublishUploadToken,
  ITEM_MEDIA_TYPE,
  listItems,
  listVersions,
  loadVersionViews,
  locateVersionBlob,
  NotFoundError,
  prepareUpdateUpload,
  publishItem,
  type RenditionInput,
  type RenditionProducer,
  readUpdateUpload,
  readVersionBytes,
  readVersionPrepared,
  recordItemGet,
  renameItem,
  resolveActor,
  resolveAgentToken,
  restoreVersion,
  searchItemsPage,
  setGrant,
  sha256Hex,
  type UserPrincipal,
} from "../src/index.js";
import { lockStorageKey } from "../src/services/common.js";
import { bytes, fsDeps, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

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

async function share(
  deps: CoreDeps,
  owner: UserPrincipal,
  itemId: string,
  to: UserPrincipal,
  role: "viewer" | "commenter" | "editor",
) {
  await setGrant(deps, owner, itemId, { principalType: "user", principalId: to.userId, role });
}

describe("publish", () => {
  it("publish creates item + v1 + blob + audit", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const data = bytes("<h1>Hello</h1>");
    const { item, version } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "  Hello  ",
      bytes: data,
      mediaType: "text/html",
      message: "first",
    });
    expect(item).toMatchObject({
      title: "Hello",
      kind: "html",
      ownerUserId: w.alice.userId,
      dataClass: "working",
      linkMode: "restricted",
      linkRole: null,
      currentVersionId: version.id,
      role: "owner",
    });
    expect(item.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(version).toMatchObject({
      number: 1,
      parentVersionId: null,
      authorUserId: w.alice.userId,
      actorAgentId: null,
      message: "first",
    });
    expect(version.blobs).toEqual([
      { role: "original", sha256: sha256Hex(data), size: data.byteLength, mediaType: "text/html" },
    ]);
    expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(data) })).toBe(true);

    const sql = t.handle.sql;
    const [blobRow] =
      await sql`SELECT size, media_type, storage_key FROM blobs WHERE org_id = ${w.orgId} AND sha256 = ${sha256Hex(data)}`;
    expect(blobRow).toMatchObject({
      media_type: "text/html",
      storage_key: `${storageNamespace(w.orgId)}/sha256/${sha256Hex(data).slice(0, 2)}/${sha256Hex(data).slice(2, 4)}/${sha256Hex(data)}`,
    });
    const [grantCount] = await sql`SELECT count(*)::int AS n FROM grants WHERE item_id = ${item.id}`;
    expect(grantCount?.n).toBe(0);
    const events = await auditFor(item.id);
    expect(events).toEqual([
      expect.objectContaining({
        action: "item.publish",
        outcome: "allowed",
        actor_user_id: w.alice.userId,
        version_id: version.id,
      }),
    ]);
  });

  it("identical bytes published twice store one blob", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const same = bytes("<p>same bytes</p>");
    const a = await publishItem(deps, w.alice, {
      kind: "html",
      title: "A",
      bytes: same,
      mediaType: "text/html",
    });
    const b = await publishItem(deps, w.bob, {
      kind: "html",
      title: "B",
      bytes: same,
      mediaType: "text/html",
    });
    expect(a.item.id).not.toBe(b.item.id);
    expect(a.version.blobs[0]?.sha256).toBe(b.version.blobs[0]?.sha256);
    const [row] = await t.handle.sql`SELECT count(*)::int AS n FROM blobs WHERE org_id = ${w.orgId}`;
    expect(row?.n).toBe(1);
    expect(deps.blobs.size).toBe(1);
  });

  it("customer data class is refused and audited", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    await expect(
      publishItem(deps, w.alice, { ...html("Customer file"), dataClass: "customer" }),
    ).rejects.toBeInstanceOf(DataClassNotEnabledError);
    const sql = t.handle.sql;
    const [items] = await sql`SELECT count(*)::int AS n FROM items WHERE org_id = ${w.orgId}`;
    expect(items?.n).toBe(0);
    expect(deps.blobs.size).toBe(0);
    const [ev] =
      await sql`SELECT outcome, reason, detail FROM audit_events WHERE org_id = ${w.orgId} AND action = 'item.publish'`;
    expect(ev).toMatchObject({
      outcome: "denied",
      reason: "data_class_not_enabled",
      detail: { dataClass: "customer" },
    });
    // confidential is enabled
    const ok = await publishItem(deps, w.alice, { ...html("Confidential"), dataClass: "confidential" });
    expect(ok.item.dataClass).toBe("confidential");
  });
});

describe("access to a private item", () => {
  it("second user cannot see or read a private item, gets NotFound, and the denial is audited", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Private"));

    await expect(getItem(deps, w.bob, item.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(readVersionBytes(deps, w.bob, item.id, version.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(listVersions(deps, w.bob, item.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await listItems(deps, w.bob)).map((i) => i.id)).not.toContain(item.id);

    // Same error, same message, as for an item that does not exist.
    const missing = await getItem(deps, w.bob, "itm_does-not-exist").catch((e: Error) => e);
    const hidden = await getItem(deps, w.bob, item.id).catch((e: Error) => e);
    expect(hidden).toBeInstanceOf(NotFoundError);
    expect((hidden as Error).message).toBe((missing as Error).message);

    const denials = (await auditFor(item.id)).filter((e) => e.outcome === "denied");
    expect(denials.map((d) => [d.action, d.reason, d.actor_user_id])).toEqual([
      ["item.get", "no_access", w.bob.userId],
      ["item.open", "no_access", w.bob.userId],
      ["version.list", "no_access", w.bob.userId],
      ["item.get", "no_access", w.bob.userId],
    ]);
    // The owner still reads it.
    expect(text((await readVersionBytes(deps, w.alice, item.id, version.id)).bytes)).toBe("<p>Private</p>");
  });

  it("viewer grant allows read but addVersion is Forbidden", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Shared"));
    await share(deps, w.alice, item.id, w.bob, "viewer");

    expect((await getItem(deps, w.bob, item.id)).role).toBe("viewer");
    expect(text((await readVersionBytes(deps, w.bob, item.id, version.id)).bytes)).toBe("<p>Shared</p>");
    await expect(
      addVersion(deps, w.bob, item.id, { bytes: bytes("x"), mediaType: "text/html", message: "nope" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    const denial = (await auditFor(item.id)).find((e) => e.action === "version.create");
    expect(denial).toMatchObject({
      outcome: "denied",
      reason: "insufficient_role",
      actor_user_id: w.bob.userId,
    });
    expect((await listVersions(deps, w.alice, item.id)).length).toBe(1);
  });

  it("commenter cannot addVersion", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Commentable"));
    await share(deps, w.alice, item.id, w.bob, "commenter");
    expect((await getItem(deps, w.bob, item.id)).role).toBe("commenter");
    await expect(
      addVersion(deps, w.bob, item.id, { bytes: bytes("x"), mediaType: "text/html" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("editor can addVersion", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Editable"));
    await share(deps, w.alice, item.id, w.bob, "editor");
    const v2 = await addVersion(deps, w.bob, item.id, {
      bytes: bytes("<p>by bob</p>"),
      mediaType: "text/html",
      message: "bob's edit",
    });
    expect(v2).toMatchObject({ number: 2, authorUserId: w.bob.userId, message: "bob's edit" });
    expect((await getItem(deps, w.alice, item.id)).currentVersionId).toBe(v2.id);
    // The owner did not change.
    expect((await getItem(deps, w.alice, item.id)).ownerUserId).toBe(w.alice.userId);
  });
});

describe("versions", () => {
  it("publish with sharing and extra blobs, then addVersion, write exactly these audit rows", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const original = bytes("<p>audited</p>");
    const { item, version } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Audited",
      bytes: original,
      mediaType: "text/html",
      capabilities: ["state"],
      share: { people: [{ email: "bob@example.test", role: "viewer" }] },
    });
    const v2 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>audited 2</p>"),
      mediaType: "text/html",
      message: "second",
    });
    const events = await auditFor(item.id);
    expect(events.map((e) => [e.action, e.outcome, e.version_id])).toEqual([
      ["item.publish", "allowed", version.id],
      ["grant.set", "allowed", null],
      ["version.create", "allowed", v2.id],
    ]);
    expect(events[0]?.detail).toEqual({
      kind: "html",
      dataClass: "working",
      number: 1,
      sha256: sha256Hex(original),
      blobCount: 2,
    });
    expect(events[2]?.detail).toEqual({
      number: 2,
      parentVersionId: version.id,
      sha256: sha256Hex(bytes("<p>audited 2</p>")),
      // The new version left capabilities out, so it inherits version 1's declaration.
      blobCount: 2,
    });
  });

  it("addVersion increments number and sets parent", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version: v1 } = await publishItem(deps, w.alice, html("Versions"));
    const v2 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>2</p>"),
      mediaType: "text/html",
      message: "two",
    });
    const v3 = await addVersion(deps, w.alice, item.id, { bytes: bytes("<p>3</p>"), mediaType: "text/html" });
    expect([v2.number, v2.parentVersionId]).toEqual([2, v1.id]);
    expect([v3.number, v3.parentVersionId]).toEqual([3, v2.id]);
    // An explicit parent (branching from v1).
    const v4 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>4</p>"),
      mediaType: "text/html",
      parentVersionId: v1.id,
    });
    expect([v4.number, v4.parentVersionId]).toEqual([4, v1.id]);
    // A parent from another item is refused.
    const other = await publishItem(deps, w.alice, html("Other"));
    await expect(
      addVersion(deps, w.alice, item.id, {
        bytes: bytes("x"),
        mediaType: "text/html",
        parentVersionId: other.version.id,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    const list = await listVersions(deps, w.alice, item.id);
    expect(list.map((v) => v.number)).toEqual([1, 2, 3, 4]);
    expect((await getItem(deps, w.alice, item.id)).currentVersionId).toBe(v4.id);
  });

  it("restoreVersion creates a new version pointing at the old blobs", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version: v1 } = await publishItem(deps, w.alice, {
      ...html("Restore me"),
      capabilities: ["state"],
    });
    const v2 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>changed</p>"),
      mediaType: "text/html",
    });
    const v3 = await restoreVersion(deps, w.alice, item.id, v1.id);
    expect(v3.number).toBe(3);
    expect(v3.parentVersionId).toBe(v2.id);
    expect(v3.message).toBe("Restored version 1");
    expect(v3.blobs).toEqual(v1.blobs);
    expect(v3.blobs.map((b) => b.role)).toEqual(["capabilities", "original"]);
    expect(text((await readVersionBytes(deps, w.alice, item.id, v3.id)).bytes)).toBe("<p>Restore me</p>");
    // v1 and v2 are untouched.
    const all = await listVersions(deps, w.alice, item.id);
    expect(all.map((v) => v.id)).toEqual([v1.id, v2.id, v3.id]);
    const ev = (await auditFor(item.id)).find((e) => e.action === "version.restore");
    expect(ev?.detail).toMatchObject({ restoredFromVersionId: v1.id, number: 3 });
  });

  it("readVersionBytes audits open and download as distinct actions", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Audited reads"));
    await readVersionBytes(deps, w.alice, item.id, version.id, "original", "open");
    await readVersionBytes(deps, w.alice, item.id, version.id, "original", "download");
    const reads = (await auditFor(item.id)).filter(
      (e) => e.action.startsWith("item.") && e.action !== "item.publish",
    );
    expect(reads.map((e) => [e.action, e.outcome, e.version_id])).toEqual([
      ["item.open", "allowed", version.id],
      ["item.download", "allowed", version.id],
    ]);
  });
});

describe("listItems", () => {
  it("listItems returns only visible items", async () => {
    const w = await makeOrg(t.db, ["alice", "bob", "carol", "dave"]);
    const deps = memoryDeps(t.db);
    const a1 = (await publishItem(deps, w.alice, html("alice 1"))).item.id;
    const a2 = (await publishItem(deps, w.alice, html("alice 2"))).item.id;
    const b1 = (await publishItem(deps, w.bob, html("bob 1"))).item.id;
    const c1 = (await publishItem(deps, w.carol, html("carol 1"))).item.id;
    const c2 = (await publishItem(deps, w.carol, html("carol 2"))).item.id;
    await share(deps, w.alice, a2, w.bob, "viewer");
    await share(deps, w.carol, c1, w.alice, "editor");
    await setGrant(deps, w.carol, c2, { principalType: "org", principalId: w.orgId, role: "viewer" });
    // An item in another organisation is never visible.
    const other = await makeOrg(t.db, ["eve"]);
    await publishItem(deps, other.eve, html("eve 1"));

    const ids = async (p: UserPrincipal) => (await listItems(deps, p)).map((i) => i.id).sort();
    expect(await ids(w.alice)).toEqual([a1, a2, c1, c2].sort());
    expect(await ids(w.bob)).toEqual([a2, b1, c2].sort());
    expect(await ids(w.carol)).toEqual([c1, c2].sort());
    expect(await ids(w.dave)).toEqual([c2]);
    const roles = Object.fromEntries((await listItems(deps, w.alice)).map((i) => [i.id, i.role]));
    expect(roles).toEqual({ [a1]: "owner", [a2]: "owner", [c1]: "editor", [c2]: "viewer" });
  });
});

describe("deleteItem", () => {
  it("deleteItem purges unshared blobs, keeps shared ones, removes read access for former grantees, and leaves an audit tombstone", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = await fsDeps(t.db);
    try {
      const shared = bytes("<p>shared between items</p>");
      const unique1 = bytes("<p>only in the doomed item v1</p>");
      const unique2 = bytes("<p>only in the doomed item v2</p>");
      const doomed = await publishItem(deps, w.alice, {
        kind: "html",
        title: "Doomed",
        bytes: unique1,
        mediaType: "text/html",
      });
      await addVersion(deps, w.alice, doomed.item.id, { bytes: unique2, mediaType: "text/html" });
      await addVersion(deps, w.alice, doomed.item.id, { bytes: shared, mediaType: "text/html" });
      const survivor = await publishItem(deps, w.bob, {
        kind: "html",
        title: "Survivor",
        bytes: shared,
        mediaType: "text/html",
      });
      await share(deps, w.alice, doomed.item.id, w.bob, "viewer");
      expect(text((await readVersionBytes(deps, w.bob, doomed.item.id, doomed.version.id)).bytes)).toContain(
        "doomed",
      );

      // Only the owner may delete.
      await expect(deleteItem(deps, w.bob, doomed.item.id)).rejects.toBeInstanceOf(ForbiddenError);

      const result = await deleteItem(deps, w.alice, doomed.item.id);
      expect(result).toEqual({
        blobsPurged: 2,
        blobsKept: 1,
        grantsRemoved: 1,
        threadsDeleted: 0,
        commentsDeleted: 0,
        filesDeleted: 0,
        bytesDeleted: 2,
        purgesPending: 0,
        viewerDocumentsQueued: 0,
        viewerDocumentsPending: 0,
      });

      // Unshared bytes are gone from the store and the blobs table; the shared blob survives.
      expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(unique1) })).toBe(false);
      expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(unique2) })).toBe(false);
      expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(shared) })).toBe(true);
      const sql = t.handle.sql;
      const remaining = await sql<{ sha256: string }[]>`SELECT sha256 FROM blobs WHERE org_id = ${w.orgId}`;
      expect(remaining.map((r) => r.sha256)).toEqual([sha256Hex(shared)]);
      expect(text((await readVersionBytes(deps, w.bob, survivor.item.id, survivor.version.id)).bytes)).toBe(
        "<p>shared between items</p>",
      );

      // Former grantee and owner both lose access; the item disappears from lists.
      await expect(readVersionBytes(deps, w.bob, doomed.item.id, doomed.version.id)).rejects.toBeInstanceOf(
        NotFoundError,
      );
      await expect(getItem(deps, w.alice, doomed.item.id)).rejects.toBeInstanceOf(NotFoundError);
      expect((await listItems(deps, w.bob)).map((i) => i.id)).toEqual([survivor.item.id]);
      const [grantRows] = await sql`SELECT count(*)::int AS n FROM grants WHERE item_id = ${doomed.item.id}`;
      expect(grantRows?.n).toBe(0);
      const [tomb] = await sql`SELECT deleted_at FROM items WHERE id = ${doomed.item.id}`;
      expect(tomb?.deleted_at).not.toBeNull();

      const ev = (await auditFor(doomed.item.id)).find(
        (e) => e.action === "item.delete" && e.outcome === "allowed",
      );
      expect(ev).toMatchObject({
        actor_user_id: w.alice.userId,
        detail: { blobsPurged: 2, blobsKept: 1, grantsRemoved: 1 },
      });
    } finally {
      await deps.cleanup();
    }
  });

  it("deleteItem keeps a blob another live item shares", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const shared = bytes("<p>one copy, two items</p>");
    const first = await publishItem(deps, w.alice, {
      kind: "html",
      title: "First",
      bytes: shared,
      mediaType: "text/html",
    });
    const second = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Second",
      bytes: shared,
      mediaType: "text/html",
    });
    const result = await deleteItem(deps, w.alice, first.item.id);
    expect(result).toMatchObject({ blobsPurged: 0, blobsKept: 1, bytesDeleted: 0 });
    expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(shared) })).toBe(true);
    expect(text((await readVersionBytes(deps, w.alice, second.item.id, second.version.id)).bytes)).toBe(
      "<p>one copy, two items</p>",
    );
    // Deleting the last item that holds it purges it.
    expect(await deleteItem(deps, w.alice, second.item.id)).toMatchObject({
      blobsPurged: 1,
      blobsKept: 0,
      bytesDeleted: 1,
    });
    expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(shared) })).toBe(false);
  });

  it("two orgs publishing identical bytes hold two objects", async () => {
    const a = await makeOrg(t.db, ["alice"]);
    const b = await makeOrg(t.db, ["bob"]);
    const deps = memoryDeps(t.db);
    const same = bytes("<p>cross-org identical bytes</p>");
    await publishItem(deps, a.alice, { kind: "html", title: "A", bytes: same, mediaType: "text/html" });
    await publishItem(deps, b.bob, { kind: "html", title: "B", bytes: same, mediaType: "text/html" });
    const sha = sha256Hex(same);
    const rows = await t.handle.sql<{ org_id: string; storage_key: string }[]>`
      SELECT org_id, storage_key FROM blobs WHERE sha256 = ${sha} ORDER BY storage_key`;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.storage_key)).size).toBe(2);
    for (const r of rows) expect(r.storage_key.startsWith(`${storageNamespace(r.org_id)}/`)).toBe(true);
    expect(deps.blobs.size).toBe(2);
    expect(deps.blobs.keys()).toEqual(rows.map((r) => r.storage_key));
  });

  it("deleting in one org never touches another org's object for the same bytes", async () => {
    const a = await makeOrg(t.db, ["alice"]);
    const b = await makeOrg(t.db, ["bob"]);
    const deps = memoryDeps(t.db);
    const same = bytes("<p>cross-org identical bytes, deleted in one</p>");
    const sha = sha256Hex(same);
    const ia = await publishItem(deps, a.alice, {
      kind: "html",
      title: "A",
      bytes: same,
      mediaType: "text/html",
    });
    const ib = await publishItem(deps, b.bob, {
      kind: "html",
      title: "B",
      bytes: same,
      mediaType: "text/html",
    });
    expect(await deleteItem(deps, a.alice, ia.item.id)).toMatchObject({ blobsPurged: 1, bytesDeleted: 1 });
    expect(await deps.blobs.has({ namespace: a.orgId, sha256: sha })).toBe(false);
    expect(await deps.blobs.has({ namespace: b.orgId, sha256: sha })).toBe(true);
    expect(text((await readVersionBytes(deps, b.bob, ib.item.id, ib.version.id)).bytes)).toBe(
      "<p>cross-org identical bytes, deleted in one</p>",
    );
  });
});

describe("canonical version blob media types across shared blobs (M6c Q6)", () => {
  it("derives canonical (item.kind, role) media types instead of leaking the shared blobs.media_type row", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const actor = await resolveActor(deps.db, w.alice);

    // 1. Identical bytes stored first as HTML (text/html), then reused for pdf/docx/xlsx; and vice versa
    //    (raw application/octet-stream first, then html).
    const sharedBytes = bytes("%PDF-1.7\n% shared payload across kinds\n%%EOF\n");
    const firstHtml = await publishItem(deps, w.alice, {
      kind: "html",
      title: "First writer HTML",
      bytes: sharedBytes,
      mediaType: "text/html",
    });
    const [blobRow] = await t.handle.sql<{ media_type: string }[]>`
      SELECT media_type FROM blobs WHERE org_id = ${w.orgId} AND sha256 = ${sha256Hex(sharedBytes)}`;
    expect(blobRow?.media_type).toBe("text/html");

    for (const kind of ["pdf", "docx", "xlsx"] as const) {
      const expected = ITEM_MEDIA_TYPE[kind];
      const published = await publishItem(deps, w.alice, {
        kind,
        title: `Reused as ${kind}`,
        bytes: sharedBytes,
        // Intentionally pass a wrong upload hint too; the shared blobs row already exists as text/html.
        mediaType: "application/octet-stream",
      });

      // The shared blobs row still keeps the first writer's upload hint.
      const [still] = await t.handle.sql<{ media_type: string }[]>`
        SELECT media_type FROM blobs WHERE org_id = ${w.orgId} AND sha256 = ${sha256Hex(sharedBytes)}`;
      expect(still?.media_type).toBe("text/html");

      // loadVersionViews (directly, via publishItem, listVersions, and recordItemGet) uses canonical media type.
      expect(published.version.blobs).toEqual([
        {
          role: "original",
          sha256: sha256Hex(sharedBytes),
          size: sharedBytes.byteLength,
          mediaType: expected,
        },
      ]);
      const directViews = await loadVersionViews(deps.db, published.item.id);
      expect(directViews[0]?.blobs[0]?.mediaType).toBe(expected);
      const listed = await listVersions(deps, w.alice, published.item.id);
      expect(listed[0]?.blobs[0]?.mediaType).toBe(expected);
      const recorded = await recordItemGet(deps, w.alice, published.item.id);
      expect(recorded.versions[0]?.blobs[0]?.mediaType).toBe(expected);

      // locateVersionBlob, readVersionBytes, and readVersionPrepared all return the version's own kind media type.
      const located = await locateVersionBlob(
        deps.db,
        actor,
        "item.open",
        published.item.id,
        published.version.id,
        "original",
      );
      expect(located.mediaType).toBe(expected);

      const read = await readVersionBytes(deps, w.alice, published.item.id, published.version.id);
      expect(read.mediaType).toBe(expected);

      const prepared = await readVersionPrepared(deps, w.alice, published.item.id, published.version.id, {
        purpose: "open",
        prepare: (b) => b.byteLength,
      });
      expect(prepared.mediaType).toBe(expected);

      // getOrBuildRendition passes the canonical media type to the producer.
      const seenInputs: RenditionInput[] = [];
      const producer: RenditionProducer = {
        producer: `test_${kind}`,
        producerVersion: "1",
        external: false,
        supports: (k) => k === kind,
        async produce(input) {
          seenInputs.push(input);
          return { bytes: bytes("# rendered\n"), mediaType: "text/markdown; charset=utf-8" };
        },
      };
      const rendition = await getOrBuildRendition(deps, w.alice, published.item.id, published.version.id, {
        producer,
        dataClasses: ["working"],
      });
      expect(rendition.status).toBe("ready");
      expect(seenInputs).toHaveLength(1);
      expect(seenInputs[0]?.mediaType).toBe(expected);
    }

    // 2. Reverse direction: raw application/octet-stream stored first, then an HTML item with identical bytes.
    const htmlBytes = bytes("<!doctype html><p>identical bytes</p>");
    await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "First writer octet-stream",
      bytes: htmlBytes,
      mediaType: "application/octet-stream",
    });
    const htmlItem = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Second writer HTML",
      bytes: htmlBytes,
      mediaType: "text/html",
    });
    expect(htmlItem.version.blobs[0]?.mediaType).toBe("text/html");
    expect((await readVersionBytes(deps, w.alice, htmlItem.item.id, htmlItem.version.id)).mediaType).toBe(
      "text/html",
    );
    expect(
      (
        await readVersionPrepared(deps, w.alice, htmlItem.item.id, htmlItem.version.id, {
          purpose: "open",
          prepare: (b) => b.byteLength,
        })
      ).mediaType,
    ).toBe("text/html");

    // 3. Canonical JSON roles (capabilities, instant_json) never leak text/html when identical JSON bytes
    //    were stored first as an HTML item; non-canonical extra roles still preserve their stored hint.
    const capJsonBytes = bytes(JSON.stringify({ declared: ["state"] }));
    const instantJsonBytes = bytes(JSON.stringify({ format: "https://pspdfkit.com/instant-json/v1" }));
    await publishItem(deps, w.alice, {
      kind: "html",
      title: "First writer raw cap JSON as HTML",
      bytes: capJsonBytes,
      mediaType: "text/html",
    });
    await publishItem(deps, w.alice, {
      kind: "html",
      title: "First writer raw instant JSON as HTML",
      bytes: instantJsonBytes,
      mediaType: "text/html",
    });
    const withCap = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Declared state",
      bytes: bytes("<p>app</p>"),
      mediaType: "text/html",
      capabilities: ["state"],
    });
    expect(withCap.version.blobs.find((b) => b.role === "capabilities")?.mediaType).toBe("application/json");
    expect(
      (await readVersionBytes(deps, w.alice, withCap.item.id, withCap.version.id, "capabilities")).mediaType,
    ).toBe("application/json");

    const withInstant = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "Saved PDF with instant_json",
      bytes: bytes("%PDF-1.7\n% instant\n%%EOF\n"),
      mediaType: "application/pdf",
      extraBlobs: [{ role: "instant_json", bytes: instantJsonBytes, mediaType: "application/json" }],
    });
    expect(withInstant.version.blobs.find((b) => b.role === "instant_json")?.mediaType).toBe(
      "application/json",
    );
    expect(
      (await readVersionBytes(deps, w.alice, withInstant.item.id, withInstant.version.id, "instant_json"))
        .mediaType,
    ).toBe("application/json");

    const withExtra = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "PDF with non-canonical extra role",
      bytes: bytes("%PDF-1.7\n% extra\n%%EOF\n"),
      mediaType: "application/pdf",
      extraBlobs: [{ role: "html", bytes: bytes("<p>extra role</p>"), mediaType: "text/plain" }],
    });
    expect(withExtra.version.blobs.find((b) => b.role === "html")?.mediaType).toBe("text/plain");
    expect(
      (await readVersionBytes(deps, w.alice, withExtra.item.id, withExtra.version.id, "html")).mediaType,
    ).toBe("text/plain");

    // Confirm first HTML item still reads as text/html even though its bytes were reused by pdf/docx/xlsx.
    expect((await readVersionBytes(deps, w.alice, firstHtml.item.id, firstHtml.version.id)).mediaType).toBe(
      "text/html",
    );
  });

  it("serializes concurrent update-ticket replays with baseVersionId instead of failing stale_base", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const baseDeps = memoryDeps(t.db);
    const created = await createAgentToken(t.db, w.alice, {
      name: "uploader",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("expected agent token to resolve");

    const pub = await publishItem(baseDeps, agent, html("v1"));
    const v2Bytes = bytes("<p>v2 from ticket</p>");
    const prepared = await prepareUpdateUpload(t.db, agent, pub.item.id, {
      fileSize: v2Bytes.byteLength,
      fileSha256: sha256Hex(v2Bytes),
      baseVersionId: pub.version.id,
      message: "v2",
    });
    const ticket = await readUpdateUpload(t.db, prepared.token);

    let atCommit!: () => void;
    const hitCommit = new Promise<void>((r) => {
      atCommit = r;
    });
    let releaseCommit!: () => void;
    const waitCommit = new Promise<void>((r) => {
      releaseCommit = r;
    });

    const depsA: CoreDeps = {
      ...baseDeps,
      hooks: {
        async beforeCommit(op) {
          if (op === "version.create") {
            atCommit();
            await waitCommit;
          }
        },
      },
    };

    const uploadA = addVersion(
      depsA,
      agent,
      pub.item.id,
      {
        bytes: v2Bytes,
        mediaType: "text/html",
        baseVersionId: pub.version.id,
        message: "v2",
      },
      ticket.tokenHash,
    );

    await hitCommit;
    let uploadB: ReturnType<typeof addVersion> | undefined;
    // Wait until upload B is genuinely blocked on upload A's update_upload_tickets row lock in this test DB.
    try {
      const [holderRow] = await t.handle.sql<{ pid: number }[]>`
        SELECT pid::int AS pid
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND state = 'idle in transaction'
          AND pid <> pg_backend_pid()
      `;
      if (!holderRow) throw new Error("could not locate upload A backend PID");
      uploadB = addVersion(
        baseDeps,
        agent,
        pub.item.id,
        {
          bytes: v2Bytes,
          mediaType: "text/html",
          baseVersionId: pub.version.id,
          message: "v2",
        },
        ticket.tokenHash,
      );

      for (let i = 0; ; i++) {
        const [blocked] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND ${holderRow.pid} = ANY(pg_blocking_pids(pid))
            AND query LIKE '%update_upload_tickets%'
        `;
        if ((blocked?.n ?? 0) > 0) break;
        if (i > 2000) throw new Error("upload B never blocked on update_upload_tickets row lock");
        await new Promise((r) => setImmediate(r));
      }
    } catch (err) {
      releaseCommit();
      await Promise.allSettled(uploadB ? [uploadA, uploadB] : [uploadA]);
      throw err;
    } finally {
      releaseCommit();
    }

    const [resA, resB] = await Promise.all([uploadA, uploadB]);
    expect(resA.id).toBe(resB.id);
    expect(resA.number).toBe(2);
    const versions = await listVersions(baseDeps, agent, pub.item.id);
    expect(versions).toHaveLength(2);
  });

  it("enforces the update ticket's baseVersionId in core even when input.baseVersionId is omitted, and audits prepare denials", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const pubCreated = await createAgentToken(t.db, w.alice, {
      name: "uploader",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const readCreated = await createAgentToken(t.db, w.alice, {
      name: "reader",
      scopes: ["read"],
      kind: "delegated",
    });
    const bobReadCreated = await createAgentToken(t.db, w.bob, {
      name: "bob-reader",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, pubCreated.rawToken);
    const reader = await resolveAgentToken(t.db, readCreated.rawToken);
    const bobReader = await resolveAgentToken(t.db, bobReadCreated.rawToken);
    if (!agent || !reader || !bobReader) throw new Error("expected agent tokens to resolve");

    const pub = await publishItem(deps, agent, html("v1"));
    const v3Bytes = bytes("<p>v3 stale</p>");

    // Inaccessible item with a read-only token must return NotFoundError (zero existence leak, matching inline update).
    await expect(
      prepareUpdateUpload(t.db, bobReader, pub.item.id, {
        fileSize: v3Bytes.byteLength,
        fileSha256: sha256Hex(v3Bytes),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Scope refusal on a visible item during prepareUpdateUpload must be ForbiddenError, audited, and create no ticket.
    await expect(
      prepareUpdateUpload(t.db, reader, pub.item.id, {
        fileSize: v3Bytes.byteLength,
        fileSha256: sha256Hex(v3Bytes),
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    const deniedRows = (await auditFor(pub.item.id)).filter(
      (r) => r.action === "version.create" && r.outcome === "denied" && r.reason === "token_scope",
    );
    expect(deniedRows).toHaveLength(1);
    const [ticketCount] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM update_upload_tickets WHERE item_id = ${pub.item.id}
    `;
    expect(ticketCount?.n).toBe(0);

    // Malformed baseVersionId must be rejected before issuing a ticket.
    await expect(
      prepareUpdateUpload(t.db, agent, pub.item.id, {
        fileSize: v3Bytes.byteLength,
        fileSha256: sha256Hex(v3Bytes),
        baseVersionId: "not-a-valid-version",
      }),
    ).rejects.toBeInstanceOf(InvalidError);

    // Prepare a ticket bound to v1, then advance the item to v2 before redeeming without input.baseVersionId.
    const prepared = await prepareUpdateUpload(t.db, agent, pub.item.id, {
      fileSize: v3Bytes.byteLength,
      fileSha256: sha256Hex(v3Bytes),
      baseVersionId: pub.version.id,
      message: "v3",
    });
    const ticket = await readUpdateUpload(t.db, prepared.token);
    await addVersion(deps, agent, pub.item.id, {
      bytes: bytes("<p>v2</p>"),
      mediaType: "text/html",
      message: "v2",
    });

    await expect(
      addVersion(
        deps,
        agent,
        pub.item.id,
        {
          bytes: v3Bytes,
          mediaType: "text/html",
          message: "v3",
        },
        ticket.tokenHash,
      ),
    ).rejects.toMatchObject({
      name: DocxEditConflictError.name,
      reason: "stale_base",
    });

    // Ticket-bound message and explicit empty capabilities [] must be applied even when omitted in input.
    const capItem = await publishItem(deps, agent, {
      ...html("cap-v1"),
      capabilities: ["state"],
    });
    expect(capItem.version.blobs.some((b) => b.role === "capabilities")).toBe(true);
    const clearBytes = bytes("<p>cap-v2-cleared</p>");
    const clearPrep = await prepareUpdateUpload(t.db, agent, capItem.item.id, {
      fileSize: clearBytes.byteLength,
      fileSha256: sha256Hex(clearBytes),
      message: "cleared capabilities",
      capabilities: [],
    });
    const clearTicket = await readUpdateUpload(t.db, clearPrep.token);
    const cleared = await addVersion(
      deps,
      agent,
      capItem.item.id,
      {
        bytes: clearBytes,
        mediaType: "text/html",
      },
      clearTicket.tokenHash,
    );
    expect(cleared.message).toBe("cleared capabilities");
    expect(cleared.blobs.some((b) => b.role === "capabilities")).toBe(false);

    // Unsorted capability declarations passed to both prepareUpdateUpload and addVersion must normalize and match,
    // and legacy item IDs (itm_...) must canonicalize to match the stored ticket itemId.
    const unsortedBytes = bytes("<p>cap-v3-unsorted</p>");
    const legacyItemId = legacyId("item", capItem.item.id);
    const unsortedPrep = await prepareUpdateUpload(t.db, agent, legacyItemId, {
      fileSize: unsortedBytes.byteLength,
      fileSha256: sha256Hex(unsortedBytes),
      capabilities: ["viewer", "state"],
    });
    const unsortedTicket = await readUpdateUpload(t.db, unsortedPrep.token);
    const unsortedVer = await addVersion(
      deps,
      agent,
      legacyItemId,
      {
        bytes: unsortedBytes,
        mediaType: "text/html",
        capabilities: ["viewer", "state"],
      },
      unsortedTicket.tokenHash,
    );
    expect(unsortedVer.blobs.some((b) => b.role === "capabilities")).toBe(true);

    // Caller-supplied extraBlobs must be rejected when redeeming an update ticket.
    const extraBytes = bytes("<p>cap-v4-extra</p>");
    const extraPrep = await prepareUpdateUpload(t.db, agent, capItem.item.id, {
      fileSize: extraBytes.byteLength,
      fileSha256: sha256Hex(extraBytes),
    });
    const extraTicket = await readUpdateUpload(t.db, extraPrep.token);
    const beforeCount = (await listVersions(deps, agent, capItem.item.id)).length;
    await expect(
      addVersion(
        deps,
        agent,
        capItem.item.id,
        {
          bytes: extraBytes,
          mediaType: "text/html",
          extraBlobs: [{ role: "html", bytes: bytes("<p>extra</p>"), mediaType: "text/plain" }],
        },
        extraTicket.tokenHash,
      ),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(
      addVersion(
        deps,
        agent,
        capItem.item.id,
        {
          bytes: extraBytes,
          mediaType: "text/html",
          parentVersionId: capItem.version.id,
        },
        extraTicket.tokenHash,
      ),
    ).rejects.toBeInstanceOf(InvalidError);
    expect((await listVersions(deps, agent, capItem.item.id)).length).toBe(beforeCount);

    // Revoking an already-resolved agent token before prepareUpdateUpload must deny and mint no ticket.
    const revCreated = await createAgentToken(t.db, w.alice, {
      name: "revoked-preparer",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const revAgent = await resolveAgentToken(t.db, revCreated.rawToken);
    if (!revAgent) throw new Error("expected revAgent token to resolve");
    await t.handle.sql`
      UPDATE agent_tokens SET revoked_at = clock_timestamp() WHERE id = ${revCreated.tokenId}
    `;
    const beforeTickets = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM update_upload_tickets WHERE source_token_id = ${revCreated.tokenId}
    `;
    await expect(
      prepareUpdateUpload(t.db, revAgent, pub.item.id, {
        fileSize: v3Bytes.byteLength,
        fileSha256: sha256Hex(v3Bytes),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const afterTickets = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM update_upload_tickets WHERE source_token_id = ${revCreated.tokenId}
    `;
    expect(afterTickets[0]?.n).toBe(beforeTickets[0]?.n);
  });

  it("returns token_expired (NotFound) instead of insufficient_role (Forbidden) if a viewer token expires while prepareUpdateUpload waits on the item lock", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const pub = await publishItem(deps, w.alice, html("viewer-locked"));
    await setGrant(deps, w.alice, pub.item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });

    const bobCreated = await createAgentToken(t.db, w.bob, {
      name: "bob-viewer-prep",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const bobAgent = await resolveAgentToken(t.db, bobCreated.rawToken);
    if (!bobAgent) throw new Error("expected bobAgent token to resolve");

    let lockHeld!: () => void;
    const waitLockHeld = new Promise<void>((r) => {
      lockHeld = r;
    });
    let releaseLock!: () => void;
    const waitRelease = new Promise<void>((r) => {
      releaseLock = r;
    });

    let holderPid = 0;
    const holderTx = t.db.transaction(async (holdTx) => {
      const [pidRow] = (await holdTx.execute(sql`SELECT pg_backend_pid()::int AS pid`)) as unknown as {
        pid: number;
      }[];
      holderPid = pidRow?.pid ?? 0;
      await holdTx.execute(sql`SELECT id FROM items WHERE id = ${pub.item.id}::uuid FOR UPDATE`);
      lockHeld();
      await waitRelease;
    });

    const v2Bytes = bytes("<p>bob-attempt</p>");
    let prepPromise: Promise<unknown> | undefined;
    try {
      await waitLockHeld;
      if (!holderPid) throw new Error("failed to capture holderTx backend PID");
      await t.handle.sql`
        UPDATE agent_tokens
        SET expires_at = clock_timestamp() + interval '1500 milliseconds'
        WHERE id = ${bobCreated.tokenId}
      `;

      const earlyState: { settled: boolean; err?: unknown } = { settled: false };
      prepPromise = prepareUpdateUpload(t.db, bobAgent, pub.item.id, {
        fileSize: v2Bytes.byteLength,
        fileSha256: sha256Hex(v2Bytes),
      });
      prepPromise.then(
        () => {
          earlyState.settled = true;
        },
        (err) => {
          earlyState.settled = true;
          earlyState.err = err;
        },
      );

      for (let i = 0; ; i++) {
        if (earlyState.settled) {
          throw new Error(
            `prepareUpdateUpload settled before blocking on item lock: ${String(earlyState.err ?? "resolved")}`,
          );
        }
        const [blocked] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query LIKE '%items%'
        `;
        if ((blocked?.n ?? 0) > 0) break;
        if (i > 2000) throw new Error("prepareUpdateUpload never blocked on item row lock");
        await new Promise((r) => setImmediate(r));
      }

      for (let i = 0; ; i++) {
        const [row] = await t.handle.sql<{ expired: boolean }[]>`
          SELECT (clock_timestamp() > expires_at) AS expired
          FROM agent_tokens
          WHERE id = ${bobCreated.tokenId}
        `;
        if (row?.expired) break;
        if (i > 2000) throw new Error("agent token did not expire in time");
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      releaseLock();
      await Promise.allSettled([holderTx]);
    }

    await expect(prepPromise).rejects.toBeInstanceOf(NotFoundError);
    const deniedRows = (await auditFor(pub.item.id)).filter(
      (r) => r.action === "version.create" && r.outcome === "denied" && r.actor_agent_id === bobAgent.agentId,
    );
    expect(deniedRows.map((r) => r.reason)).toEqual(["token_expired"]);
  });

  it("aborts before uploading bytes if an update ticket expires while phase 1 waits on the blob storage-key lock", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const baseDeps = memoryDeps(t.db);
    let putCalls = 0;
    const countingBlobs = {
      ...baseDeps.blobs,
      put: async (ns: string, data: Uint8Array, mediaType: string) => {
        putCalls++;
        return baseDeps.blobs.put(ns, data, mediaType);
      },
      get: baseDeps.blobs.get.bind(baseDeps.blobs),
      has: baseDeps.blobs.has.bind(baseDeps.blobs),
      delete: baseDeps.blobs.delete.bind(baseDeps.blobs),
    };
    const deps: CoreDeps = { db: t.db, blobs: countingBlobs };

    const created = await createAgentToken(t.db, w.alice, {
      name: "reserve-uploader",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("expected agent token to resolve");

    const pub = await publishItem(baseDeps, agent, html("v1-reserve"));
    const v2Bytes = bytes("<p>v2-blocked-on-key-lock</p>");
    const prep = await prepareUpdateUpload(t.db, agent, pub.item.id, {
      fileSize: v2Bytes.byteLength,
      fileSha256: sha256Hex(v2Bytes),
    });
    const ticket = await readUpdateUpload(t.db, prep.token);

    let lockHeld!: () => void;
    const waitLockHeld = new Promise<void>((r) => {
      lockHeld = r;
    });
    let releaseLock!: () => void;
    const waitRelease = new Promise<void>((r) => {
      releaseLock = r;
    });

    let holderPid = 0;
    const targetStorageKey = blobKey({ namespace: w.orgId, sha256: sha256Hex(v2Bytes) });
    const holderTx = t.db.transaction(async (holdTx) => {
      const [pidRow] = (await holdTx.execute(sql`SELECT pg_backend_pid()::int AS pid`)) as unknown as {
        pid: number;
      }[];
      holderPid = pidRow?.pid ?? 0;
      await lockStorageKey(holdTx, targetStorageKey);
      lockHeld();
      await waitRelease;
    });

    let addPromise: Promise<unknown> | undefined;
    try {
      await waitLockHeld;
      if (!holderPid) throw new Error("failed to capture holderTx backend PID");
      await t.handle.sql`
        UPDATE update_upload_tickets
        SET expires_at = clock_timestamp() + interval '1500 milliseconds'
        WHERE token_hash = ${ticket.tokenHash}
      `;

      const earlyState: { settled: boolean; err?: unknown } = { settled: false };
      addPromise = addVersion(
        deps,
        agent,
        pub.item.id,
        { bytes: v2Bytes, mediaType: "text/html" },
        ticket.tokenHash,
      );
      addPromise.then(
        () => {
          earlyState.settled = true;
        },
        (err) => {
          earlyState.settled = true;
          earlyState.err = err;
        },
      );

      for (let i = 0; ; i++) {
        if (earlyState.settled) {
          throw new Error(
            `addVersion settled before blocking on storage-key lock: ${String(earlyState.err ?? "resolved")}`,
          );
        }
        const [blocked] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query LIKE '%pg_advisory_xact_lock%'
        `;
        if ((blocked?.n ?? 0) > 0) break;
        if (i > 2000) throw new Error("addVersion never blocked on blob storage-key lock");
        await new Promise((r) => setImmediate(r));
      }

      for (let i = 0; ; i++) {
        const [row] = await t.handle.sql<{ expired: boolean }[]>`
          SELECT (clock_timestamp() > expires_at) AS expired
          FROM update_upload_tickets
          WHERE token_hash = ${ticket.tokenHash}
        `;
        if (row?.expired) break;
        if (i > 2000) throw new Error("update ticket did not expire in time");
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      releaseLock();
      await Promise.allSettled([holderTx]);
    }

    await expect(addPromise).rejects.toBeInstanceOf(InvalidPublishUploadToken);
    expect(putCalls).toBe(0);
  });

  it("returns InvalidPublishUploadToken (401) instead of NotFound (404) when the source token expires while ticket redemption waits on the item lock", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const created = await createAgentToken(t.db, w.alice, {
      name: "source-expiring-uploader",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("expected agent token to resolve");

    const pub = await publishItem(deps, agent, html("v1-source-expiry"));
    const v2Bytes = bytes("<p>v2-source-expiry</p>");
    const prep = await prepareUpdateUpload(t.db, agent, pub.item.id, {
      fileSize: v2Bytes.byteLength,
      fileSha256: sha256Hex(v2Bytes),
    });
    const ticket = await readUpdateUpload(t.db, prep.token);

    let lockHeld!: () => void;
    const waitLockHeld = new Promise<void>((r) => {
      lockHeld = r;
    });
    let releaseLock!: () => void;
    const waitRelease = new Promise<void>((r) => {
      releaseLock = r;
    });

    let holderPid = 0;
    const holderTx = t.db.transaction(async (holdTx) => {
      const [pidRow] = (await holdTx.execute(sql`SELECT pg_backend_pid()::int AS pid`)) as unknown as {
        pid: number;
      }[];
      holderPid = pidRow?.pid ?? 0;
      await holdTx.execute(sql`SELECT id FROM items WHERE id = ${pub.item.id}::uuid FOR UPDATE`);
      lockHeld();
      await waitRelease;
    });

    let addPromise: Promise<unknown> | undefined;
    try {
      await waitLockHeld;
      if (!holderPid) throw new Error("failed to capture holderTx backend PID");
      // Expire the SOURCE agent token (ticket itself stays valid for 5m) while redemption blocks on the item row.
      await t.handle.sql`
        UPDATE agent_tokens
        SET expires_at = clock_timestamp() + interval '1500 milliseconds'
        WHERE id = ${created.tokenId}
      `;

      const earlyState: { settled: boolean; err?: unknown } = { settled: false };
      addPromise = addVersion(
        deps,
        agent,
        pub.item.id,
        { bytes: v2Bytes, mediaType: "text/html" },
        ticket.tokenHash,
      );
      addPromise.then(
        () => {
          earlyState.settled = true;
        },
        (err) => {
          earlyState.settled = true;
          earlyState.err = err;
        },
      );

      for (let i = 0; ; i++) {
        if (earlyState.settled) {
          throw new Error(
            `addVersion settled before blocking on item lock: ${String(earlyState.err ?? "resolved")}`,
          );
        }
        const [blocked] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query LIKE '%items%'
        `;
        if ((blocked?.n ?? 0) > 0) break;
        if (i > 2000) throw new Error("addVersion never blocked on item row lock");
        await new Promise((r) => setImmediate(r));
      }

      for (let i = 0; ; i++) {
        const [row] = await t.handle.sql<{ expired: boolean }[]>`
          SELECT (clock_timestamp() > expires_at) AS expired
          FROM agent_tokens
          WHERE id = ${created.tokenId}
        `;
        if (row?.expired) break;
        if (i > 2000) throw new Error("source agent token did not expire in time");
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      releaseLock();
      await Promise.allSettled([holderTx]);
    }

    await expect(addPromise).rejects.toBeInstanceOf(InvalidPublishUploadToken);
  });
});

describe("renameItem (N20 / ART-58)", () => {
  it("owner and editor rename without creating a version or altering access/data_class, audit {from,to}, and update search", async () => {
    const deps = memoryDeps(t.db);
    const org = await makeOrg(t.db, ["alice", "bob", "carol"]);
    const owner = org.alice;
    const editor = org.bob;
    const viewer = org.carol;
    const outsiderOrg = await makeOrg(t.db, ["mallory"]);
    const outsider = outsiderOrg.mallory;

    const { item, version } = await publishItem(deps, owner, {
      ...html("Draft Placeholder"),
      dataClass: "confidential",
    });
    await share(deps, owner, item.id, editor, "editor");
    await share(deps, owner, item.id, viewer, "viewer");

    // Owner renames (with surrounding whitespace and emoji code points).
    const renamedByOwner = await renameItem(deps, owner, item.id, "  Q4 Architecture Spec 🚀  ");
    expect(renamedByOwner.title).toBe("Q4 Architecture Spec 🚀");
    expect(renamedByOwner.currentVersionId).toBe(version.id);
    expect(renamedByOwner.currentVersionNumber).toBe(1);
    expect(renamedByOwner.dataClass).toBe("confidential");
    expect(renamedByOwner.linkMode).toBe("restricted");
    expect(renamedByOwner.updatedAt?.getTime()).toBe(item.updatedAt?.getTime());

    // Editor renames via legacy itm_<uuid> alias.
    const renamedByEditor = await renameItem(
      deps,
      editor,
      legacyId("item", item.id),
      "Final Architecture Spec",
    );
    expect(renamedByEditor.title).toBe("Final Architecture Spec");
    expect(renamedByEditor.role).toBe("editor");

    // Versions count is still 1 (no version created).
    const versionsAfter = await listVersions(deps, owner, item.id);
    expect(versionsAfter).toHaveLength(1);
    expect(versionsAfter[0]?.id).toBe(version.id);

    // Search finds the item by its new title and no longer by the old title.
    const foundNew = await searchItemsPage(deps, owner, { query: "Final Architecture" });
    expect(foundNew.entries.map((e) => e.id)).toEqual([item.id]);
    const foundOld = await searchItemsPage(deps, owner, { query: "Draft Placeholder" });
    expect(foundOld.entries).toEqual([]);

    // Validation: empty, whitespace, >200 code points, NUL bytes, and lone surrogates rejected.
    for (const bad of ["", "   ", "a".repeat(201), "bad\0title", "broken \uD83D title"]) {
      await expect(renameItem(deps, owner, item.id, bad)).rejects.toBeInstanceOf(InvalidError);
    }
    // Exactly 200 multi-byte code points accepted.
    const emoji200 = "🚀".repeat(200);
    expect((await renameItem(deps, owner, item.id, emoji200)).title).toBe(emoji200);

    // Viewer gets ForbiddenError + denied audit; outsider/deleted get NotFoundError + denied audit.
    await expect(renameItem(deps, viewer, item.id, "Nope")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(renameItem(deps, outsider, item.id, "Nope")).rejects.toBeInstanceOf(NotFoundError);
    await expect(renameItem(deps, outsider, item.id, "")).rejects.toBeInstanceOf(NotFoundError);

    // Delegated agent scopes: `read`/`comment` denied (token_scope), `publish` allowed.
    const readTok = await createAgentToken(t.db, owner, {
      name: "reader-agent",
      scopes: ["read", "comment"],
      kind: "delegated",
    });
    const readPrincipal = await resolveAgentToken(t.db, readTok.rawToken);
    if (!readPrincipal) throw new Error("expected agent principal");
    await expect(renameItem(deps, readPrincipal, item.id, "Agent Nope")).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    const pubTok = await createAgentToken(t.db, owner, {
      name: "pub-agent",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    const pubPrincipal = await resolveAgentToken(t.db, pubTok.rawToken);
    if (!pubPrincipal) throw new Error("expected agent principal");
    const renamedByAgent = await renameItem(deps, pubPrincipal, item.id, "Renamed by Agent");
    expect(renamedByAgent.title).toBe("Renamed by Agent");

    const audits = await auditFor(item.id);
    const renameAudits = audits.filter((a) => a.action === "item.rename");
    expect(renameAudits.map((a) => ({ outcome: a.outcome, reason: a.reason, detail: a.detail }))).toEqual([
      {
        outcome: "allowed",
        reason: null,
        detail: { from: "Draft Placeholder", to: "Q4 Architecture Spec 🚀" },
      },
      {
        outcome: "allowed",
        reason: null,
        detail: { from: "Q4 Architecture Spec 🚀", to: "Final Architecture Spec" },
      },
      { outcome: "allowed", reason: null, detail: { from: "Final Architecture Spec", to: emoji200 } },
      { outcome: "denied", reason: "insufficient_role", detail: { role: "viewer", required: "editor" } },
      { outcome: "denied", reason: "not_found", detail: {} },
      { outcome: "denied", reason: "not_found", detail: {} },
      { outcome: "denied", reason: "token_scope", detail: { role: "commenter", required: "editor" } },
      { outcome: "allowed", reason: null, detail: { from: emoji200, to: "Renamed by Agent" } },
    ]);

    // Deleted item cannot be renamed.
    await deleteItem(deps, owner, item.id);
    await expect(renameItem(deps, owner, item.id, "After delete")).rejects.toBeInstanceOf(NotFoundError);
  });
});
