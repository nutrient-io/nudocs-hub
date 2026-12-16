// Viewer copies (viewer_documents) against a fake DWS Viewer API: one upload per version under
// concurrency (two "processes", directly and through PgBouncer in transaction mode), reuse,
// takeover of a crashed upload, eviction at the cap, deletion with the item and its retry,
// quota refusal, a copy the provider lost, an item deleted during its upload, and the DWS
// driver's error mapping and redaction.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/ids.js";
import {
  type CoreDeps,
  connect,
  type DataClass,
  type DbHandle,
  DwsViewerClient,
  deleteItem,
  ITEM_MEDIA_TYPE,
  listItemAuditEvents,
  NotFoundError,
  openViewerDocument,
  publishItem,
  purgeViewerDocuments,
  reconcileViewerDocuments,
  setGrant,
  sha256Hex,
  type UserPrincipal,
  VIEWER_UPLOAD_REJECTED_RETRY_MS,
  ViewerNotAllowedError,
  ViewerProviderError,
} from "../src/index.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import { bytes, makeOrg, memoryDeps, pgbouncerUrl, useTestDatabase, VIAS } from "./helpers.js";

const dbs = { direct: useTestDatabase(), pgbouncer: useTestDatabase({ via: "pgbouncer" }) } as const;
const t = dbs.direct;

let fake: FakeDws;
let client: DwsViewerClient;
beforeAll(async () => {
  fake = await startFakeDws();
  client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
});
afterAll(async () => {
  await fake.stop();
});

const silent = () => {};
const pdf = (n: string) => bytes(`%PDF-1.7\n% ${n}\n%%EOF\n`);

/** A session callback as the hub's provider makes it (read only). */
const readSession = (c: DwsViewerClient) => (externalId: string) =>
  c.createSession({
    allowed_documents: [{ document_id: externalId, permissions: ["read"] }],
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

function open(
  deps: CoreDeps,
  who: UserPrincipal,
  itemId: string,
  opts: {
    max?: number;
    c?: DwsViewerClient;
    waitMs?: number;
    versionId?: string | null;
    dataClasses?: readonly DataClass[];
  } = {},
) {
  const c = opts.c ?? client;
  return openViewerDocument(deps, who, itemId, opts.versionId ?? null, {
    store: c,
    maxDocuments: opts.max ?? 100,
    dataClasses: opts.dataClasses ?? ["working", "confidential"],
    // Off unless a test is about it: most tests evict copies opened moments ago.
    protectOpenedWithinMs: 0,
    log: silent,
    pollMs: 20,
    ...(opts.waitMs !== undefined ? { waitMs: opts.waitMs } : {}),
    accept: (item) => {
      if (item.kind !== "pdf") throw new Error("not a pdf");
    },
    session: readSession(c),
    auditDetail: () => ({ provider: "dws" }),
  });
}

async function publishPdf(deps: CoreDeps, who: UserPrincipal, title: string) {
  return publishItem(deps, who, { kind: "pdf", title, bytes: pdf(title), mediaType: "application/pdf" });
}

const rowsFor = (itemId: string) =>
  t.handle.sql<
    { state: string; external_id: string | null; delete_reason: string | null; delete_attempts: number }[]
  >`
    SELECT state, external_id, delete_reason, delete_attempts FROM viewer_documents WHERE item_id = ${itemId} ORDER BY created_at`;

describe("opening a version", () => {
  it("uploads on first open, reuses the copy afterwards, and audits item.open with the provider after the session exists", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(deps, w.alice, "reuse");
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const uploadsBefore = fake.uploads;

    const first = await open(deps, w.alice, item.id);
    expect(first.uploaded).toBe(true);
    const second = await open(deps, w.bob, item.id);
    expect(second.uploaded).toBe(false);
    expect(second.viewerDocumentId).toBe(first.viewerDocumentId);
    expect(fake.uploads - uploadsBefore).toBe(1);
    expect(first.result.serverOrigin).toBe("https://de.fake-engine.example.test");

    const rows = await rowsFor(item.id);
    expect(rows).toEqual([expect.objectContaining({ state: "ready", delete_reason: null })]);
    const audit = await listItemAuditEvents(deps, w.alice, item.id);
    const opens = audit.entries.filter((e) => e.action === "item.open");
    expect(opens.map((e) => [e.outcome, e.detail.viewer, e.detail.uploaded])).toEqual([
      ["allowed", "dws", false],
      ["allowed", "dws", true],
    ]);
    for (const e of opens) expect(JSON.stringify(e.detail)).not.toMatch(/eyJ/);
  });

  it("refuses a person without access with the standard not-found, audited, and uploads nothing", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice", "mallory"]);
    const { item } = await publishPdf(deps, w.alice, "closed");
    const before = fake.uploads;
    await expect(open(deps, w.mallory, item.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(fake.uploads).toBe(before);
    expect(await rowsFor(item.id)).toEqual([]);
    const audit = await listItemAuditEvents(deps, w.alice, item.id);
    expect(audit.entries.find((e) => e.action === "item.open")).toMatchObject({ outcome: "denied" });
  });

  it("an `accept` refusal (wrong kind) uploads nothing and audits nothing", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "page",
      bytes: bytes("<p>x</p>"),
      mediaType: "text/html",
    });
    const before = fake.uploads;
    await expect(open(deps, w.alice, item.id)).rejects.toThrow("not a pdf");
    expect(fake.uploads).toBe(before);
    const audit = await listItemAuditEvents(deps, w.alice, item.id);
    expect(audit.entries.filter((e) => e.action === "item.open")).toEqual([]);
  });
});

describe("data classes the provider may receive (follow-up finding 5)", () => {
  it("a customer-class item is refused before anything is reserved: a denied item.open, no upload and no session at the provider", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(deps, w.alice, "customer");
    // The API refuses to create customer items, so the row is changed directly.
    await t.handle.sql`UPDATE items SET data_class = 'customer' WHERE id = ${item.id}`;
    const uploads = fake.uploads;
    const sessions = fake.sessions.length;

    const err = await open(deps, w.alice, item.id).catch((e: unknown) => e);
    expect(fake.uploads, "no upload").toBe(uploads);
    expect(fake.sessions.length, "no session").toBe(sessions);
    expect(err).toBeInstanceOf(ViewerNotAllowedError);
    expect(err).toMatchObject({ code: "viewer_not_allowed", provider: "dws", dataClass: "customer" });
    expect(await rowsFor(item.id), "nothing reserved").toEqual([]);
    const opens = (await listItemAuditEvents(deps, w.alice, item.id)).entries.filter(
      (e) => e.action === "item.open",
    );
    expect(opens).toEqual([
      expect.objectContaining({
        outcome: "denied",
        reason: "viewer_data_class",
        versionId: item.currentVersionId,
        detail: expect.objectContaining({ viewer: "dws", dataClass: "customer", role: "original" }),
      }),
    ]);
  });

  it("a confidential item still opens; a class left out of the list is refused", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "confidential",
      bytes: pdf("confidential"),
      mediaType: "application/pdf",
      dataClass: "confidential",
    });
    const refused = await open(deps, w.alice, item.id, { dataClasses: ["working"] }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ViewerNotAllowedError);
    const opened = await open(deps, w.alice, item.id);
    expect(opened.uploaded).toBe(true);
    expect(opened.item.dataClass).toBe("confidential");
  });
});

describe.each(VIAS)("concurrent first opens (%s)", (via) => {
  const h = dbs[via];
  let second: DbHandle | undefined;
  afterAll(async () => {
    await second?.close();
  });

  it("eight opens of one new version from two processes cause exactly one upload", async () => {
    // Two hub processes: two connection pools to the same database.
    second = connect(via === "pgbouncer" ? pgbouncerUrl(h.handle.name) : h.handle.directUrl, { max: 5 });
    const blobs = memoryDeps(h.db).blobs;
    const depsA: CoreDeps = { db: h.db, blobs };
    const depsB: CoreDeps = { db: second.db, blobs };
    const w = await makeOrg(h.db, ["alice"]);
    const { item } = await publishPdf(depsA, w.alice, `race-${via}`);
    const before = fake.uploads;
    fake.uploadDelayMs = 300;
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => open(i % 2 ? depsA : depsB, w.alice, item.id)),
      );
      expect(fake.uploads - before).toBe(1);
      expect(results.filter((r) => r.uploaded)).toHaveLength(1);
      expect(new Set(results.map((r) => r.viewerDocumentId)).size).toBe(1);
    } finally {
      fake.uploadDelayMs = 0;
    }
    const [n] = await h.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM viewer_documents WHERE item_id = ${item.id}`;
    expect(n?.n).toBe(1);
  });
});

describe("a crashed upload", () => {
  it("does not block the version: an expired lease is taken over; an unexpired one is waited for, then reported unavailable", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version } = await publishPdf(deps, w.alice, "crash");
    const crashedId = newId("viewerDocument");
    // A process reserved the version and died before recording anything.
    await t.handle.sql`
      INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, state, lease_id, lease_until)
      VALUES (${crashedId}, ${item.orgId}, ${item.id}, ${version.id}, 'dws', 'uploading', 'dead', now() + interval '1 hour')`;
    await expect(open(deps, w.alice, item.id, { waitMs: 200 })).rejects.toMatchObject({
      name: "ViewerProviderError",
      kind: "unavailable",
    });
    // Its lease runs out.
    await t.handle
      .sql`UPDATE viewer_documents SET lease_until = now() - interval '1 second' WHERE id = ${crashedId}`;
    const before = fake.uploads;
    // Waits at most 2 s, so a version still blocked fails on this assertion, not by timing out.
    const r = await open(deps, w.alice, item.id, { waitMs: 2_000 }).catch((e: Error) => e);
    expect(r, "the next open takes the crashed upload's row over").toMatchObject({
      uploaded: true,
      viewerDocumentId: crashedId,
    });
    expect(fake.uploads - before).toBe(1);
  });
});

describe("the document cap", () => {
  it("evicts the least recently opened copy before an upload that would exceed DWS_MAX_DOCUMENTS", async () => {
    // Its own fake, so the count is this test's alone.
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
    // Rows of other tests use provider 'dws' too; count only this test's by isolating the provider rows.
    await t.handle.sql`UPDATE viewer_documents SET provider = 'dws_other' WHERE provider = 'dws'`;
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "a");
      const b = await publishPdf(deps, w.alice, "b");
      const cc = await publishPdf(deps, w.alice, "c");
      await open(deps, w.alice, a.item.id, { max: 2, c });
      await open(deps, w.alice, b.item.id, { max: 2, c });
      await open(deps, w.alice, a.item.id, { max: 2, c }); // a is now more recent than b
      expect(own.documents.size).toBe(2);
      await open(deps, w.alice, cc.item.id, { max: 2, c });
      expect(own.documents.size).toBe(2);
      expect((await rowsFor(b.item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "evicted"],
      ]);
      expect((await rowsFor(a.item.id)).map((r) => r.state)).toEqual(["ready"]);
      // b opens again: uploaded again (a is the least recently opened now and goes).
      const again = await open(deps, w.alice, b.item.id, { max: 2, c });
      expect(again.uploaded).toBe(true);
      expect(own.documents.size).toBe(2);
      expect(own.uploads).toBe(4);
    } finally {
      await t.handle.sql`UPDATE viewer_documents SET provider = 'dws' WHERE provider = 'dws_other'`;
      await own.stop();
    }
  });
});

/** A store on its own fake with its own provider name, so counts and sweeps see only this test's rows. */
async function isolated(
  provider: string,
  opts: Parameters<typeof startFakeDws>[0] = {},
  client: { listPageSize?: number; listMaxPages?: number } = {},
) {
  const own = await startFakeDws(opts);
  const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url, timeoutMs: 5_000, ...client });
  const store = {
    provider,
    upload: (b: Uint8Array, m: string) => c.upload(b, m),
    delete: (id: string) => c.delete(id),
    list: () => c.list(),
  };
  return { own, c, store };
}

function openWith(
  deps: CoreDeps,
  who: UserPrincipal,
  itemId: string,
  iso: Awaited<ReturnType<typeof isolated>>,
  opts: { max?: number; recheck?: boolean; protectMs?: number; log?: (line: string) => void } = {},
) {
  return openViewerDocument(deps, who, itemId, null, {
    store: iso.store,
    maxDocuments: opts.max ?? 100,
    dataClasses: ["working", "confidential"],
    protectOpenedWithinMs: opts.protectMs ?? 0,
    log: opts.log ?? silent,
    pollMs: 20,
    ...(opts.recheck !== undefined ? { recheck: opts.recheck } : {}),
    accept: (item) => {
      if (item.kind !== "pdf") throw new Error("not a pdf");
    },
    session: readSession(iso.c),
  });
}

const stateOf = async (id: string) =>
  (
    await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
    SELECT state, delete_reason FROM viewer_documents WHERE id = ${id}`
  )[0];

describe("eviction spares copies that may be open (follow-up finding 1)", () => {
  const HOUR_MS = 3600_000;
  const lastOpened = (id: string, ago: string) =>
    t.handle.sql`UPDATE viewer_documents SET last_opened_at = now() - ${ago}::interval WHERE id = ${id}`;

  it("with the cap full of copies opened within a session's lifetime, a new version's open is refused as quota: nothing is uploaded or deleted, and its reserved row is given up", async () => {
    const iso = await isolated("dws_ev_open");
    const deps = memoryDeps(t.db);
    const lines: string[] = [];
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "ev-open-a");
      const b = await publishPdf(deps, w.alice, "ev-open-b");
      const c = await publishPdf(deps, w.alice, "ev-open-c");
      const opts = { max: 2, protectMs: HOUR_MS, log: (l: string) => lines.push(l) };
      const openedA = await openWith(deps, w.alice, a.item.id, iso, opts);
      const openedB = await openWith(deps, w.alice, b.item.id, iso, opts);
      // a was opened 50 minutes ago: its session (an hour) may still be in use.
      await lastOpened(openedA.viewerDocumentId, "50 minutes");
      const stored = [...iso.own.documents.keys()].sort();
      const uploads = iso.own.uploads;

      const err = await openWith(deps, w.alice, c.item.id, iso, opts).catch((e: unknown) => e);
      expect(iso.own.deletes, "nothing is deleted at the provider").toBe(0);
      expect(iso.own.uploads, "nothing is uploaded").toBe(uploads);
      expect(err, "the open is refused, not served by evicting a copy someone may have open").toMatchObject({
        name: "ViewerProviderError",
        kind: "quota",
      });
      expect((err as Error).message).toContain(
        "the document cap (2) at dws_ev_open is full of copies opened in the last 62 minutes",
      );
      expect([...iso.own.documents.keys()].sort()).toEqual(stored);
      expect(await stateOf(openedA.viewerDocumentId)).toEqual({ state: "ready", delete_reason: null });
      expect(await stateOf(openedB.viewerDocumentId)).toEqual({ state: "ready", delete_reason: null });
      expect(
        (await rowsFor(c.item.id)).map((r) => [r.state, r.delete_reason]),
        "the reserved row is given up, so the version is not blocked",
      ).toEqual([["deleted", "upload_failed"]]);
      expect(lines.filter((l) => l.startsWith("hub: viewer document upload refused:"))).toEqual([
        "hub: viewer document upload refused: provider=dws_ev_open cap=2 over=1 evictable=0 opened within 62 min=2 unknown=0",
      ]);

      // Once a has gone unopened longer than the session and the margin, it may go.
      await lastOpened(openedA.viewerDocumentId, "63 minutes");
      const later = await openWith(deps, w.alice, c.item.id, iso, opts);
      expect(later.uploaded).toBe(true);
    } finally {
      await iso.own.stop();
    }
  });

  it("a copy older than the window is evicted and the open succeeds; the recently opened one stays", async () => {
    const iso = await isolated("dws_ev_old");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "ev-old-a");
      const b = await publishPdf(deps, w.alice, "ev-old-b");
      const c = await publishPdf(deps, w.alice, "ev-old-c");
      const opts = { max: 2, protectMs: HOUR_MS };
      const openedA = await openWith(deps, w.alice, a.item.id, iso, opts);
      const openedB = await openWith(deps, w.alice, b.item.id, iso, opts);
      await lastOpened(openedA.viewerDocumentId, "2 hours");
      const opened = await openWith(deps, w.alice, c.item.id, iso, opts);
      expect(opened.uploaded).toBe(true);
      expect(await stateOf(openedA.viewerDocumentId)).toEqual({ state: "deleted", delete_reason: "evicted" });
      expect(await stateOf(openedB.viewerDocumentId)).toEqual({ state: "ready", delete_reason: null });
      expect(iso.own.deletes).toBe(1);
      expect(iso.own.documents.size).toBe(2);
    } finally {
      await iso.own.stop();
    }
  });
});

describe("abandoned uploads (finding 3)", () => {
  it("an uploading row whose lease expired does not count toward the cap and the purge retires it; one with a live lease counts and is left alone", async () => {
    const iso = await isolated("dws_f3");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f3-a");
      const dead = await publishPdf(deps, w.alice, "f3-dead");
      const live = await publishPdf(deps, w.alice, "f3-live");
      const e = await publishPdf(deps, w.alice, "f3-e");
      const f = await publishPdf(deps, w.alice, "f3-f");
      const deadId = newId("viewerDocument");
      const liveId = newId("viewerDocument");
      const insertUploading = (id: string, item: typeof a, lease: string) => t.handle.sql`
        INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, state, lease_id, lease_until)
        VALUES (${id}, ${item.item.orgId}, ${item.item.id}, ${item.version.id}, 'dws_f3', 'uploading', 'x',
                now() + ${lease}::interval)`;
      const opened = await openWith(deps, w.alice, a.item.id, iso, { max: 2 });
      await insertUploading(deadId, dead, "-1 second");
      // a (ready) + e (its own upload) = 2: no eviction, although the dead row is still there.
      await openWith(deps, w.alice, e.item.id, iso, { max: 2 });
      expect(await stateOf(opened.viewerDocumentId), "a is not evicted for the dead row").toMatchObject({
        state: "ready",
      });
      expect(iso.own.documents.size).toBe(2);

      await insertUploading(liveId, live, "1 hour");
      const run = await purgeViewerDocuments(deps, iso.store);
      expect(run.retired).toBe(1);
      expect(await stateOf(deadId)).toEqual({ state: "deleted", delete_reason: "upload_abandoned" });
      expect(await stateOf(liveId), "a live lease is left alone").toEqual({
        state: "uploading",
        delete_reason: null,
      });
      // a + e + live + f = 4 > 3: the live upload counts, so the least recently opened (a) goes.
      await openWith(deps, w.alice, f.item.id, iso, { max: 3 });
      expect(await stateOf(opened.viewerDocumentId), "the live upload counts toward the cap").toMatchObject({
        state: "deleted",
        delete_reason: "evicted",
      });
    } finally {
      await iso.own.stop();
    }
  });
});

const unknownRows = (provider: string) =>
  t.handle.sql<{ external_id: string; gone: boolean; deleted_by_hub: boolean }[]>`
    SELECT external_id, gone_at IS NOT NULL AS gone, deleted_by_hub_at IS NOT NULL AS deleted_by_hub
    FROM viewer_unknown_documents WHERE provider = ${provider} ORDER BY external_id`;

describe("unknown documents (finding 2)", () => {
  const HOUR = 3600_000;

  it("are recorded, logged with their ids, counted toward the cap, and not deleted by default", async () => {
    const iso = await isolated("dws_f2a");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f2a-a");
      const b = await publishPdf(deps, w.alice, "f2a-b");
      const opened = await openWith(deps, w.alice, a.item.id, iso, { max: 2 });
      // A lost upload (or another tool) left a document the hub has no row for.
      const stray = iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
      const lines: string[] = [];
      const r = await reconcileViewerDocuments(deps, iso.store, { log: (l) => lines.push(l) });
      expect(r).toMatchObject({ complete: true, listed: 2, unknownIds: [stray], unknownDeleted: 0 });
      expect(lines.join("\n")).toContain(`unknown=1 (${stray})`);
      expect(await unknownRows("dws_f2a")).toEqual([
        { external_id: stray, gone: false, deleted_by_hub: false },
      ]);
      expect(iso.own.documents.has(stray), "not deleted without the dedicated-account setting").toBe(true);
      // a + stray + b's upload = 3 > 2: the hub's own least recently opened copy (a) makes room.
      await openWith(deps, w.alice, b.item.id, iso, { max: 2 });
      expect(
        await stateOf(opened.viewerDocumentId),
        "the unknown document counts toward the cap",
      ).toMatchObject({
        state: "deleted",
        delete_reason: "evicted",
      });
      expect(iso.own.documents.size).toBe(2);
      // Once it is no longer listed it stops counting.
      iso.own.documents.delete(stray);
      await reconcileViewerDocuments(deps, iso.store, { log: silent });
      expect(await unknownRows("dws_f2a")).toEqual([
        { external_id: stray, gone: true, deleted_by_hub: false },
      ]);
    } finally {
      await iso.own.stop();
    }
  });

  it("filling the cap alone makes uploads fail as quota with a reason, without evicting the hub's copies", async () => {
    const iso = await isolated("dws_f2b");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f2b-a");
      const b = await publishPdf(deps, w.alice, "f2b-b");
      const opened = await openWith(deps, w.alice, a.item.id, iso, { max: 3 });
      for (let i = 0; i < 3; i++) iso.own.addExternalDocument();
      await reconcileViewerDocuments(deps, iso.store, { log: silent });
      const uploadsBefore = iso.own.uploads;
      const err = await openWith(deps, w.alice, b.item.id, iso, { max: 3 }).catch((e: Error) => e);
      expect(err).toMatchObject({ kind: "quota" });
      expect((err as Error).message).toContain(
        "3 documents stored at dws_f2b are unknown to the hub and fill the document cap (3)",
      );
      expect(iso.own.uploads).toBe(uploadsBefore);
      expect(await stateOf(opened.viewerDocumentId), "the hub's own copy is not evicted").toMatchObject({
        state: "ready",
      });
    } finally {
      await iso.own.stop();
    }
  });

  it("are deleted only when the account is declared dedicated and they are old enough", async () => {
    const iso = await isolated("dws_f2c");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f2c-a");
      await openWith(deps, w.alice, a.item.id, iso);
      const old = iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
      const young = iso.own.addExternalDocument(new Date(Date.now() - 60_000));
      const ownCopies = [...iso.own.documents.keys()].filter((k) => k !== old && k !== young);
      const r = await reconcileViewerDocuments(deps, iso.store, { deleteUnknown: true, log: silent });
      expect(r.unknownDeleted).toBe(1);
      expect(iso.own.documents.has(old), "an old unknown document is deleted").toBe(false);
      expect(iso.own.documents.has(young), "a young one is not").toBe(true);
      for (const k of ownCopies) expect(iso.own.documents.has(k), "the hub's own copy stays").toBe(true);
      expect((await unknownRows("dws_f2c")).find((u) => u.external_id === old)).toMatchObject({
        gone: true,
        deleted_by_hub: true,
      });
    } finally {
      await iso.own.stop();
    }
  });

  it("a partial listing (documents changed between its pages) concludes nothing", async () => {
    const iso = await isolated("dws_f2d", {}, { listPageSize: 1 });
    const deps = memoryDeps(t.db);
    try {
      const old = iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
      await reconcileViewerDocuments(deps, iso.store, { log: silent });
      expect(await unknownRows("dws_f2d")).toEqual([
        { external_id: old, gone: false, deleted_by_hub: false },
      ]);
      iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
      iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
      iso.own.documents.delete(old); // the first document is gone
      // and another is deleted while the listing is between its pages
      iso.own.onListPage = (page, req) => {
        if (req.cursor === null) iso.own.documents.delete(page.data[0]?.id ?? "");
        return page;
      };
      const lines: string[] = [];
      const r = await reconcileViewerDocuments(deps, iso.store, {
        deleteUnknown: true,
        log: (l) => lines.push(l),
      });
      expect(r).toMatchObject({ complete: false, unknownIds: [], unknownDeleted: 0 });
      expect(lines.join("\n")).toContain("nothing concluded");
      expect(await unknownRows("dws_f2d"), "no conclusion from a partial list").toEqual([
        { external_id: old, gone: false, deleted_by_hub: false },
      ]);
      expect(lines.join("\n")).toContain("the document count changed between pages");
      expect(iso.own.documents.size, "nothing deleted").toBe(1);
    } finally {
      await iso.own.stop();
    }
  });

  it("a listing error is an error: nothing is concluded", async () => {
    const iso = await isolated("dws_f2e");
    const deps = memoryDeps(t.db);
    try {
      iso.own.addExternalDocument();
      iso.own.failNext("list", { status: 500 });
      await expect(reconcileViewerDocuments(deps, iso.store, { log: silent })).rejects.toMatchObject({
        kind: "unavailable",
      });
      expect(await unknownRows("dws_f2e")).toEqual([]);
    } finally {
      await iso.own.stop();
    }
  });
});

describe.each(VIAS)("two processes reconciling at once (%s)", (via) => {
  const h = dbs[via];
  let second: DbHandle | undefined;
  afterAll(async () => {
    await second?.close();
  });
  it("record each unknown document once and delete each once", async () => {
    second = connect(via === "pgbouncer" ? pgbouncerUrl(h.handle.name) : h.handle.directUrl, { max: 5 });
    const iso = await isolated(`dws_f2r_${via}`);
    try {
      const ids = Array.from({ length: 4 }, () =>
        iso.own.addExternalDocument(new Date(Date.now() - 2 * 3600_000)),
      );
      const blobs = memoryDeps(h.db).blobs;
      const other = second;
      if (!other) throw new Error("second handle missing");
      const runs = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          reconcileViewerDocuments({ db: i % 2 ? h.db : other.db, blobs }, iso.store, {
            deleteUnknown: true,
            log: silent,
          }),
        ),
      );
      expect(runs.every((r) => r.complete)).toBe(true);
      expect(
        runs.reduce((n, r) => n + r.unknownDeleted, 0),
        "each document deleted exactly once",
      ).toBe(4);
      expect(iso.own.deletes, "no delete was sent twice").toBe(4);
      expect(iso.own.documents.size).toBe(0);
      const rows = await h.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM viewer_unknown_documents WHERE provider = ${`dws_f2r_${via}`} AND deleted_by_hub_at IS NOT NULL`;
      expect(rows[0]?.n).toBe(ids.length);
    } finally {
      await iso.own.stop();
    }
  });
});

const lists = (iso: Awaited<ReturnType<typeof isolated>>) =>
  iso.own.requests.filter((r) => r.operation === "list").length;

describe("a copy deleted outside the hub (finding 1)", () => {
  it("the sweep marks a ready row whose copy the provider no longer lists as missing; the next open uploads again", async () => {
    const iso = await isolated("dws_f1a");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f1a");
      const first = await openWith(deps, w.alice, a.item.id, iso);
      iso.own.documents.clear(); // deleted outside the hub; DWS still issues sessions for its id
      const r = await reconcileViewerDocuments(deps, iso.store, { log: silent });
      expect(r.missing, "the sweep repairs the row").toBe(1);
      expect(await stateOf(first.viewerDocumentId)).toEqual({
        state: "deleted",
        delete_reason: "missing_at_provider",
      });
      const again = await openWith(deps, w.alice, a.item.id, iso);
      expect(again.uploaded).toBe(true);
      expect(iso.own.uploads).toBe(2);
    } finally {
      await iso.own.stop();
    }
  });

  it("the sweep leaves a row recorded after its listing started", async () => {
    const iso = await isolated("dws_f1b");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f1b");
      const first = await openWith(deps, w.alice, a.item.id, iso);
      await t.handle
        .sql`UPDATE viewer_documents SET uploaded_at = now() + interval '1 minute' WHERE id = ${first.viewerDocumentId}`;
      iso.own.documents.clear();
      const r = await reconcileViewerDocuments(deps, iso.store, { log: silent });
      expect(r.missing).toBe(0);
      expect(await stateOf(first.viewerDocumentId)).toMatchObject({ state: "ready" });
    } finally {
      await iso.own.stop();
    }
  });

  it("a recheck repairs it: the provider's listing lacks the copy, so it is marked missing and uploaded again, and the open is audited", async () => {
    const iso = await isolated("dws_f1c");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f1c");
      await openWith(deps, w.alice, a.item.id, iso);
      iso.own.documents.clear();
      const r = await openWith(deps, w.alice, a.item.id, iso, { recheck: true });
      expect(r, "a recheck that finds the copy gone uploads it again").toMatchObject({
        recheck: "missing",
        uploaded: true,
      });
      expect(iso.own.uploads).toBe(2);
      expect(iso.own.documents.size).toBe(1);
      const audit = await listItemAuditEvents(deps, w.alice, a.item.id);
      expect(audit.entries.find((e) => e.action === "item.open")?.detail).toMatchObject({
        recheck: "missing",
        uploaded: true,
      });
    } finally {
      await iso.own.stop();
    }
  });

  it("a recheck with the copy present uploads nothing, however often it is asked for", async () => {
    const iso = await isolated("dws_f1d");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f1d");
      await openWith(deps, w.alice, a.item.id, iso);
      for (let i = 0; i < 3; i++) {
        const r = await openWith(deps, w.alice, a.item.id, iso, { recheck: true });
        expect(r, "the provider says the copy exists: no upload").toMatchObject({
          recheck: "present",
          uploaded: false,
        });
      }
      expect(iso.own.uploads).toBe(1);
      expect(lists(iso)).toBe(3);
    } finally {
      await iso.own.stop();
    }
  });

  it("a listing error or a partial listing during a recheck is an error, never 'missing'", async () => {
    const iso = await isolated("dws_f1e");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f1e");
      const first = await openWith(deps, w.alice, a.item.id, iso);
      iso.own.documents.clear();
      iso.own.failNext("list", { status: 503 });
      await expect(openWith(deps, w.alice, a.item.id, iso, { recheck: true })).rejects.toMatchObject({
        kind: "unavailable",
      });
      iso.own.addExternalDocument();
      iso.own.addExternalDocument();
      // A listing whose count disagrees with its entries is partial.
      iso.own.onListPage = (page) => ({ ...page, document_count: page.document_count + 1 });
      await expect(openWith(deps, w.alice, a.item.id, iso, { recheck: true })).rejects.toMatchObject({
        kind: "unavailable",
        message: expect.stringContaining("the listing holds 2 of 3 documents"),
      });
      expect(await stateOf(first.viewerDocumentId), "not marked missing").toMatchObject({ state: "ready" });
      expect(iso.own.uploads).toBe(1);
    } finally {
      await iso.own.stop();
    }
  });

  it("a recheck does not skip the access check or the kind check", async () => {
    const iso = await isolated("dws_f1f");
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice", "mallory"]);
      const a = await publishPdf(deps, w.alice, "f1f");
      await openWith(deps, w.alice, a.item.id, iso);
      iso.own.documents.clear();
      await expect(openWith(deps, w.mallory, a.item.id, iso, { recheck: true })).rejects.toBeInstanceOf(
        NotFoundError,
      );
      const html = await publishItem(deps, w.alice, {
        kind: "html",
        title: "page",
        bytes: bytes("<p>x</p>"),
        mediaType: "text/html",
      });
      await expect(openWith(deps, w.alice, html.item.id, iso, { recheck: true })).rejects.toThrow(
        "not a pdf",
      );
      expect(lists(iso), "no listing call was made").toBe(0);
      expect(iso.own.uploads).toBe(1);
    } finally {
      await iso.own.stop();
    }
  });
});

describe("a listing of more than one page (finding 7)", () => {
  const HOUR = 3600_000;

  it("the sweep follows every page: it concludes, and marks a copy deleted outside the hub missing", async () => {
    // 11 stored documents: more than one page at DWS's default page size (10), and 4 pages of 3.
    const iso = await isolated("dws_f7a", { maxDocuments: 20 }, { listPageSize: 3 });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const a = await publishPdf(deps, w.alice, "f7a-a");
      const b = await publishPdf(deps, w.alice, "f7a-b");
      const kept = await openWith(deps, w.alice, a.item.id, iso);
      const lost = await openWith(deps, w.alice, b.item.id, iso);
      const others = Array.from({ length: 10 }, () =>
        iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR)),
      );
      const lostId = (await rowsFor(b.item.id))[0]?.external_id as string;
      iso.own.documents.delete(lostId); // deleted outside the hub
      const r = await reconcileViewerDocuments(deps, iso.store, { log: silent });
      expect(r, "the sweep concludes on a paged listing").toMatchObject({
        complete: true,
        listed: 11,
        missing: 1,
      });
      expect([...r.unknownIds].sort()).toEqual([...others].sort());
      expect(await stateOf(lost.viewerDocumentId)).toEqual({
        state: "deleted",
        delete_reason: "missing_at_provider",
      });
      expect(await stateOf(kept.viewerDocumentId)).toMatchObject({ state: "ready" });
      expect(lists(iso), "every page was asked for").toBe(4);
    } finally {
      await iso.own.stop();
    }
  });

  it("a recheck finds the copy on a later page and makes the session", async () => {
    const iso = await isolated("dws_f7b", { maxDocuments: 20 }, { listPageSize: 3 });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      for (let i = 0; i < 10; i++) iso.own.addExternalDocument();
      const a = await publishPdf(deps, w.alice, "f7b");
      await openWith(deps, w.alice, a.item.id, iso); // the 11th document: on the last page
      const r = await openWith(deps, w.alice, a.item.id, iso, { recheck: true });
      expect(r, "a paged listing answers the recheck").toMatchObject({ recheck: "present", uploaded: false });
      expect(iso.own.uploads).toBe(1);
      expect(lists(iso)).toBe(4);
    } finally {
      await iso.own.stop();
    }
  });
});

describe("a listing that looks complete but is wrongly empty (finding 8)", () => {
  const HOUR = 3600_000;
  type Iso = Awaited<ReturnType<typeof isolated>>;

  /** `n` PDFs, each opened once (a `ready` copy at the fake). */
  async function withCopies(iso: Iso, n: number, prefix: string) {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice"]);
    const opened = [];
    for (let i = 0; i < n; i++) {
      const p = await publishPdf(deps, w.alice, `${prefix}-${i}`);
      const o = await openWith(deps, w.alice, p.item.id, iso);
      opened.push({
        rowId: o.viewerDocumentId,
        externalId: (await rowsFor(p.item.id))[0]?.external_id as string,
      });
    }
    return { deps, opened };
  }
  /** The fake's next listing answers "no documents", complete-looking; later ones are true. */
  function emptyOnce(iso: Iso) {
    let served = 0;
    iso.own.onListPage = (page) =>
      served++ === 0 ? { data: [], next_cursor: null, prev_cursor: null, document_count: 0 } : page;
  }
  const states = async (rows: { rowId: string }[]) =>
    Promise.all(rows.map(async (r) => (await stateOf(r.rowId))?.state));

  it("a wrongly empty listing followed by a correct one marks nothing missing", async () => {
    const iso = await isolated("dws_f8a");
    try {
      const { deps, opened } = await withCopies(iso, 3, "f8a");
      emptyOnce(iso);
      const before = lists(iso);
      const lines: string[] = [];
      const r = await reconcileViewerDocuments(deps, iso.store, { log: (l) => lines.push(l) });
      expect(await states(opened), "no copy is marked missing on a wrongly empty listing").toEqual([
        "ready",
        "ready",
        "ready",
      ]);
      expect(r).toMatchObject({ complete: true, missing: 0, secondListing: "disagreed", missingHeld: 3 });
      expect(lists(iso) - before, "a second listing was taken").toBe(2);
      expect(lines.join("\n")).toContain("secondListing=disagreed missingHeld=3");
    } finally {
      await iso.own.stop();
    }
  });

  it("marks only the copies both listings lack", async () => {
    const iso = await isolated("dws_f8b");
    try {
      const { deps, opened } = await withCopies(iso, 3, "f8b");
      iso.own.documents.delete(opened[1]?.externalId as string); // really deleted outside the hub
      emptyOnce(iso);
      const r = await reconcileViewerDocuments(deps, iso.store, { log: silent });
      expect(r).toMatchObject({ complete: true, missing: 1, secondListing: "disagreed", missingHeld: 2 });
      expect(await states(opened)).toEqual(["ready", "deleted", "ready"]);
    } finally {
      await iso.own.stop();
    }
  });

  it("two agreeing empty listings mark the copies missing, with one warning line", async () => {
    const iso = await isolated("dws_f8c");
    try {
      const { deps, opened } = await withCopies(iso, 3, "f8c");
      iso.own.documents.clear(); // e.g. DWS_API_KEY now names another DWS application
      const before = lists(iso);
      const lines: string[] = [];
      const warnings: string[] = [];
      const r = await reconcileViewerDocuments(deps, iso.store, {
        log: (l) => lines.push(l),
        warn: (l) => warnings.push(l),
      });
      expect(r).toMatchObject({ complete: true, missing: 3, secondListing: "agreed", missingHeld: 0 });
      expect(await states(opened)).toEqual(["deleted", "deleted", "deleted"]);
      expect(lists(iso) - before).toBe(2);
      expect(warnings).toEqual([
        "hub: viewer reconciliation warning: provider=dws_f8c two listings both lack 3 of 3 ready copies; marking them missing, so each uploads again on its next open",
      ]);
    } finally {
      await iso.own.stop();
    }
  });

  it("a few missing copies need no second listing", async () => {
    // 2 of 3: not more than RECONCILE_CONFIRM_MISSING_ABOVE. 3 of 7: not more than half.
    for (const [n, gone] of [
      [3, 2],
      [7, 3],
    ] as const) {
      const iso = await isolated(`dws_f8d_${n}`);
      try {
        const { deps, opened } = await withCopies(iso, n, `f8d-${n}`);
        for (const o of opened.slice(0, gone)) iso.own.documents.delete(o.externalId);
        const before = lists(iso);
        const r = await reconcileViewerDocuments(deps, iso.store, { log: silent });
        expect(r, `${gone} of ${n}`).toMatchObject({ complete: true, missing: gone, secondListing: null });
        expect(lists(iso) - before, `${gone} of ${n}: one listing`).toBe(1);
      } finally {
        await iso.own.stop();
      }
    }
  });

  it("a second listing that fails, or is partial, concludes nothing", async () => {
    for (const how of ["error", "partial"] as const) {
      const iso = await isolated(`dws_f8e_${how}`);
      try {
        const { deps, opened } = await withCopies(iso, 3, `f8e-${how}`);
        const stray = iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
        await reconcileViewerDocuments(deps, iso.store, { log: silent }); // records the stray
        let served = 0;
        iso.own.onListPage = (page) => {
          served++;
          if (served === 1) {
            if (how === "error") iso.own.failNext("list", { status: 500 });
            return { data: [], next_cursor: null, prev_cursor: null, document_count: 0 };
          }
          return { ...page, document_count: page.document_count + 1 };
        };
        const lines: string[] = [];
        const r = await reconcileViewerDocuments(deps, iso.store, {
          deleteUnknown: true,
          log: (l) => lines.push(l),
        });
        expect(r, how).toMatchObject({
          complete: false,
          missing: 0,
          secondListing: "failed",
          missingHeld: 3,
          unknownIds: [],
          unknownDeleted: 0,
        });
        expect(await states(opened), how).toEqual(["ready", "ready", "ready"]);
        expect(await unknownRows(`dws_f8e_${how}`), "the unknown document is left as it was").toEqual([
          { external_id: stray, gone: false, deleted_by_hub: false },
        ]);
        expect(iso.own.documents.has(stray)).toBe(true);
        expect(lines.join("\n")).toMatch(
          /viewer reconciliation held: provider=dws_f8e_\w+ the listing lacks 3 of 3 ready copies and a second listing failed \(.+\); nothing concluded/,
        );
      } finally {
        await iso.own.stop();
      }
    }
  });

  it("when the two listings disagree, no unknown document is deleted in that run", async () => {
    const iso = await isolated("dws_f8f");
    try {
      const { deps } = await withCopies(iso, 3, "f8f");
      const stray = iso.own.addExternalDocument(new Date(Date.now() - 2 * HOUR));
      emptyOnce(iso);
      const r = await reconcileViewerDocuments(deps, iso.store, { deleteUnknown: true, log: silent });
      expect(r).toMatchObject({ secondListing: "disagreed", unknownIds: [stray], unknownDeleted: 0 });
      expect(iso.own.documents.has(stray)).toBe(true);
      // The next run, with listings that agree, deletes it as usual.
      const next = await reconcileViewerDocuments(deps, iso.store, { deleteUnknown: true, log: silent });
      expect(next).toMatchObject({ secondListing: null, unknownDeleted: 1 });
    } finally {
      await iso.own.stop();
    }
  });
});

describe("deleting the item", () => {
  it("deletes its copies after commit; a failed delete stays queued and the purge retries it", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const ok = await publishPdf(deps, w.alice, "deleted");
      await open(deps, w.alice, ok.item.id, { c });
      expect(own.documents.size).toBe(1);
      const r1 = await deleteItem(deps, w.alice, ok.item.id);
      expect(r1).toMatchObject({ viewerDocumentsQueued: 1, viewerDocumentsPending: 0 });
      expect(own.documents.size).toBe(0);
      expect((await rowsFor(ok.item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "item_deleted"],
      ]);

      const flaky = await publishPdf(deps, w.alice, "flaky");
      await open(deps, w.alice, flaky.item.id, { c });
      own.failNext("delete", { status: 503 });
      const r2 = await deleteItem(deps, w.alice, flaky.item.id);
      expect(r2).toMatchObject({ viewerDocumentsQueued: 1, viewerDocumentsPending: 1 });
      expect(own.documents.size).toBe(1);
      const [pending] = await rowsFor(flaky.item.id);
      expect(pending).toMatchObject({ state: "ready", delete_attempts: 1 });
      // The scheduled purge's run.
      const run = await purgeViewerDocuments(deps, c);
      expect(run).toMatchObject({ deleted: 1, failed: 0 });
      expect(own.documents.size).toBe(0);
      expect((await rowsFor(flaky.item.id)).map((r) => r.state)).toEqual(["deleted"]);
    } finally {
      await own.stop();
    }
  });

  it("an item deleted while its upload is in flight leaves no copy at the provider", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const { item } = await publishPdf(deps, w.alice, "mid-upload");
      // Delete only after the fake provider receives the upload, before it answers.
      // A fixed sleep can race either side of that window on a busy runner.
      own.holdUpload = async () => {
        await deleteItem(deps, w.alice, item.id);
      };
      await expect(open(deps, w.alice, item.id, { c })).rejects.toBeInstanceOf(NotFoundError);
      expect(own.uploads).toBe(1);
      expect(own.documents.size).toBe(0);
      const rows = await rowsFor(item.id);
      expect(rows.every((r) => r.state === "deleted")).toBe(true);
      expect(rows.map((r) => r.delete_reason).sort()).toEqual(["item_deleted", "orphaned_upload"]);
    } finally {
      own.holdUpload = null;
      await own.stop();
    }
  });
});

describe("provider refusals", () => {
  it("a quota refusal is a ViewerProviderError of kind quota, and leaves nothing that blocks a later open", async () => {
    const own = await startFakeDws({ maxDocuments: 0 });
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const { item } = await publishPdf(deps, w.alice, "quota");
      await expect(open(deps, w.alice, item.id, { c })).rejects.toMatchObject({ kind: "quota", status: 403 });
      expect((await rowsFor(item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "upload_failed"],
      ]);
      const audit = await listItemAuditEvents(deps, w.alice, item.id);
      expect(audit.entries.filter((e) => e.action === "item.open" && e.outcome === "allowed")).toEqual([]);
      own.maxDocuments = 10;
      expect((await open(deps, w.alice, item.id, { c })).uploaded).toBe(true);
    } finally {
      await own.stop();
    }
  });

  it("an upload refused for its bytes (415) is remembered for the version: no new upload within the window, one after it", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const { item } = await publishPdf(deps, w.alice, "refused-bytes");
      own.failNext("upload", { status: 415, body: { error: "unsupported_media_type" } });
      await expect(open(deps, w.alice, item.id, { c })).rejects.toMatchObject({
        kind: "rejected",
        operation: "upload",
        status: 415,
      });
      expect((await rowsFor(item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "upload_rejected"],
      ]);
      // Within the window: refused again with the same kind, and DWS sees no second upload.
      for (let i = 0; i < 3; i++) {
        await expect(open(deps, w.alice, item.id, { c })).rejects.toMatchObject({
          kind: "rejected",
          operation: "upload",
          status: null,
        });
      }
      expect(own.uploads, "one upload however many opens follow within the window").toBe(1);
      expect(await rowsFor(item.id)).toHaveLength(1);
      // Another version is not affected.
      const other = await publishPdf(deps, w.alice, "other-file");
      expect((await open(deps, w.alice, other.item.id, { c })).uploaded).toBe(true);
      expect(own.uploads).toBe(2);
      // After the window, DWS is asked again.
      await t.handle.sql`
        UPDATE viewer_documents
        SET deleted_at = deleted_at - make_interval(secs => ${VIEWER_UPLOAD_REJECTED_RETRY_MS / 1000 + 1})
        WHERE item_id = ${item.id}`;
      const again = await open(deps, w.alice, item.id, { c });
      expect(again.uploaded).toBe(true);
      expect(own.uploads).toBe(3);
    } finally {
      await own.stop();
    }
  });

  it("an upload that fails for another reason (503) is retried on the next open", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const { item } = await publishPdf(deps, w.alice, "outage");
      own.failNext("upload", { status: 503 });
      await expect(open(deps, w.alice, item.id, { c })).rejects.toMatchObject({
        kind: "unavailable",
        status: 503,
      });
      expect((await rowsFor(item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "upload_failed"],
      ]);
      expect((await open(deps, w.alice, item.id, { c })).uploaded).toBe(true);
      expect(own.uploads).toBe(2);
    } finally {
      await own.stop();
    }
  });

  it("a copy the provider no longer has (session answered 404) is uploaded again, once", async () => {
    const own = await startFakeDws();
    own.sessionsRequireDocument = true; // a provider stricter than live DWS
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const { item } = await publishPdf(deps, w.alice, "lost");
      await open(deps, w.alice, item.id, { c });
      own.documents.clear(); // deleted outside the hub
      const r = await open(deps, w.alice, item.id, { c });
      expect(r.uploaded).toBe(true);
      expect(own.uploads).toBe(2);
      expect((await rowsFor(item.id)).map((x) => [x.state, x.delete_reason])).toEqual([
        ["deleted", "missing_at_provider"],
        ["ready", null],
      ]);
    } finally {
      await own.stop();
    }
  });

  it("any other session error is an error, not 'missing' (C31): nothing is marked deleted", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const { item } = await publishPdf(deps, w.alice, "flaky-session");
      await open(deps, w.alice, item.id, { c });
      for (const status of [400, 403, 500]) {
        own.failNext("session", { status });
        await expect(open(deps, w.alice, item.id, { c })).rejects.toBeInstanceOf(ViewerProviderError);
      }
      expect((await rowsFor(item.id)).map((x) => x.state)).toEqual(["ready"]);
      expect(own.uploads).toBe(1);
    } finally {
      await own.stop();
    }
  });
});

describe("the DWS driver", () => {
  it("maps statuses to kinds and never puts the key or a token in an error message", async () => {
    const own = await startFakeDws();
    own.echoSecrets = true;
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url, timeoutMs: 2_000 });
    try {
      const id = await c.upload(pdf("x"), "application/pdf");
      const s = await c.createSession({
        allowed_documents: [{ document_id: id, permissions: ["read"] }],
        exp: 9e9,
      });
      expect(s.token.split(".")).toHaveLength(3);
      const cases: [Parameters<FakeDws["failNext"]>[0], number, string][] = [
        ["session", 401, "auth"],
        ["session", 403, "auth"],
        ["upload", 402, "quota"],
        ["upload", 429, "quota"],
        ["session", 404, "missing"],
        ["upload", 404, "config"],
        ["delete", 422, "rejected"],
        ["delete", 500, "unavailable"],
      ];
      const messages: string[] = [];
      for (const [op, status, kind] of cases) {
        own.failNext(op, { status });
        const call =
          op === "upload"
            ? c.upload(pdf("y"), "application/pdf")
            : op === "delete"
              ? c.delete(id)
              : c.createSession({
                  allowed_documents: [{ document_id: id, permissions: ["read"] }],
                  exp: 9e9,
                });
        const err = await call.then(
          () => null,
          (e: unknown) => e,
        );
        expect(err, `${op} ${status}`).toMatchObject({ kind, status });
        messages.push((err as Error).message);
      }
      // The key refused: the fake echoes the Authorization header and the last token.
      const wrong = new DwsViewerClient({ apiKey: `${own.apiKey}x`, baseUrl: own.url });
      const refused = await wrong.upload(pdf("z"), "application/pdf").catch((e: Error) => e);
      expect(refused).toMatchObject({ kind: "auth", status: 401 });
      messages.push((refused as Error).message);
      // The fake really did echo them (the check below can fail).
      expect(JSON.stringify(own.issuedTokens)).toContain(s.token);
      for (const m of messages) {
        expect(m).not.toContain(own.apiKey);
        expect(m).not.toContain(s.token);
        for (const part of s.token.split(".")) expect(m).not.toContain(part);
        expect(m).not.toMatch(/eyJ[A-Za-z0-9_-]{5,}\./);
      }
      expect(messages.some((m) => m.includes("[redacted]"))).toBe(true);
      // Network failure and timeout are `unavailable`.
      own.uploadDelayMs = 3_000;
      await expect(c.upload(pdf("slow"), "application/pdf")).rejects.toMatchObject({
        kind: "unavailable",
        status: null,
      });
      own.uploadDelayMs = 0;
    } finally {
      await own.stop();
    }
    const gone = new DwsViewerClient({ apiKey: "k".repeat(20), baseUrl: own.url });
    await expect(gone.countDocuments()).rejects.toMatchObject({ kind: "unavailable", status: null });
  });

  it("on upload, `rejected` means only refused bytes: 404 is config, 408 and 409 are unavailable", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    try {
      const cases: [number, unknown, string][] = [
        [404, { error: "no such route" }, "config"],
        [408, { error: "request timeout" }, "unavailable"],
        [409, { error: "conflict" }, "unavailable"],
        [400, { error: "malformed pdf" }, "rejected"],
        [413, { error: "file size exceeds the limit" }, "rejected"],
        [415, { error: "unsupported media type" }, "rejected"],
        [422, { error: "unprocessable" }, "rejected"],
        [429, { error: "too many requests" }, "quota"],
        [401, { error: "unauthorized" }, "auth"],
      ];
      // Every case is asked first and compared as one table, so a wrong class shows them all.
      const got: string[] = [];
      for (const [status, body] of cases) {
        own.failNext("upload", { status, body });
        const err = await c.upload(pdf("u"), "application/pdf").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ViewerProviderError);
        const e = err as ViewerProviderError;
        got.push(`${e.operation} ${e.status} -> ${e.kind}`);
      }
      expect(got).toEqual(cases.map(([status, , kind]) => `upload ${status} -> ${kind}`));
      // The `missing` rule for sessions and deletes is unchanged.
      own.failNext("delete", { status: 404 });
      await expect(c.delete("NOSUCHDOCUMENT0000000000AB")).resolves.toBe(false);
      own.failNext("session", { status: 404 });
      await expect(
        c.createSession({
          allowed_documents: [{ document_id: "NOSUCHDOCUMENT0000000000AB", permissions: ["read"] }],
          exp: 9e9,
        }),
      ).rejects.toMatchObject({ kind: "missing", status: 404 });
    } finally {
      await own.stop();
    }
  });

  it("reads the listing as live DWS answers it, asking for 100 entries a page", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    try {
      const at = new Date("2026-11-23T02:33:55.826Z");
      const a = own.addExternalDocument(at);
      own.addExternalDocument();
      expect(await c.list()).toEqual({
        complete: true,
        documents: [
          { id: a, createdAt: at },
          { id: expect.any(String), createdAt: expect.any(Date) },
        ],
      });
      expect(own.requests.filter((r) => r.operation === "list").map((r) => r.query)).toEqual([
        { page_size: "100" },
      ]);
      expect(await c.countDocuments()).toBe(2);
    } finally {
      await own.stop();
    }
  });

  describe("a listing of several pages (finding 7)", () => {
    const listQueries = (f: FakeDws) => f.requests.filter((r) => r.operation === "list").map((r) => r.query);
    async function paged(n: number, client: { listPageSize?: number; listMaxPages?: number } = {}) {
      const own = await startFakeDws({ maxDocuments: 1000 });
      const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url, listPageSize: 2, ...client });
      const ids = Array.from({ length: n }, () => own.addExternalDocument());
      return { own, c, ids };
    }

    it("follows next_cursor, passed back as `cursor` with the same page_size, until it is null", async () => {
      const { own, c, ids } = await paged(5);
      try {
        const cursors: (string | null)[] = [];
        const prevs: (string | null)[] = [];
        own.onListPage = (page, req) => {
          cursors.push(req.cursor);
          prevs.push(page.prev_cursor);
          return page;
        };
        const l = await c.list();
        expect(l.complete).toBe(true);
        expect(l.documents.map((d) => d.id)).toEqual(ids);
        expect(cursors).toHaveLength(3);
        expect(cursors[0]).toBeNull();
        expect(prevs[0], "the fake pages as live DWS did").toBeNull();
        expect(prevs[1]).toEqual(expect.any(String));
        expect(listQueries(own)).toEqual([
          { page_size: "2" },
          { page_size: "2", cursor: cursors[1] },
          { page_size: "2", cursor: cursors[2] },
        ]);
        expect(await c.countDocuments()).toBe(5);
      } finally {
        await own.stop();
      }
    });

    it("an opaque cursor is sent URL-encoded", async () => {
      const { own, c } = await paged(3);
      try {
        const odd = "a+b/c=d&e f";
        own.onListPage = (page, req) => (req.cursor === null ? { ...page, next_cursor: odd } : page);
        // The fake cannot decode that cursor and answers 400; what matters is what arrived.
        await expect(c.list()).rejects.toMatchObject({ kind: "rejected", status: 400 });
        expect(listQueries(own)[1]).toEqual({ page_size: "2", cursor: odd });
      } finally {
        await own.stop();
      }
    });

    it("more pages than the limit is incomplete", async () => {
      const { own, c } = await paged(5, { listMaxPages: 2 });
      try {
        expect(await c.list()).toMatchObject({
          complete: false,
          reason: "the listing has more than 2 pages of 2",
        });
        expect(listQueries(own), "it stops at the limit").toHaveLength(2);
        await expect(c.countDocuments()).rejects.toMatchObject({ kind: "unavailable" });
      } finally {
        await own.stop();
      }
    });

    it("a cursor that repeats is incomplete", async () => {
      const { own, c } = await paged(6);
      try {
        own.onListPage = (page, req) => (req.cursor === null ? page : { ...page, next_cursor: req.cursor });
        expect(await c.list()).toMatchObject({
          complete: false,
          reason: "the listing's cursor repeated (page 2)",
        });
        expect(listQueries(own)).toHaveLength(2);
      } finally {
        await own.stop();
      }
    });

    it("a document listed on two pages is incomplete", async () => {
      const { own, c, ids } = await paged(4);
      try {
        own.onListPage = (page, req) =>
          req.cursor === null
            ? page
            : {
                ...page,
                data: [{ id: ids[0] as string, title: "document", created_at: new Date().toISOString() }],
              };
        expect(await c.list()).toMatchObject({
          complete: false,
          reason: "a document is listed twice (page 2)",
        });
      } finally {
        await own.stop();
      }
    });

    it("a document added or deleted between pages is incomplete (document_count changed)", async () => {
      for (const change of ["add", "delete"] as const) {
        const { own, c, ids } = await paged(4);
        try {
          own.onListPage = (page, req) => {
            if (req.cursor === null) {
              if (change === "add") own.addExternalDocument();
              else own.documents.delete(ids[3] as string);
            }
            return page;
          };
          expect(await c.list(), change).toMatchObject({
            complete: false,
            reason: `the document count changed between pages (4, then ${change === "add" ? 5 : 3} on page 2)`,
          });
        } finally {
          await own.stop();
        }
      }
    });

    it("a document_count other than the entries collected is incomplete", async () => {
      const { own, c } = await paged(3);
      try {
        own.onListPage = (page) => ({ ...page, document_count: 4 });
        expect(await c.list()).toMatchObject({
          complete: false,
          reason: "the listing holds 3 of 4 documents",
        });
      } finally {
        await own.stop();
      }
    });

    it("a page that fails is an error, not a shorter listing", async () => {
      const { own, c } = await paged(5);
      try {
        own.onListPage = (page, req) => {
          if (req.cursor === null) own.failNext("list", { status: 502 });
          return page;
        };
        await expect(c.list()).rejects.toMatchObject({ kind: "unavailable", status: 502 });
      } finally {
        await own.stop();
      }
    });

    it("refuses a page size or page limit that is not a positive integer", () => {
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(() => new DwsViewerClient({ apiKey: "k", listPageSize: bad })).toThrow(TypeError);
        expect(() => new DwsViewerClient({ apiKey: "k", listMaxPages: bad })).toThrow(TypeError);
      }
    });
  });

  it("deleting an unknown document is 'not there' (false), not an error", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url });
    try {
      expect(await c.delete("NOSUCHDOCUMENT0000000000AB")).toBe(false);
    } finally {
      await own.stop();
    }
  });

  it("uploads with the version's canonical kind media type without uploadMediaType override even when shared blobs.media_type belongs to another kind (M6c Q6)", async () => {
    const own = await startFakeDws();
    const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url, timeoutMs: 5_000 });
    const deps = memoryDeps(t.db);
    try {
      const w = await makeOrg(t.db, ["alice"]);
      const samePdfBytes = pdf("shared-html-then-pdf");
      // First writer stores the exact same bytes as HTML -> shared blobs.media_type is text/html.
      await publishItem(deps, w.alice, {
        kind: "html",
        title: "HTML first writer",
        bytes: samePdfBytes,
        mediaType: "text/html",
      });
      const pdfItem = await publishItem(deps, w.alice, {
        kind: "pdf",
        title: "PDF second writer",
        bytes: samePdfBytes,
        mediaType: "application/pdf",
      });

      const sameOfficeBytes = bytes("PK\x03\x04shared-docx-then-xlsx");
      await publishItem(deps, w.alice, {
        kind: "docx",
        title: "DOCX first writer",
        bytes: sameOfficeBytes,
        mediaType: ITEM_MEDIA_TYPE.docx,
      });
      const xlsxItem = await publishItem(deps, w.alice, {
        kind: "xlsx",
        title: "XLSX second writer",
        bytes: sameOfficeBytes,
        mediaType: ITEM_MEDIA_TYPE.xlsx,
      });

      const [pdfBlob] = await t.handle.sql<{ media_type: string }[]>`
        SELECT media_type FROM blobs WHERE org_id = ${w.orgId} AND sha256 = ${sha256Hex(samePdfBytes)}`;
      const [officeBlob] = await t.handle.sql<{ media_type: string }[]>`
        SELECT media_type FROM blobs WHERE org_id = ${w.orgId} AND sha256 = ${sha256Hex(sameOfficeBytes)}`;
      expect(pdfBlob?.media_type).toBe("text/html");
      expect(officeBlob?.media_type).toBe(ITEM_MEDIA_TYPE.docx);

      // Call openViewerDocument WITHOUT uploadMediaType: locateVersionBlob's canonical mediaType must be sent.
      await openViewerDocument(deps, w.alice, pdfItem.item.id, null, {
        store: c,
        maxDocuments: 100,
        dataClasses: ["working"],
        protectOpenedWithinMs: 0,
        log: silent,
        session: readSession(c),
      });
      await openViewerDocument(deps, w.alice, xlsxItem.item.id, null, {
        store: c,
        maxDocuments: 100,
        dataClasses: ["working"],
        protectOpenedWithinMs: 0,
        log: silent,
        session: readSession(c),
      });

      expect(own.requests.filter((r) => r.operation === "upload").map((r) => r.contentType)).toEqual([
        ITEM_MEDIA_TYPE.pdf,
        ITEM_MEDIA_TYPE.xlsx,
      ]);
    } finally {
      await own.stop();
    }
  });
});
