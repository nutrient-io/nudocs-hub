import { describe, expect, it } from "vitest";
import {
  ConflictError,
  createAgentToken,
  createCollection,
  deleteCollection,
  deleteItem,
  ForbiddenError,
  getItem,
  InvalidError,
  listCollections,
  listItemCollections,
  NotFoundError,
  publishItem,
  searchItemsPage,
  setGrant,
  setItemCollections,
  setLinkMode,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const HTML = bytes("<!doctype html><h1>Hello</h1>");
const PDF = bytes("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

describe("collections and search (W1.1)", () => {
  const t = useTestDatabase();

  it("creates flat collections with case-insensitive uniqueness, enforces creator-only in-person delete, and prevents count leaks", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["owner", "bob"] as const);

    const col = await createCollection(deps, w.owner, {
      name: "Q4 Launches",
      description: "Executive materials",
    });
    expect(col.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(col.name).toBe("Q4 Launches");
    expect(col.itemCount).toBe(0);

    // Case-insensitive duplicate rejected with ConflictError.
    await expect(createCollection(deps, w.owner, { name: "q4 launches" })).rejects.toBeInstanceOf(
      ConflictError,
    );
    await expect(createCollection(deps, w.owner, { name: "   " })).rejects.toBeInstanceOf(InvalidError);

    // Publish private item & org-link-only item, tag both into Q4 Launches.
    const priv = await publishItem(deps, w.owner, {
      kind: "html",
      title: "Secret Launch Metrics",
      bytes: HTML,
      mediaType: "text/html",
      message: "draft revenue forecast",
    });
    const linkOnly = await publishItem(deps, w.owner, {
      kind: "pdf",
      title: "Org Link Architecture Brief",
      bytes: PDF,
      mediaType: "application/pdf",
      message: "architecture review",
    });
    await setLinkMode(deps, w.owner, linkOnly.item.id, { mode: "organisation", role: "viewer" });

    const res = await setItemCollections(deps, w.owner, priv.item.id, { add: [col.id] });
    expect(res.collections).toEqual([{ id: col.id, name: "Q4 Launches" }]);
    await setItemCollections(deps, w.owner, linkOnly.item.id, { add: [col.id] });

    // Owner sees itemCount = 2; Bob (no explicit grant, even though linkOnly has org link!) sees 0.
    const ownerCols = await listCollections(deps, w.owner);
    expect(ownerCols.find((c) => c.id === col.id)?.itemCount).toBe(2);
    const bobCols = await listCollections(deps, w.bob);
    expect(bobCols.find((c) => c.id === col.id)?.itemCount).toBe(0);

    // Share priv with Bob as viewer: Bob now sees itemCount = 1, can read collections, cannot tag.
    await setGrant(deps, w.owner, priv.item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    expect((await listCollections(deps, w.bob)).find((c) => c.id === col.id)?.itemCount).toBe(1);
    expect(await listItemCollections(deps, w.bob, priv.item.id)).toEqual([
      { id: col.id, name: "Q4 Launches" },
    ]);
    await expect(setItemCollections(deps, w.bob, priv.item.id, { remove: [col.id] })).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    // Agent token with read-only scope cannot create collections; agent with publish cannot delete collections.
    const readTok = await createAgentToken(deps.db, w.owner, {
      kind: "delegated",
      name: "reader",
      scopes: ["read"],
    });
    await expect(
      createCollection(
        deps,
        { kind: "agent", agentId: readTok.agentId, tokenScopes: ["read"] },
        { name: "X" },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const pubTok = await createAgentToken(deps.db, w.owner, {
      kind: "delegated",
      name: "pub",
      scopes: ["publish"],
    });
    await expect(
      deleteCollection(deps, { kind: "agent", agentId: pubTok.agentId, tokenScopes: ["publish"] }, col.id),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Non-creator cannot delete collection.
    await expect(deleteCollection(deps, w.bob, col.id)).rejects.toBeInstanceOf(ForbiddenError);
    // Unknown collection id returns NotFoundError.
    await expect(
      deleteCollection(deps, w.owner, "col_00000000-0000-7000-8000-000000000000"),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Deleting the item removes its item_collections rows cleanly.
    await deleteItem(deps, w.owner, linkOnly.item.id);
    expect((await listCollections(deps, w.owner)).find((c) => c.id === col.id)?.itemCount).toBe(1);

    // Creator deletes collection in person: unlinks remaining item.
    const del = await deleteCollection(deps, w.owner, col.id);
    expect(del).toEqual({ id: col.id, itemsUnlinked: 1 });
    expect((await getItem(deps, w.owner, priv.item.id, { collections: true })).collections).toEqual([]);
  });

  it("searches by FTS title, substring, owner, collection name, version message, kind, and collection filter while enforcing C6 visibility", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["owner", "bob"] as const);

    const eng = await createCollection(deps, w.owner, { name: "Engineering RFCs" });
    const a = await publishItem(deps, w.owner, {
      kind: "html",
      title: "Distributed Caching Architecture",
      bytes: HTML,
      mediaType: "text/html",
      message: "first draft for latency reduction",
    });
    const b = await publishItem(deps, w.owner, {
      kind: "pdf",
      title: "Board Deck Q4",
      bytes: PDF,
      mediaType: "application/pdf",
      dataClass: "confidential",
      message: "final numbers",
    });
    const c = await publishItem(deps, w.owner, {
      kind: "html",
      title: "Org Link Only Roadmap",
      bytes: HTML,
      mediaType: "text/html",
    });
    await setLinkMode(deps, w.owner, c.item.id, { mode: "organisation", role: "viewer" });
    await setItemCollections(deps, w.owner, a.item.id, { add: [eng.id] });
    await setGrant(deps, w.owner, a.item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });

    // Stemmed full-text search ("cache" matches "Caching").
    const fts = await searchItemsPage(deps, w.owner, { query: "cache" });
    expect(fts.entries.map((i) => i.id)).toEqual([a.item.id]);
    expect(fts.entries[0]?.collections).toEqual([{ id: eng.id, name: "Engineering RFCs" }]);

    // Collection name match via free-text query.
    const byColText = await searchItemsPage(deps, w.owner, { query: "RFCs" });
    expect(byColText.entries.map((i) => i.id)).toEqual([a.item.id]);

    // Version message match.
    const byMsg = await searchItemsPage(deps, w.owner, { query: "latency" });
    expect(byMsg.entries.map((i) => i.id)).toEqual([a.item.id]);

    // Exact filters: kind + dataClass.
    const pdfs = await searchItemsPage(deps, w.owner, { kind: "pdf", dataClass: "confidential" });
    expect(pdfs.entries.map((i) => i.id)).toEqual([b.item.id]);

    // Collection id filter.
    const inEng = await searchItemsPage(deps, w.owner, { collectionId: eng.id });
    expect(inEng.entries.map((i) => i.id)).toEqual([a.item.id]);

    // Bob can search `a` (shared explicitly), CANNOT discover `b` (private) or `c` (org-link-only, C6!).
    const bobAll = await searchItemsPage(deps, w.bob, {});
    expect(bobAll.entries.map((i) => i.id)).toEqual([a.item.id]);
    const bobLinkSearch = await searchItemsPage(deps, w.bob, { query: "Roadmap" });
    expect(bobLinkSearch.entries).toEqual([]);
    const bobSecretSearch = await searchItemsPage(deps, w.bob, { query: "Board" });
    expect(bobSecretSearch.entries).toEqual([]);
  });
});
