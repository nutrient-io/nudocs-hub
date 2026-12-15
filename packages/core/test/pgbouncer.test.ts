// The hub through PgBouncer in transaction mode (the docker-compose `pgbouncer` service), the
// mode Fly Managed Postgres' pooler was found in on 2026-11-20 (). In that mode a
// client's consecutive transactions may run on different server connections, so nothing may
// rely on session state: not a session advisory lock, not a named prepared statement.
//
// purge.test.ts and concurrency.test.ts also run every case through the pooler. This file
// holds the calibration (the pooler really is in transaction mode), the prepared-statement
// choice in connect(), and the purge-versus-publish interleaving that a session lock could not
// exclude through the pooler.
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addArtifactFile,
  addVersion,
  type BlobAddress,
  type BlobRef,
  type BlobStore,
  type CoreDeps,
  checkAddArtifactFileAdmission,
  connect,
  deleteArtifactFile,
  deleteItem,
  getArtifactFile,
  listArtifactFiles,
  listVersions,
  MemoryBlobStore,
  PURGE_DELETE_LEASE_MS,
  publishItem,
  purgeDeletedItemPageData,
  purgePendingBlobs,
  readVersionBytes,
  StorageBusyError,
  type StoredBlob,
  sha256Hex,
} from "../src/index.js";
import { PURGE_WAIT_MS } from "../src/services/uploads.js";
import { bytes, createTestDatabase, makeOrg, type TestDatabase, text, VIAS, type Via } from "./helpers.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const page = (content: string) => ({
  kind: "html" as const,
  title: content,
  bytes: bytes(content),
  mediaType: "text/html",
});

/**
 * Wraps a store and records the order of put and delete calls. While `holdDeletes` is set, a
 * delete waits (after it is recorded, before it touches the inner store) until `releaseDeletes`.
 * `failDeletes` makes delete throw.
 */
class RecordingStore implements BlobStore {
  events: string[] = [];
  holdDeletes = false;
  failDeletes = false;
  #held: (() => void)[] = [];
  constructor(readonly inner: BlobStore) {}
  async put(namespace: string, data: Uint8Array, mediaType: string): Promise<StoredBlob> {
    this.events.push("put");
    return this.inner.put(namespace, data, mediaType);
  }
  get(ref: BlobRef): Promise<Uint8Array> {
    return this.inner.get(ref);
  }
  has(address: BlobAddress): Promise<boolean> {
    return this.inner.has(address);
  }
  async delete(address: BlobAddress): Promise<boolean> {
    this.events.push("delete:start");
    if (this.holdDeletes) await new Promise<void>((resolve) => this.#held.push(resolve));
    if (this.failDeletes) throw new Error("simulated object storage outage");
    const deleted = await this.inner.delete(address);
    this.events.push("delete:end");
    return deleted;
  }
  /** Waits until a delete is held, or `ms` passed; returns whether one is. */
  async waitForHeldDelete(ms = 5000): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.#held.length === 0 && Date.now() < until) await sleep(10);
    return this.#held.length > 0;
  }
  releaseDeletes(): void {
    this.holdDeletes = false;
    for (const r of this.#held.splice(0)) r();
  }
}

describe("the test pooler (calibration)", () => {
  let h: (TestDatabase & { url: string }) | undefined;
  beforeAll(async () => {
    h = await createTestDatabase({ via: "pgbouncer", migrate: false });
  });
  afterAll(async () => {
    await h?.drop();
  });

  /** Server backends seen by `n` clients that are all connected at the same time. */
  async function backendsSeen(url: string, n: number): Promise<number> {
    const clients = Array.from({ length: n }, () =>
      postgres(url, { max: 1, prepare: false, onnotice: () => {} }),
    );
    try {
      const pids = await Promise.all(
        clients.map(async (c) => (await c<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]?.pid),
      );
      return new Set(pids).size;
    } finally {
      await Promise.all(clients.map((c) => c.end({ timeout: 5 })));
    }
  }

  it("is in transaction mode: six connected clients share at most two server connections (six directly)", async () => {
    const db = h as TestDatabase & { url: string };
    // In session mode each connected client keeps its own server connection, so six clients
    // would need six (and with a pool of two, four of them would wait for ever).
    expect(await backendsSeen(db.directUrl, 6)).toBe(6);
    expect(await backendsSeen(db.url, 6)).toBeLessThanOrEqual(2);
  });

  it("hands a reserved client a different server connection while another client holds a transaction", async () => {
    // Every pid below is forced by the pool size (DEFAULT_POOL_SIZE=2 in docker-compose.yml; the
    // test above shows at most two), not by which idle server connection PgBouncer picks: a
    // client in a transaction holds one of the two, so every other client gets the other one.
    // The old form asserted that b got the connection `reserved` had just released, which is
    // PgBouncer's choice (newest idle first); it failed once in CI on 2026-11-23 (run 45285936493,
    // b got pid 642, not 635).
    const db = h as TestDatabase & { url: string };
    const a = postgres(db.url, { max: 1, prepare: false, onnotice: () => {} });
    const b = postgres(db.url, { max: 1, prepare: false, onnotice: () => {} });
    const c = postgres(db.url, { max: 1, prepare: false, onnotice: () => {} });
    const pid = async (q: postgres.Sql | postgres.TransactionSql | postgres.ReservedSql) =>
      (await q<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]?.pid;
    /** Opens a transaction on `client`, resolves with its pid, and holds it until `commit()`. */
    function hold(client: postgres.Sql) {
      let commit = () => {};
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let started: (pid: number | undefined) => void = () => {};
      let failed: (err: unknown) => void = () => {};
      const pidSeen = new Promise<number | undefined>((resolve, reject) => {
        started = resolve;
        failed = reject;
      });
      pidSeen.catch(() => {}); // awaited by the test; this only keeps an unawaited one quiet
      const done = client.begin(async (tx) => {
        started(await pid(tx));
        await committed;
      });
      // If begin() or the pid query fails, the test gets that error instead of waiting for a pid.
      done.catch(failed);
      return {
        pid: pidSeen,
        commit: async () => {
          commit();
          await done;
        },
      };
    }
    const txs: { commit: () => Promise<void> }[] = [];
    try {
      const reserved = await a.reserve();
      try {
        // b's transaction holds one server connection; `reserved` can only run on the other.
        const txB = hold(b);
        txs.push(txB);
        const heldByB = await txB.pid;
        const first = await pid(reserved);
        expect(first).not.toBe(heldByB);

        // `reserved` is between transactions, so its server connection is free: c gets it.
        const txC = hold(c);
        txs.push(txC);
        expect(await txC.pid).toBe(first);

        // With c on that connection, `reserved`'s next query runs on the one b gives back. A
        // session advisory lock taken by `reserved` would now belong to c's server connection.
        await txB.commit();
        const second = await pid(reserved);
        expect(second).toBe(heldByB);
        expect(second).not.toBe(first);
      } finally {
        reserved.release();
      }
    } finally {
      await Promise.allSettled(txs.map((t) => t.commit()));
      await Promise.all([a.end({ timeout: 5 }), b.end({ timeout: 5 }), c.end({ timeout: 5 })]);
    }
  });
});

describe("prepared statements through the pooler (why connect() sets prepare: false)", () => {
  let h: (TestDatabase & { url: string }) | undefined;
  beforeAll(async () => {
    h = await createTestDatabase({ via: "pgbouncer", migrate: false });
  });
  afterAll(async () => {
    await h?.drop();
  });

  /**
   * Client `a` runs a parameterised query, then (while `c` holds the server connection `a`
   * used) runs it again inside a transaction, which the pooler serves on the other server
   * connection. Rounds repeat so that both connections have been used both ways.
   */
  async function run(a: postgres.Sql, c: postgres.Sql): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await a`SELECT ${i}::int AS n`;
      await c.begin(async (tx) => {
        await tx`SELECT 1`;
        await a.begin(async (atx) => {
          await atx`SELECT ${i}::int AS n`;
        });
      });
    }
  }

  it("calibration: with prepare: true a statement prepared on one server connection is missing on the other", async () => {
    const db = h as TestDatabase & { url: string };
    const a = postgres(db.url, { max: 1, prepare: true, onnotice: () => {} });
    const c = postgres(db.url, { max: 1, prepare: true, onnotice: () => {} });
    try {
      await expect(run(a, c)).rejects.toMatchObject({ code: "26000" }); // invalid_sql_statement_name
    } finally {
      await Promise.all([a.end({ timeout: 5 }), c.end({ timeout: 5 })]);
    }
  });

  it("connect()'s pool runs the same queries through the pooler", async () => {
    const db = h as TestDatabase & { url: string };
    const a = connect(db.url, { max: 1 });
    const c = connect(db.url, { max: 1 });
    try {
      await expect(run(a.sql, c.sql)).resolves.toBeUndefined();
    } finally {
      await Promise.all([a.close(), c.close()]);
    }
  });
});

describe.each(VIAS)("a purge deleting bytes and a publish of the same bytes (%s)", (via: Via) => {
  let h: (TestDatabase & { url: string }) | undefined;
  let observer: postgres.Sql | undefined;
  beforeAll(async () => {
    h = await createTestDatabase({ via });
    observer = postgres(h.directUrl, { max: 1, prepare: false, onnotice: () => {} });
  });
  afterAll(async () => {
    await observer?.end({ timeout: 5 });
    await h?.drop();
  });
  const db = () => (h as TestDatabase).db;
  const sql = () => (h as TestDatabase).sql;

  /** The org's pending purge rows; the lease tests run only those, so other tests' rows cannot interfere. */
  async function pendingPurgeIds(orgId: string): Promise<string[]> {
    const rows = await sql()<{ id: string }[]>`SELECT id FROM blob_purges
      WHERE org_id = ${orgId} AND completed_at IS NULL`;
    return rows.map((r) => r.id);
  }

  /** Advisory locks held or awaited on the test database, read on Postgres itself. */
  async function advisoryLocks(): Promise<number> {
    const [row] = await (observer as postgres.Sql)<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    return row?.n ?? -1;
  }

  it("the publish does not upload until the delete has returned, and its bytes survive", async () => {
    const w = await makeOrg(db(), ["alice", "bob"]);
    const inner = new MemoryBlobStore();
    const store = new RecordingStore(inner);
    const deps: CoreDeps = { db: db(), blobs: store };
    const content = "<p>Deleted and published at once</p>";
    const address = { namespace: w.orgId, sha256: sha256Hex(bytes(content)) };
    const first = await publishItem(deps, w.alice, page(content));

    // deleteItem commits, then runs its own purge, which is held inside the store's delete.
    store.events = [];
    store.holdDeletes = true;
    const deleting = deleteItem(deps, w.alice, first.item.id);
    expect(await store.waitForHeldDelete()).toBe(true);

    // Bob publishes the same bytes while the delete is in flight. Give the publish time to
    // reserve and upload if anything lets it.
    const publishing = publishItem(deps, w.bob, page(content));
    publishing.catch(() => {});
    await sleep(500);
    store.releaseDeletes();
    const deleted = await deleting;
    const second = await publishing;

    // The property: bytes a publish references are never deleted.
    expect(await inner.has(address)).toBe(true);
    expect(text((await readVersionBytes(deps, w.bob, second.item.id, second.version.id)).bytes)).toBe(
      content,
    );
    // Why: the upload started only after the delete returned.
    expect(store.events).toEqual(["delete:start", "delete:end", "put"]);
    expect(deleted).toMatchObject({ bytesDeleted: 1, purgesPending: 0 });
    // And nothing is left locked on the server.
    expect(await advisoryLocks()).toBe(0);
  });

  it("a lease left by a purge that died mid-delete keeps publishes off the key until it expires", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const inner = new MemoryBlobStore();
    const store = new RecordingStore(inner);
    const deps: CoreDeps = { db: db(), blobs: store };
    const content = "<p>Dead purge</p>";
    const address = { namespace: w.orgId, sha256: sha256Hex(bytes(content)) };
    const first = await publishItem(deps, w.alice, page(content));
    store.failDeletes = true;
    expect(await deleteItem(deps, w.alice, first.item.id)).toMatchObject({ purgesPending: 1 });
    store.failDeletes = false;
    // As a purge leaves its row when its process dies between setting the lease and recording
    // the outcome: lease set, row pending.
    await sql()`UPDATE blob_purges SET delete_lease_id = 'dead',
                delete_lease_until = now() + ${PURGE_DELETE_LEASE_MS}::double precision * interval '1 millisecond'
                WHERE org_id = ${w.orgId} AND completed_at IS NULL`;

    const ids = await pendingPurgeIds(w.orgId);
    expect(ids).toHaveLength(1);

    // Another purge leaves the row to its (presumed live) holder.
    store.events = [];
    expect(await purgePendingBlobs(deps, { ids })).toMatchObject({
      attempted: 1,
      completed: 0,
      failed: 0,
      deferred: 0,
    });
    expect(store.events).toEqual([]);

    // A publish of the same bytes waits, then gives up without reserving or uploading.
    const started = Date.now();
    await expect(publishItem(deps, w.alice, page(content))).rejects.toBeInstanceOf(StorageBusyError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(PURGE_WAIT_MS);
    expect(store.events).toEqual([]);
    const [state] = await sql()<{ uploads: number; items: number }[]>`SELECT
      (SELECT count(*)::int FROM blob_uploads WHERE org_id = ${w.orgId}) AS uploads,
      (SELECT count(*)::int FROM items WHERE org_id = ${w.orgId} AND deleted_at IS NULL) AS items`;
    expect(state).toEqual({ uploads: 0, items: 0 });

    // Once the lease has expired, the next run takes the purge over, and publishing works.
    await sql()`UPDATE blob_purges SET delete_lease_until = now() - interval '1 second'
                WHERE org_id = ${w.orgId} AND completed_at IS NULL`;
    expect(await purgePendingBlobs(deps, { ids })).toMatchObject({
      attempted: 1,
      completed: 1,
      bytesDeleted: 1,
    });
    const [row] = await sql()<{ delete_lease_id: string | null; delete_lease_until: Date | null }[]>`
      SELECT delete_lease_id, delete_lease_until FROM blob_purges WHERE org_id = ${w.orgId}`;
    expect(row).toEqual({ delete_lease_id: null, delete_lease_until: null });
    const again = await publishItem(deps, w.alice, page(content));
    expect(await inner.has(address)).toBe(true);
    expect(text((await readVersionBytes(deps, w.alice, again.item.id, again.version.id)).bytes)).toBe(
      content,
    );
  });

  it("a purge whose lease was taken over does not record an outcome", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const store = new RecordingStore(new MemoryBlobStore());
    const deps: CoreDeps = { db: db(), blobs: store };
    const first = await publishItem(deps, w.alice, page("<p>Slow purge</p>"));
    store.failDeletes = true;
    await deleteItem(deps, w.alice, first.item.id);
    store.failDeletes = false;

    // Purge A is held in its delete; then its lease is made to look expired and purge B
    // takes the row over and is held too.
    const ids = await pendingPurgeIds(w.orgId);
    expect(ids).toHaveLength(1);
    store.events = [];
    store.holdDeletes = true;
    const a = purgePendingBlobs(deps, { ids });
    expect(await store.waitForHeldDelete()).toBe(true);
    await sql()`UPDATE blob_purges SET delete_lease_until = now() - interval '1 second'
                WHERE org_id = ${w.orgId} AND completed_at IS NULL`;
    const b = purgePendingBlobs(deps, { ids });
    const until = Date.now() + 5000;
    while (store.events.filter((e) => e === "delete:start").length < 2 && Date.now() < until) await sleep(10);
    store.releaseDeletes();
    const [ra, rb] = await Promise.all([a, b]);

    // Exactly one completion and one audit row: B's, since A's lease is no longer A's.
    expect(ra).toMatchObject({ attempted: 1, completed: 0 });
    expect(rb).toMatchObject({ attempted: 1, completed: 1 });
    expect(await store.inner.has({ namespace: w.orgId, sha256: sha256Hex(bytes("<p>Slow purge</p>")) })).toBe(
      false,
    );
    const audits =
      await sql()`SELECT id FROM audit_events WHERE org_id = ${w.orgId} AND action = 'blob.purge'`;
    expect(audits).toHaveLength(1);
  });

  it("artifact files lifecycle (admission, add, list, get, delete, item delete, page-data sweep) works cleanly through PgBouncer transaction mode with zero leaked advisory locks", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const inner = new MemoryBlobStore();
    const store = new RecordingStore(inner);
    const deps: CoreDeps = { db: db(), blobs: store };
    const { item, version } = await publishItem(deps, w.alice, {
      ...page("<p>PgBouncer files</p>"),
      capabilities: ["files"],
    });

    const data = bytes("pgbouncer-file-bytes");
    const addr = { namespace: w.orgId, sha256: sha256Hex(data) };

    const adm = await checkAddArtifactFileAdmission(deps, w.alice, item.id, version.id, {
      declaredSize: data.byteLength,
    });
    expect(adm.fileCount).toBe(0);

    const added = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "data.bin",
      mediaType: "application/octet-stream",
      bytes: data,
    });
    expect((await listArtifactFiles(deps, w.alice, item.id)).files.map((f) => f.id)).toEqual([added.id]);
    expect(text((await getArtifactFile(deps, w.alice, item.id, added.id)).bytes)).toBe(
      "pgbouncer-file-bytes",
    );

    // Concurrent delete of file holding purge delete lease vs re-adding identical bytes: bytes survive!
    store.events = [];
    store.holdDeletes = true;
    const deleting = deleteArtifactFile(deps, w.alice, item.id, added.id);
    expect(await store.waitForHeldDelete()).toBe(true);

    const readding = addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "data-2.bin",
      mediaType: "application/octet-stream",
      bytes: data,
    });
    readding.catch(() => {});
    await sleep(300);
    store.releaseDeletes();
    const delRes = await deleting;
    const readded = await readding;

    expect(delRes).toMatchObject({ deleted: true, blobPurged: true, bytesDeleted: 1 });
    expect(store.events).toEqual(["delete:start", "delete:end", "put"]);
    expect(await inner.has(addr)).toBe(true);
    expect(text((await getArtifactFile(deps, w.alice, item.id, readded.id)).bytes)).toBe(
      "pgbouncer-file-bytes",
    );

    // Delete item and verify cleanup + zero advisory locks left on Postgres.
    const itemDel = await deleteItem(deps, w.alice, item.id);
    expect(itemDel).toMatchObject({ filesDeleted: 1, purgesPending: 0 });
    expect(await inner.has(addr)).toBe(false);
    expect(await purgeDeletedItemPageData(deps)).toMatchObject({ filesDeleted: 0 });
    expect(await advisoryLocks()).toBe(0);
  });
});
