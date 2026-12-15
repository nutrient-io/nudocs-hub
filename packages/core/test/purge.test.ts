// Bytes are deleted only after the delete transaction commits, via blob_purges.
import { describe, expect, it } from "vitest";
import {
  type BlobAddress,
  type BlobRef,
  type BlobStore,
  blobKey,
  deleteItem,
  getItem,
  MemoryBlobStore,
  NotFoundError,
  newId,
  publishItem,
  purgePendingBlobs,
  readVersionBytes,
  type StoredBlob,
  setGrant,
  sha256Hex,
} from "../src/index.js";
import { bytes, makeOrg, s3Store, text, useTestDatabase, VIAS } from "./helpers.js";

// Every case runs on Postgres directly and through PgBouncer in transaction mode.
const dbs = { direct: useTestDatabase(), pgbouncer: useTestDatabase({ via: "pgbouncer" }) } as const;

/**
 * Wraps a store; `delete` throws while `failDeletes` is true, and calls `onDelete` (if set)
 * before deleting. Everything else passes through.
 */
class FlakyStore implements BlobStore {
  failDeletes = false;
  deleteCalls = 0;
  onDelete: ((address: BlobAddress) => void) | undefined;
  constructor(readonly inner: BlobStore) {}
  put(namespace: string, data: Uint8Array, mediaType: string): Promise<StoredBlob> {
    return this.inner.put(namespace, data, mediaType);
  }
  get(ref: BlobRef): Promise<Uint8Array> {
    return this.inner.get(ref);
  }
  has(address: BlobAddress): Promise<boolean> {
    return this.inner.has(address);
  }
  async delete(address: BlobAddress): Promise<boolean> {
    this.deleteCalls++;
    this.onDelete?.(address);
    if (this.failDeletes) throw new Error("simulated object storage outage");
    return this.inner.delete(address);
  }
}

const page = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

// The purge rules are about BlobStore semantics (has/delete), so they run on the in-memory
// driver and on the S3 driver against the docker-compose object store.
const stores: [string, () => Promise<BlobStore>][] = [
  ["memory", async () => new MemoryBlobStore()],
  ["s3", () => s3Store()],
];
const cases = VIAS.flatMap((via) => stores.map(([name, make]) => [`${name}, ${via}`, via, make] as const));

describe.each(cases)("blob purges (%s)", (_name, via, makeInner) => {
  const t = dbs[via];

  async function purgeRows(orgId: string) {
    return t.handle.sql<
      {
        id: string;
        sha256: string;
        storage_key: string;
        completed_at: Date | null;
        attempts: number;
        last_error: string | null;
      }[]
    >`SELECT id, sha256, storage_key, completed_at, attempts, last_error FROM blob_purges
      WHERE org_id = ${orgId} ORDER BY requested_at, id`;
  }

  it("a delete transaction that fails after queuing purges leaves the item, its rows and its bytes intact", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const blobs = await makeInner();
    const deps = { db: t.db, blobs };
    const { item, version } = await publishItem(deps, w.alice, page("Survives a failed commit"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const address = { namespace: w.orgId, sha256: sha256Hex(bytes("<p>Survives a failed commit</p>")) };

    const failing = {
      ...deps,
      hooks: {
        beforeCommit(op: string) {
          if (op === "item.delete") throw new Error("injected failure before COMMIT");
        },
      },
    };
    await expect(deleteItem(failing, w.alice, item.id)).rejects.toThrow("injected failure before COMMIT");

    // Bytes first: this is what a premature delete would break.
    expect(await blobs.has(address)).toBe(true);
    expect(text((await readVersionBytes(deps, w.bob, item.id, version.id)).bytes)).toBe(
      "<p>Survives a failed commit</p>",
    );
    // Rows: item live, grant still there, blob row and version links intact, nothing queued.
    expect((await getItem(deps, w.alice, item.id)).id).toBe(item.id);
    const sql = t.handle.sql;
    const [counts] = await sql`SELECT
        (SELECT count(*)::int FROM grants WHERE item_id = ${item.id}) AS grants,
        (SELECT count(*)::int FROM version_blobs WHERE version_id = ${version.id}) AS links,
        (SELECT count(*)::int FROM blobs WHERE org_id = ${w.orgId}) AS blobs,
        (SELECT count(*)::int FROM items WHERE id = ${item.id} AND deleted_at IS NULL) AS live`;
    expect(counts).toEqual({ grants: 1, links: 1, blobs: 1, live: 1 });
    expect(await purgeRows(w.orgId)).toEqual([]);
  });

  it("a storage failure leaves a pending purge, the item is still deleted, and a later run completes it", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const { item } = await publishItem(deps, w.alice, page("Outage during purge"));
    const address = { namespace: w.orgId, sha256: sha256Hex(bytes("<p>Outage during purge</p>")) };

    store.failDeletes = true;
    const result = await deleteItem(deps, w.alice, item.id);
    expect(result).toMatchObject({ blobsPurged: 1, bytesDeleted: 0, purgesPending: 1 });
    await expect(getItem(deps, w.alice, item.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await store.has(address)).toBe(true); // leaked, not lost
    const [pending] = await purgeRows(w.orgId);
    expect(pending).toMatchObject({
      completed_at: null,
      attempts: 1,
      last_error: "simulated object storage outage",
    });

    store.failDeletes = false;
    const later = await purgePendingBlobs(deps, { ids: [pending?.id as string] });
    expect(later).toEqual({
      attempted: 1,
      completed: 1,
      bytesDeleted: 1,
      stillReferenced: 0,
      failed: 0,
      deferred: 0,
    });
    expect(await store.has(address)).toBe(false);
    const [done] = await purgeRows(w.orgId);
    expect(done?.completed_at).not.toBeNull();
    expect(done).toMatchObject({ attempts: 2, last_error: null });
  });

  it("bytes re-published between the delete and the purge survive, and the purge is completed without deleting", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const first = await publishItem(deps, w.alice, page("Phoenix"));
    const address = { namespace: w.orgId, sha256: sha256Hex(bytes("<p>Phoenix</p>")) };

    store.failDeletes = true; // keeps the purge pending after the delete commits
    expect(await deleteItem(deps, w.alice, first.item.id)).toMatchObject({ purgesPending: 1 });
    store.failDeletes = false;
    const again = await publishItem(deps, w.alice, page("Phoenix"));

    const deletesBefore = store.deleteCalls;
    const r = await purgePendingBlobs(deps);
    expect(r).toMatchObject({ completed: 1, bytesDeleted: 0, stillReferenced: 1, failed: 0 });
    expect(store.deleteCalls).toBe(deletesBefore); // the store was not even asked
    expect(await store.has(address)).toBe(true);
    expect(text((await readVersionBytes(deps, w.alice, again.item.id, again.version.id)).bytes)).toBe(
      "<p>Phoenix</p>",
    );
    const [row] = await purgeRows(w.orgId);
    expect(row?.completed_at).not.toBeNull();
    const [ev] = await t.handle.sql`SELECT detail FROM audit_events
      WHERE org_id = ${w.orgId} AND action = 'blob.purge'`;
    expect(ev?.detail).toMatchObject({ purgeId: row?.id, bytesDeleted: false, stillReferenced: true });
  });

  it("a purge waits for a writer holding the storage-key lock and keeps bytes the writer references", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const data = bytes("<p>Writer in flight</p>");
    const { item } = await publishItem(deps, w.alice, page("Writer in flight"));
    store.failDeletes = true;
    await deleteItem(deps, w.alice, item.id);
    store.failDeletes = false;
    const [pending] = await purgeRows(w.orgId);
    const key = pending?.storage_key as string;
    const address = { namespace: w.orgId, sha256: sha256Hex(data) };

    // A writer (as the final transaction of publishItem/addVersion does) holds the key lock,
    // has the bytes, and is about to commit its blob row.
    let purge: Promise<unknown> | undefined;
    let settled = false;
    await t.handle.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
      purge = purgePendingBlobs(deps).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false); // blocked on the lock, has not looked yet
      await tx`INSERT INTO blobs (org_id, sha256, size, media_type, storage_key)
               VALUES (${w.orgId}, ${address.sha256}, ${data.byteLength}, 'text/html', ${key})`;
    });
    expect(await purge).toMatchObject({ completed: 1, bytesDeleted: 0, stillReferenced: 1 });
    expect(await store.has(address)).toBe(true);
  });

  it("purgePendingBlobs is idempotent", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const { item } = await publishItem(deps, w.alice, page("Purge me once"));
    store.failDeletes = true;
    await deleteItem(deps, w.alice, item.id);
    store.failDeletes = false;
    const [pending] = await purgeRows(w.orgId);
    const ids = [pending?.id as string];

    // Two concurrent runs and one after: exactly one completion and one audit row.
    const [r1, r2] = await Promise.all([purgePendingBlobs(deps, { ids }), purgePendingBlobs(deps, { ids })]);
    const r3 = await purgePendingBlobs(deps, { ids });
    expect((r1?.completed ?? 0) + (r2?.completed ?? 0)).toBe(1);
    expect((r1?.bytesDeleted ?? 0) + (r2?.bytesDeleted ?? 0)).toBe(1);
    expect(r3).toEqual({
      attempted: 0,
      completed: 0,
      bytesDeleted: 0,
      stillReferenced: 0,
      failed: 0,
      deferred: 0,
    });
    const [row] = await purgeRows(w.orgId);
    expect(row?.completed_at).not.toBeNull();
    const audits = await t.handle.sql`SELECT id FROM audit_events
      WHERE org_id = ${w.orgId} AND action = 'blob.purge' AND detail->>'purgeId' = ${row?.id as string}`;
    expect(audits).toHaveLength(1);
  });

  async function leaseRows(orgId: string) {
    return t.handle.sql<
      { id: string; sha256: string; completed_at: Date | null; delete_lease_id: string | null }[]
    >`SELECT id, sha256, completed_at, delete_lease_id FROM blob_purges
      WHERE org_id = ${orgId} ORDER BY requested_at, id`;
  }

  it("an abort during a row's store delete finishes that row and leaves every later row pending, unleased, bytes intact", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    store.failDeletes = true; // keeps each item's purge pending after its delete commits
    for (const name of ["Abort one", "Abort two", "Abort three"]) {
      const { item } = await publishItem(deps, w.alice, page(name));
      await deleteItem(deps, w.alice, item.id);
    }
    store.failDeletes = false;
    const ids = (await leaseRows(w.orgId)).map((r) => r.id);
    expect(ids).toHaveLength(3);

    try {
      const controller = new AbortController();
      const deletedWhileAborting: string[] = [];
      store.onDelete = (address) => {
        deletedWhileAborting.push(address.sha256);
        controller.abort(); // shutdown arrives while the first row's bytes are being deleted
      };
      const r = await purgePendingBlobs(deps, { ids, signal: controller.signal });

      // Exactly one row was started, and it was finished: bytes deleted and the row completed.
      expect(r).toEqual({
        attempted: 1,
        completed: 1,
        bytesDeleted: 1,
        stillReferenced: 0,
        failed: 0,
        deferred: 0,
      });
      expect(deletedWhileAborting).toHaveLength(1);
      const rows = await leaseRows(w.orgId);
      const [first, ...rest] = rows;
      expect(first?.id).toBe(ids[0]);
      expect(first?.sha256).toBe(deletedWhileAborting[0]);
      expect(first?.completed_at).not.toBeNull();
      expect(first?.delete_lease_id).toBeNull();
      expect(await store.has({ namespace: w.orgId, sha256: first?.sha256 as string })).toBe(false);

      // No later row was looked at after the abort: still pending, no lease, bytes still there.
      expect(rest).toHaveLength(2);
      for (const row of rest) {
        expect(row.completed_at, "a later row must stay pending after the abort").toBeNull();
        expect(row.delete_lease_id, "an abort must never leave a delete lease").toBeNull();
        expect(await store.has({ namespace: w.orgId, sha256: row.sha256 })).toBe(true);
      }
    } finally {
      store.onDelete = undefined;
      await purgePendingBlobs(deps, { ids }); // never leave pending rows for later general runs
    }
  });

  it("a general run takes never-tried rows before rows that keep failing, so failures cannot starve newer purges", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const sql = t.handle.sql;
    const [others] = await sql`SELECT count(*)::int AS n FROM blob_purges WHERE completed_at IS NULL`;
    expect(others?.n, "premise: no other test left a pending purge in this database").toBe(0);
    // Three old rows whose deletes keep failing (attempts 3, an hour old)...
    const failing = ["one", "two", "three"].map((s) => ({
      namespace: w.orgId,
      sha256: sha256Hex(bytes(`<p>Keeps failing ${s} ${w.orgId}</p>`)),
    }));
    const failingShas = new Set(failing.map((a) => a.sha256));
    const failingIds: string[] = [];
    for (const a of failing) {
      const id = newId("blobPurge");
      failingIds.push(id);
      await sql`INSERT INTO blob_purges (id, org_id, sha256, storage_key, requested_at, attempts, last_error)
                VALUES (${id}, ${w.orgId}, ${a.sha256}, ${blobKey(a)}, now() - interval '1 hour', 3,
                        'simulated object storage outage')`;
    }
    // ...and one new row, never tried, whose bytes are in the store and used by nothing.
    const fresh = bytes(`<p>Never tried ${w.orgId}</p>`);
    const freshAddress = { namespace: w.orgId, sha256: sha256Hex(fresh) };
    await store.put(w.orgId, fresh, "text/html");
    const freshId = newId("blobPurge");
    await sql`INSERT INTO blob_purges (id, org_id, sha256, storage_key)
              VALUES (${freshId}, ${w.orgId}, ${freshAddress.sha256}, ${blobKey(freshAddress)})`;
    store.onDelete = (address) => {
      if (failingShas.has(address.sha256)) throw new Error("simulated object storage outage");
    };
    try {
      // Fewer slots than failing rows: with the old oldest-first order all go to failing rows.
      const r = await purgePendingBlobs(deps, { limit: 2 });
      expect(r).toMatchObject({ attempted: 2, completed: 1, bytesDeleted: 1, failed: 1 });
      const rows = await purgeRows(w.orgId);
      const freshRow = rows.find((row) => row.id === freshId);
      expect(freshRow?.completed_at, "the never-tried purge ran").not.toBeNull();
      expect(await store.has(freshAddress)).toBe(false);
      // The failing rows still share the remaining slot, oldest first among equals.
      expect(rows.filter((row) => failingIds.includes(row.id)).map((row) => row.attempts)).toEqual([4, 3, 3]);
    } finally {
      store.onDelete = undefined;
      await purgePendingBlobs(deps, { ids: [...failingIds, freshId] }); // leave nothing pending
    }
  });

  it("a general run keeps a slot for a row already tried, so a flood of never-tried rows cannot postpone its retry", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const sql = t.handle.sql;
    const [others] = await sql`SELECT count(*)::int AS n FROM blob_purges WHERE completed_at IS NULL`;
    expect(others?.n, "premise: no other test left a pending purge in this database").toBe(0);
    // One row that failed once (storage has since recovered)...
    const retry = { namespace: w.orgId, sha256: sha256Hex(bytes(`<p>Failed once ${w.orgId}</p>`)) };
    const retryId = newId("blobPurge");
    await sql`INSERT INTO blob_purges (id, org_id, sha256, storage_key, requested_at, attempts, last_error)
              VALUES (${retryId}, ${w.orgId}, ${retry.sha256}, ${blobKey(retry)}, now() - interval '1 hour', 1,
                      'simulated object storage outage')`;
    // ...and as many never-tried rows as the run has slots.
    const limit = 10;
    const freshIds: string[] = [];
    for (let i = 0; i < limit; i++) {
      const a = { namespace: w.orgId, sha256: sha256Hex(bytes(`<p>Flood ${i} ${w.orgId}</p>`)) };
      const id = newId("blobPurge");
      freshIds.push(id);
      await sql`INSERT INTO blob_purges (id, org_id, sha256, storage_key) VALUES (${id}, ${w.orgId}, ${a.sha256}, ${blobKey(a)})`;
    }
    try {
      const r = await purgePendingBlobs(deps, { limit });
      expect(r).toMatchObject({ attempted: limit, completed: limit, failed: 0 });
      const rows = await purgeRows(w.orgId);
      const retried = rows.find((row) => row.id === retryId);
      expect(retried?.completed_at, "the row tried before got one of the slots").not.toBeNull();
      expect(rows.filter((row) => freshIds.includes(row.id) && row.completed_at === null)).toHaveLength(1);
    } finally {
      await purgePendingBlobs(deps, { ids: [retryId, ...freshIds] }); // leave nothing pending
    }
  });

  it("a general run fills its batch with never-tried rows when there are fewer retries than reserved slots", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const sql = t.handle.sql;
    const [others] = await sql`SELECT count(*)::int AS n FROM blob_purges WHERE completed_at IS NULL`;
    expect(others?.n, "premise: no other test left a pending purge in this database").toBe(0);
    // As many never-tried rows as the run has slots, and no row tried before.
    const limit = 10;
    const ids: string[] = [];
    for (let i = 0; i < limit; i++) {
      const a = { namespace: w.orgId, sha256: sha256Hex(bytes(`<p>Batch ${i} ${w.orgId}</p>`)) };
      const id = newId("blobPurge");
      ids.push(id);
      await sql`INSERT INTO blob_purges (id, org_id, sha256, storage_key) VALUES (${id}, ${w.orgId}, ${a.sha256}, ${blobKey(a)})`;
    }
    try {
      const r = await purgePendingBlobs(deps, { limit });
      expect(r, "the reserved retry slot goes to a never-tried row").toMatchObject({
        attempted: limit,
        completed: limit,
      });
      const rows = await purgeRows(w.orgId);
      expect(rows.filter((row) => ids.includes(row.id) && row.completed_at === null)).toHaveLength(0);
    } finally {
      await purgePendingBlobs(deps, { ids }); // leave nothing pending
    }
  });

  it("a signal aborted before the call touches nothing: no stale reservation is expired, no pending purge is looked at", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const store = new FlakyStore(await makeInner());
    const deps = { db: t.db, blobs: store };
    const sql = t.handle.sql;
    // A pending purge with its bytes still in the store.
    store.failDeletes = true;
    const { item } = await publishItem(deps, w.alice, page("Already aborted"));
    await deleteItem(deps, w.alice, item.id);
    store.failDeletes = false;
    const pendingAddress = { namespace: w.orgId, sha256: sha256Hex(bytes("<p>Already aborted</p>")) };
    // A reservation an hour old (past the default 30 minutes), its bytes, no blob row: a dead upload.
    const orphan = bytes("<p>Orphan of an aborted run</p>");
    const orphanAddress = { namespace: w.orgId, sha256: sha256Hex(orphan) };
    await store.put(w.orgId, orphan, "text/html");
    await sql`INSERT INTO blob_uploads (id, org_id, sha256, storage_key, created_at)
              VALUES (${newId("blobUpload")}, ${w.orgId}, ${orphanAddress.sha256}, ${blobKey(orphanAddress)},
                      now() - interval '1 hour')`;
    const purgesBefore = await purgeRows(w.orgId);
    expect(purgesBefore).toHaveLength(1);
    const deletesBefore = store.deleteCalls;

    try {
      const r = await purgePendingBlobs(deps, { signal: AbortSignal.abort() });
      expect(r).toEqual({
        attempted: 0,
        completed: 0,
        bytesDeleted: 0,
        stillReferenced: 0,
        failed: 0,
        deferred: 0,
      });
      const [uploads] = await sql`SELECT count(*)::int AS n FROM blob_uploads WHERE org_id = ${w.orgId}`;
      expect(uploads?.n, "the stale reservation must not be expired by an aborted run").toBe(1);
      expect(await purgeRows(w.orgId), "no purge queued, the pending one untouched").toEqual(purgesBefore);
      expect(store.deleteCalls).toBe(deletesBefore);
      expect(await store.has(pendingAddress)).toBe(true);
      expect(await store.has(orphanAddress)).toBe(true);
    } finally {
      await sql`DELETE FROM blob_uploads WHERE org_id = ${w.orgId}`;
      const pending = (await purgeRows(w.orgId)).filter((p) => p.completed_at === null).map((p) => p.id);
      await purgePendingBlobs(deps, { ids: pending });
      await store.delete(orphanAddress);
    }
  });
});
