// Upload reservations: publishItem and addVersion hold no transaction, connection or lock
// while object storage is written, and purges never delete reserved bytes.
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveActor } from "../src/access.js";
import {
  addVersion,
  type BlobAddress,
  type BlobRef,
  type BlobStore,
  blobKey,
  type CoreDeps,
  type CoreHooks,
  connect,
  createAgentToken,
  type Db,
  DEFAULT_STALE_UPLOAD_MS,
  deleteItem,
  ForbiddenError,
  InvalidError,
  MemoryBlobStore,
  NotFoundError,
  newId,
  publishItem,
  purgePendingBlobs,
  readVersionBytes,
  removeGrant,
  resolveAgentToken,
  type StoredBlob,
  s3WorstCasePutMs,
  setGrant,
  sha256Hex,
  UploadExpiredError,
} from "../src/index.js";
import { addVersionWith } from "../src/services/items.js";
import {
  digestsOf,
  MAX_BLOBS_PER_OPERATION,
  UPLOAD_DEADLINE_MS,
  waitForSettlingUploads,
  withUploads,
} from "../src/services/uploads.js";
import { bytes, createTestDatabase, fsDeps, makeOrg, type TestDatabase, text } from "./helpers.js";

let h: (TestDatabase & { url: string }) | undefined;
let observer: postgres.Sql | undefined;
beforeAll(async () => {
  h = await createTestDatabase();
  observer = postgres(h.url, { max: 1, onnotice: () => {} });
});
afterAll(async () => {
  await observer?.end({ timeout: 5 });
  await h?.drop();
});
const db = (): Db => (h as TestDatabase).db;
const sql = () => (h as TestDatabase).sql;
const obs = () => observer as postgres.Sql;

/**
 * Wraps a store. While the gate is closed, `put` waits (after counting the call and before
 * touching the inner store). `failPuts` makes `put` throw once released.
 */
class GatedStore implements BlobStore {
  putCalls = 0;
  failPuts: Error | null = null;
  #open: boolean;
  #waiters: (() => void)[] = [];
  constructor(
    readonly inner: BlobStore,
    opts: { open?: boolean } = {},
  ) {
    this.#open = opts.open ?? false;
  }
  async put(namespace: string, data: Uint8Array, mediaType: string): Promise<StoredBlob> {
    this.putCalls++;
    if (!this.#open) await new Promise<void>((resolve) => this.#waiters.push(resolve));
    if (this.failPuts) throw this.failPuts;
    return this.inner.put(namespace, data, mediaType);
  }
  get(ref: BlobRef): Promise<Uint8Array> {
    return this.inner.get(ref);
  }
  has(address: BlobAddress): Promise<boolean> {
    return this.inner.has(address);
  }
  delete(address: BlobAddress): Promise<boolean> {
    return this.inner.delete(address);
  }
  release(): void {
    this.#open = true;
    for (const w of this.#waiters.splice(0)) w();
  }
  /** Waits until `n` puts are blocked on the gate, or `ms` passed; returns how many are. */
  async waitForBlocked(n: number, ms = 5000): Promise<number> {
    const until = Date.now() + ms;
    while (this.#waiters.length < n && Date.now() < until) await sleep(10);
    return this.#waiters.length;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A hook that holds `operation` after its uploads, before its final transaction. */
function holdAfterUpload(operation: string) {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const hooks: CoreHooks = {
    async afterUpload(op) {
      if (op !== operation) return;
      reached();
      await gate;
    },
  };
  return { hooks, reached: reachedP, release };
}

const page = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});
const addressOf = (orgId: string, content: string) => ({
  namespace: orgId,
  sha256: sha256Hex(bytes(content)),
});

/** Transactions open on the test database, other than the observer's own. */
async function openTransactions(): Promise<number> {
  const [row] = await obs()<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND backend_type = 'client backend'
      AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`;
  return row?.n ?? -1;
}

/** Advisory locks held or awaited on the test database. */
async function advisoryLocks(): Promise<number> {
  const [row] = await obs()<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
  return row?.n ?? -1;
}

async function orgState(orgId: string) {
  const [row] = await sql()<
    {
      items: number;
      live: number;
      versions: number;
      blobs: number;
      uploads: number;
      pending: number;
    }[]
  >`SELECT
      (SELECT count(*)::int FROM items WHERE org_id = ${orgId}) AS items,
      (SELECT count(*)::int FROM items WHERE org_id = ${orgId} AND deleted_at IS NULL) AS live,
      (SELECT count(*)::int FROM versions WHERE org_id = ${orgId}) AS versions,
      (SELECT count(*)::int FROM blobs WHERE org_id = ${orgId}) AS blobs,
      (SELECT count(*)::int FROM blob_uploads WHERE org_id = ${orgId}) AS uploads,
      (SELECT count(*)::int FROM blob_purges WHERE org_id = ${orgId} AND completed_at IS NULL) AS pending`;
  return row;
}

/** Every blob row of the org whose bytes the store does not have (must always be empty). */
async function blobRowsWithoutBytes(orgId: string, store: BlobStore): Promise<string[]> {
  const rows = await sql()<{ sha256: string }[]>`SELECT sha256 FROM blobs WHERE org_id = ${orgId}`;
  const missing: string[] = [];
  for (const r of rows)
    if (!(await store.has({ namespace: orgId, sha256: r.sha256 }))) missing.push(r.sha256);
  return missing;
}

async function denials(orgId: string, action: string) {
  return sql()<{ reason: string }[]>`SELECT reason FROM audit_events
    WHERE org_id = ${orgId} AND action = ${action} AND outcome = 'denied'`;
}

describe("no transaction, connection or lock is held across object storage", () => {
  it("publishItem and addVersion hold no open transaction and no advisory lock while put is in progress", async () => {
    // Calibration: the two probes see an open transaction holding an advisory lock.
    const other = postgres((h as { url: string }).url, { max: 1, onnotice: () => {} });
    try {
      await other.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(424242)`;
        expect(await openTransactions()).toBe(1);
        expect(await advisoryLocks()).toBe(1);
      });
    } finally {
      await other.end({ timeout: 5 });
    }
    expect(await openTransactions()).toBe(0);
    expect(await advisoryLocks()).toBe(0);

    const w = await makeOrg(db(), ["alice"]);
    const inner = new MemoryBlobStore();
    const gated = new GatedStore(inner);
    const deps: CoreDeps = { db: db(), blobs: gated };

    const publishing = publishItem(deps, w.alice, page("Held in put"));
    expect(await gated.waitForBlocked(1)).toBe(1);
    expect(await openTransactions()).toBe(0);
    expect(await advisoryLocks()).toBe(0);
    gated.release();
    const { item } = await publishing;

    const blocked = new GatedStore(inner);
    const adding = addVersion({ db: db(), blobs: blocked }, w.alice, item.id, {
      bytes: bytes("<p>v2 held in put</p>"),
      mediaType: "text/html",
    });
    expect(await blocked.waitForBlocked(1)).toBe(1);
    expect(await openTransactions()).toBe(0);
    expect(await advisoryLocks()).toBe(0);
    blocked.release();
    expect((await adding).number).toBe(2);
  });

  it("uploads in flight do not exhaust the pool: with max 2 connections, 5 blocked publishes leave it answering", async () => {
    const small = connect((h as { url: string }).url, { max: 2 });
    try {
      const w = await makeOrg(small.db, ["alice"]);
      const gated = new GatedStore(new MemoryBlobStore());
      const deps: CoreDeps = { db: small.db, blobs: gated };
      const publishes = Array.from({ length: 5 }, (_, i) => publishItem(deps, w.alice, page(`Pool ${i}`)));
      expect(await gated.waitForBlocked(5)).toBe(5);
      const started = Date.now();
      const answer = await Promise.race([small.sql`SELECT 1 AS one`.then((r) => r[0]?.one), sleep(1000)]);
      expect(answer).toBe(1);
      expect(Date.now() - started).toBeLessThan(1000);
      gated.release();
      const results = await Promise.allSettled(publishes);
      expect(results.map((r) => r.status)).toEqual(Array(5).fill("fulfilled"));
      expect(await orgState(w.orgId)).toMatchObject({ items: 5, versions: 5, blobs: 5, uploads: 0 });
    } finally {
      await small.close();
    }
  });
});

describe("reservation and claim wait for a purge working on the same key", () => {
  it("phase 1 does not reserve while a purge holds a delete lease on the key, and phase 3 waits for the key's lock", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const store = new GatedStore(new MemoryBlobStore(), { open: true });
    const content = "<p>Purge in progress</p>";
    const address = addressOf(w.orgId, content);
    const key = blobKey(address);

    // Phase 1: a pending purge mid-delete holds a lease on the key; the publish must not get to put.
    const purgeId = newId("blobPurge");
    await sql()`INSERT INTO blob_purges (id, org_id, sha256, storage_key, delete_lease_id, delete_lease_until)
                VALUES (${purgeId}, ${w.orgId}, ${address.sha256}, ${key}, 'held', now() + interval '1 minute')`;
    const hold = holdAfterUpload("item.publish");
    // Whatever happens below, complete the row and let the publish go, so that a failure here
    // cannot leave a pending purge for the general purge runs of later tests.
    const cleanup = async () => {
      hold.release();
      await sql()`UPDATE blob_purges SET completed_at = now(), delete_lease_id = NULL, delete_lease_until = NULL
                  WHERE id = ${purgeId} AND completed_at IS NULL`;
    };
    try {
      const publishing = publishItem({ db: db(), blobs: store, hooks: hold.hooks }, w.alice, {
        ...page("P"),
        bytes: bytes(content),
      });
      publishing.catch(() => {});
      await sleep(300);
      expect(store.putCalls).toBe(0);
      expect(await orgState(w.orgId)).toMatchObject({ uploads: 0 });
      await sql()`UPDATE blob_purges SET completed_at = now(), delete_lease_id = NULL, delete_lease_until = NULL
                WHERE id = ${purgeId}`;
      await hold.reached;
      expect(store.putCalls).toBe(1);

      // Phase 3: while a transaction holds the key's lock (as a purge's first step does), the
      // publish must not record its blob row.
      let settled = false;
      const done = publishing.finally(() => {
        settled = true;
      });
      await sql().begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
        hold.release();
        await sleep(300);
        expect(settled).toBe(false);
        expect(await orgState(w.orgId)).toMatchObject({ items: 0, blobs: 0, uploads: 1 });
      });
      await done;
      expect(await orgState(w.orgId)).toMatchObject({ items: 1, blobs: 1, uploads: 0 });
    } finally {
      await cleanup();
    }
  });
});

describe("a denied operation uploads nothing", () => {
  it("a token without the publish scope and a viewer calling addVersion never reach put", async () => {
    const w = await makeOrg(db(), ["alice", "bob"]);
    const store = new GatedStore(new MemoryBlobStore(), { open: true });
    const deps: CoreDeps = { db: db(), blobs: store };

    const created = await createAgentToken(db(), w.alice, {
      name: "reader",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(db(), created.rawToken);
    if (!agent) throw new Error("token did not resolve");
    await expect(publishItem(deps, agent, page("Not allowed"))).rejects.toBeInstanceOf(ForbiddenError);
    expect(store.putCalls).toBe(0);
    expect((await denials(w.orgId, "item.publish")).map((d) => d.reason)).toEqual(["missing_scope:publish"]);
    expect(await orgState(w.orgId)).toMatchObject({ items: 0, blobs: 0, uploads: 0 });

    const { item } = await publishItem(deps, w.alice, page("Viewer only"));
    const before = store.putCalls;
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    await expect(
      addVersion(deps, w.bob, item.id, { bytes: bytes("<p>from a viewer</p>"), mediaType: "text/html" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(store.putCalls).toBe(before);
    expect((await denials(w.orgId, "version.create")).map((d) => d.reason)).toEqual(["insufficient_role"]);
    expect(await orgState(w.orgId)).toMatchObject({ versions: 1, blobs: 1, uploads: 0 });
  });
});

const stores: [string, () => Promise<{ store: BlobStore; cleanup(): Promise<void> }>][] = [
  ["memory", async () => ({ store: new MemoryBlobStore(), cleanup: async () => {} })],
  [
    "filesystem",
    async () => {
      const d = await fsDeps(db());
      return { store: d.blobs, cleanup: d.cleanup };
    },
  ],
];

describe.each(stores)("reservations and purges (%s)", (_name, makeStore) => {
  async function setup<const N extends string>(names: readonly N[]) {
    const w = await makeOrg(db(), names);
    const s = await makeStore();
    return { w, ...s, deps: { db: db(), blobs: s.store } as CoreDeps };
  }

  it.each([
    ["held in put", "put"],
    ["held after its upload, before its final transaction", "afterUpload"],
  ] as const)(
    "a purge defers instead of deleting bytes an in-flight publish reserved (%s), and the publish reads back",
    async (_label, where) => {
      const { w, store, deps, cleanup } = await setup(["alice", "bob"]);
      try {
        const content = "<p>Shared bytes</p>";
        const a = await publishItem(deps, w.alice, { ...page("A"), bytes: bytes(content) });

        const hold = holdAfterUpload("item.publish");
        const gated = new GatedStore(store);
        const pDeps: CoreDeps =
          where === "put" ? { db: db(), blobs: gated } : { db: db(), blobs: store, hooks: hold.hooks };
        const publishing = publishItem(pDeps, w.bob, { ...page("P"), bytes: bytes(content) });
        if (where === "put") expect(await gated.waitForBlocked(1)).toBe(1);
        else await hold.reached;

        // Deleting A removes the only blob row for the bytes and queues a purge; its own
        // best-effort purge and a later run both defer.
        expect(await deleteItem(deps, w.alice, a.item.id)).toMatchObject({
          blobsPurged: 1,
          bytesDeleted: 0,
          purgesPending: 1,
        });
        const r = await purgePendingBlobs(deps);
        expect(r).toMatchObject({ attempted: 1, deferred: 1, completed: 0, bytesDeleted: 0 });
        expect(await store.has(addressOf(w.orgId, content))).toBe(true);
        const [pending] =
          await sql()`SELECT attempts FROM blob_purges WHERE org_id = ${w.orgId} AND completed_at IS NULL`;
        expect(pending?.attempts).toBe(0);

        gated.release();
        hold.release();
        const p = await publishing;
        expect(text((await readVersionBytes(deps, w.bob, p.item.id, p.version.id)).bytes)).toBe(content);

        const again = await purgePendingBlobs(deps);
        expect(again).toMatchObject({ completed: 1, stillReferenced: 1, bytesDeleted: 0, deferred: 0 });
        expect(await store.has(addressOf(w.orgId, content))).toBe(true);
        expect(await orgState(w.orgId)).toMatchObject({ live: 1, blobs: 1, uploads: 0, pending: 0 });
        expect(await blobRowsWithoutBytes(w.orgId, store)).toEqual([]);
      } finally {
        await cleanup();
      }
    },
  );

  it("phase 3 refuses with UploadExpiredError when a purge expired its reservation and deleted the bytes", async () => {
    const { w, store, deps, cleanup } = await setup(["alice", "bob"]);
    try {
      const content = "<p>Expired upload</p>";
      const a = await publishItem(deps, w.alice, { ...page("A"), bytes: bytes(content) });
      const hold = holdAfterUpload("item.publish");
      const publishing = publishItem({ ...deps, hooks: hold.hooks }, w.bob, {
        ...page("P"),
        bytes: bytes(content),
      });
      publishing.catch(() => {});
      await hold.reached;
      expect(await deleteItem(deps, w.alice, a.item.id)).toMatchObject({ purgesPending: 1 }); // its own run defers
      const [queued] = await sql()<{ id: string }[]>`SELECT id FROM blob_purges
        WHERE org_id = ${w.orgId} AND completed_at IS NULL`;

      // Only this purge (as deleteItem runs it), so the expiry under its own lock is what acts.
      const r = await purgePendingBlobs(deps, { ids: [queued?.id as string], staleUploadMs: 0 });
      expect(r).toMatchObject({ completed: 1, bytesDeleted: 1, deferred: 0 });
      expect(await store.has(addressOf(w.orgId, content))).toBe(false);

      hold.release();
      await expect(publishing).rejects.toBeInstanceOf(UploadExpiredError);
      // Nothing of P was created: A's item and version only, no blob row, no reservation.
      expect(await orgState(w.orgId)).toMatchObject({
        items: 1,
        live: 0,
        versions: 1,
        blobs: 0,
        uploads: 0,
        pending: 0,
      });
      expect(await blobRowsWithoutBytes(w.orgId, store)).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it("the general purge run expires a stale reservation with no purge pending, and phase 3 then refuses", async () => {
    const { w, store, deps, cleanup } = await setup(["alice"]);
    try {
      const content = "<p>Only reservation</p>";
      const hold = holdAfterUpload("item.publish");
      const publishing = publishItem({ ...deps, hooks: hold.hooks }, w.alice, {
        ...page("P"),
        bytes: bytes(content),
      });
      publishing.catch(() => {});
      await hold.reached;
      expect(await store.has(addressOf(w.orgId, content))).toBe(true);

      const r = await purgePendingBlobs(deps, { staleUploadMs: 0 });
      expect(r).toMatchObject({ attempted: 1, completed: 1, bytesDeleted: 1 });
      expect(await store.has(addressOf(w.orgId, content))).toBe(false);

      hold.release();
      await expect(publishing).rejects.toBeInstanceOf(UploadExpiredError);
      expect(await orgState(w.orgId)).toMatchObject({
        items: 0,
        versions: 0,
        blobs: 0,
        uploads: 0,
        pending: 0,
      });
    } finally {
      await cleanup();
    }
  });

  it("a publish whose final transaction fails reports that error and leaves no reservation and no bytes", async () => {
    const { w, store, deps, cleanup } = await setup(["alice"]);
    try {
      const content = "<p>Rolled back</p>";
      const failing: CoreDeps = {
        ...deps,
        hooks: {
          beforeCommit(op) {
            if (op === "item.publish") throw new Error("injected failure before COMMIT");
          },
        },
      };
      await expect(publishItem(failing, w.alice, { ...page("F"), bytes: bytes(content) })).rejects.toThrow(
        "injected failure before COMMIT",
      );
      expect(await store.has(addressOf(w.orgId, content))).toBe(false);
      expect(await orgState(w.orgId)).toMatchObject({
        items: 0,
        versions: 0,
        blobs: 0,
        uploads: 0,
        pending: 0,
      });
      const [ev] =
        await sql()`SELECT detail FROM audit_events WHERE org_id = ${w.orgId} AND action = 'blob.purge'`;
      expect(ev?.detail).toMatchObject({ sha256: sha256Hex(bytes(content)), bytesDeleted: true });
    } finally {
      await cleanup();
    }
  });

  it("a failing put reports the store's error and leaves no reservation and nothing pending", async () => {
    const { w, store, cleanup } = await setup(["alice"]);
    try {
      const flaky = new GatedStore(store, { open: true });
      flaky.failPuts = new Error("simulated upload failure");
      await expect(publishItem({ db: db(), blobs: flaky }, w.alice, page("Never stored"))).rejects.toThrow(
        "simulated upload failure",
      );
      expect(await orgState(w.orgId)).toMatchObject({ items: 0, blobs: 0, uploads: 0, pending: 0 });
    } finally {
      await cleanup();
    }
  });

  it.each([
    ["the editor's grant is removed", "revoke"],
    ["the item is deleted", "delete"],
  ] as const)(
    "addVersion refused in phase 3 because %s leaves no reservation and purges its bytes, unless another live item uses them",
    async (_label, change) => {
      const { w, store, deps, cleanup } = await setup(["alice", "bob"]);
      try {
        const shared = "<p>Also in a live item</p>";
        const keeper = await publishItem(deps, w.alice, { ...page("Keeper"), bytes: bytes(shared) });

        for (const [i, content, survives] of [
          [1, "<p>Only in the refused version</p>", false],
          [2, shared, true],
        ] as const) {
          const { item: target } = await publishItem(deps, w.alice, page(`Target ${i}`));
          await setGrant(deps, w.alice, target.id, {
            principalType: "user",
            principalId: w.bob.userId,
            role: "editor",
          });
          const gated = new GatedStore(store);
          const adding = addVersion({ db: db(), blobs: gated }, w.bob, target.id, {
            bytes: bytes(content),
            mediaType: "text/html",
          });
          adding.catch(() => {});
          expect(await gated.waitForBlocked(1)).toBe(1);
          if (change === "revoke") {
            await removeGrant(deps, w.alice, target.id, { principalType: "user", principalId: w.bob.userId });
          } else {
            await deleteItem(deps, w.alice, target.id);
          }
          const deniedBefore = (await denials(w.orgId, "version.create")).map((d) => d.reason);
          gated.release();
          await expect(adding).rejects.toBeInstanceOf(NotFoundError);
          expect((await denials(w.orgId, "version.create")).map((d) => d.reason)).toEqual([
            ...deniedBefore,
            change === "revoke" ? "no_access" : "not_found",
          ]);
          expect(await store.has(addressOf(w.orgId, content))).toBe(survives);
          expect(await orgState(w.orgId)).toMatchObject({ uploads: 0, pending: 0 });
          expect(await blobRowsWithoutBytes(w.orgId, store)).toEqual([]);
        }
        expect(text((await readVersionBytes(deps, w.alice, keeper.item.id, null)).bytes)).toBe(shared);
        // No refused version was created: the keeper and the two targets have one version each.
        expect(await orgState(w.orgId)).toMatchObject({ versions: 3 });
      } finally {
        await cleanup();
      }
    },
  );

  it("bytes left by a process that died mid-upload are purged by a general run once the reservation is stale", async () => {
    const { w, store, deps, cleanup } = await setup(["alice"]);
    try {
      const orphan = bytes("<p>Orphaned by a crash</p>");
      const sha = sha256Hex(orphan);
      const key = blobKey({ namespace: w.orgId, sha256: sha });
      await sql()`INSERT INTO blob_uploads (id, org_id, sha256, storage_key)
                  VALUES (${newId("blobUpload")}, ${w.orgId}, ${sha}, ${key})`;
      await store.put(w.orgId, orphan, "text/html");

      // With the default threshold (30 minutes) the reservation is still live: nothing happens.
      expect(await purgePendingBlobs(deps)).toMatchObject({ attempted: 0, completed: 0 });
      expect(await store.has({ namespace: w.orgId, sha256: sha })).toBe(true);
      expect(await orgState(w.orgId)).toMatchObject({ uploads: 1, pending: 0 });

      expect(await purgePendingBlobs(deps, { staleUploadMs: 0 })).toMatchObject({
        attempted: 1,
        completed: 1,
        bytesDeleted: 1,
      });
      expect(await store.has({ namespace: w.orgId, sha256: sha })).toBe(false);
      expect(await orgState(w.orgId)).toMatchObject({ uploads: 0, pending: 0 });
      const [ev] =
        await sql()`SELECT detail FROM audit_events WHERE org_id = ${w.orgId} AND action = 'blob.purge'`;
      expect(ev?.detail).toMatchObject({ sha256: sha, bytesDeleted: true, stillReferenced: false });
    } finally {
      await cleanup();
    }
  });

  it("a stale reservation for bytes a live blob row uses is removed and the bytes are kept", async () => {
    const { w, store, deps, cleanup } = await setup(["alice"]);
    try {
      const content = "<p>Live and crashed</p>";
      const { item } = await publishItem(deps, w.alice, { ...page("Live"), bytes: bytes(content) });
      const sha = sha256Hex(bytes(content));
      await sql()`INSERT INTO blob_uploads (id, org_id, sha256, storage_key)
                  VALUES (${newId("blobUpload")}, ${w.orgId}, ${sha}, ${blobKey({ namespace: w.orgId, sha256: sha })})`;
      expect(await purgePendingBlobs(deps, { staleUploadMs: 0 })).toMatchObject({
        attempted: 0,
        bytesDeleted: 0,
      });
      expect(await store.has({ namespace: w.orgId, sha256: sha })).toBe(true);
      expect(await orgState(w.orgId)).toMatchObject({ uploads: 0, pending: 0 });
      expect(text((await readVersionBytes(deps, w.alice, item.id, null)).bytes)).toBe(content);
    } finally {
      await cleanup();
    }
  });
});

describe("the upload deadline", () => {
  // The deadline starts before phase 1, whose transactions a slow runner can stretch past any
  // short real deadline. Only Date is faked: phase 1 takes no clock time, and the deadline
  // passes exactly inside the put that moves the clock past it.
  const passDeadline = () => vi.setSystemTime(Date.now() + UPLOAD_DEADLINE_MS + 1);
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the deadline fits the slowest S3 puts of one operation, and with one more still ends before the staleness threshold", () => {
    const worstPut = s3WorstCasePutMs();
    expect(worstPut, "HEAD 3 x (5 s + 15 s) + 2 x 20 s, PUT 3 x (5 s + 120 s) + 2 x 20 s").toBe(515_000);
    // A legitimate operation, bounded only by the driver's own timeouts, is never cut short...
    expect(MAX_BLOBS_PER_OPERATION * worstPut).toBeLessThanOrEqual(UPLOAD_DEADLINE_MS);
    // ...and a put started just before the deadline ends, and the operation releases its
    // reservations, before a general purge may take them for a dead upload.
    expect(UPLOAD_DEADLINE_MS + worstPut).toBeLessThan(DEFAULT_STALE_UPLOAD_MS);
  });

  it("a publish whose uploads pass the deadline fails with upload_expired, stops putting, and leaves no reservation and no bytes", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const inner = new MemoryBlobStore();
    const slow = new GatedStore(inner, { open: true });
    const slowPut = slow.put.bind(slow);
    slow.put = async (namespace, data, mediaType) => {
      passDeadline();
      return slowPut(namespace, data, mediaType);
    };
    const deps: CoreDeps = { db: db(), blobs: slow };
    vi.useFakeTimers({ toFake: ["Date"] });
    const original = "<p>Past the upload deadline</p>";
    // The declaration's blob core makes from capabilities: the second put.
    const extra = '{"declared":["state"]}';
    await expect(
      publishItem(deps, w.alice, {
        ...page("Too slow"),
        bytes: bytes(original),
        capabilities: ["state"],
      }),
    ).rejects.toBeInstanceOf(UploadExpiredError);
    expect(slow.putCalls, "the second put is not started past the deadline").toBe(1);
    expect(await orgState(w.orgId)).toMatchObject({ items: 0, blobs: 0, uploads: 0, pending: 0 });
    expect(await inner.has(addressOf(w.orgId, original))).toBe(false);
    expect(await inner.has(addressOf(w.orgId, extra))).toBe(false);
  });

  it("a one-blob publish whose only put returns past the deadline fails with upload_expired and commits nothing", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const inner = new MemoryBlobStore();
    const slow = new GatedStore(inner, { open: true });
    const slowPut = slow.put.bind(slow);
    // The deadline is passed inside the put, so only the check after the last put can see it.
    slow.put = async (namespace, data, mediaType) => {
      passDeadline();
      return slowPut(namespace, data, mediaType);
    };
    const deps: CoreDeps = { db: db(), blobs: slow };
    vi.useFakeTimers({ toFake: ["Date"] });
    const original = "<p>One blob past the upload deadline</p>";
    await expect(
      publishItem(deps, w.alice, { ...page("One slow blob"), bytes: bytes(original) }),
    ).rejects.toBeInstanceOf(UploadExpiredError);
    expect(slow.putCalls, "the one put was started (before the deadline)").toBe(1);
    expect(await orgState(w.orgId)).toMatchObject({ items: 0, blobs: 0, uploads: 0, pending: 0 });
    expect(await inner.has(addressOf(w.orgId, original))).toBe(false);
  });

  it("an operation stopped while its last put ran, which returns past the deadline, is reported as stopped, not upload_expired (review of the save path)", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const inner = new MemoryBlobStore();
    const { item } = await publishItem({ db: db(), blobs: inner }, w.alice, page("Stopped late"));
    let stopped = false;
    class Stopped extends Error {}
    const slow = new GatedStore(inner, { open: true });
    const slowPut = slow.put.bind(slow);
    // The caller goes away and the deadline passes while the only put runs.
    slow.put = async (namespace, data, mediaType) => {
      passDeadline();
      stopped = true;
      return slowPut(namespace, data, mediaType);
    };
    const deps: CoreDeps = { db: db(), blobs: slow };
    vi.useFakeTimers({ toFake: ["Date"] });
    const content = "<p>Stopped during its last put</p>";
    const err = await addVersionWith(
      deps,
      await resolveActor(db(), w.alice),
      item.id,
      { bytes: bytes(content), mediaType: "text/html" },
      {
        stop: () => {
          if (stopped) throw new Stopped("stopped");
        },
      },
    ).catch((x) => x);
    expect(err, "the operation's stop wins, as it does before a put").toBeInstanceOf(Stopped);
    expect(slow.putCalls).toBe(1);
    expect(await orgState(w.orgId)).toMatchObject({ versions: 1, uploads: 0, pending: 0 });
    expect(await inner.has(addressOf(w.orgId, content))).toBe(false);
  });

  it("one operation stores at most MAX_BLOBS_PER_OPERATION blobs, the number the deadline is sized for", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const deps: CoreDeps = { db: db(), blobs: new MemoryBlobStore() };
    const json = (s: string) => ({ bytes: bytes(s), mediaType: "application/json" });
    await expect(
      publishItem(deps, w.alice, {
        ...page("Three blobs"),
        // The declaration's blob, which core makes, counts as one.
        capabilities: ["state"],
        extraBlobs: [{ role: "instant_json", ...json("[]") }],
      }),
    ).rejects.toBeInstanceOf(InvalidError);
    expect(await orgState(w.orgId)).toMatchObject({ items: 0, uploads: 0 });
  });
});

describe("audit rows of a successful upload", () => {
  it("publish and addVersion write exactly one allowed row each and nothing for the reservation", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const deps: CoreDeps = { db: db(), blobs: new MemoryBlobStore() };
    const { item, version } = await publishItem(deps, w.alice, {
      ...page("Audited"),
      extraBlobs: [{ role: "html", bytes: bytes("<p>Audited</p>"), mediaType: "text/html" }],
    });
    const v2 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>v2</p>"),
      mediaType: "text/html",
    });
    const rows = await sql()`SELECT action, outcome, item_id, version_id, detail FROM audit_events
      WHERE org_id = ${w.orgId} AND action NOT IN ('org.create', 'user.create') ORDER BY at, id`;
    const sha1 = sha256Hex(bytes("<p>Audited</p>"));
    expect(rows).toEqual([
      {
        action: "item.publish",
        outcome: "allowed",
        item_id: item.id,
        version_id: version.id,
        detail: { kind: "html", dataClass: "working", number: 1, sha256: sha1, blobCount: 2 },
      },
      {
        action: "version.create",
        outcome: "allowed",
        item_id: item.id,
        version_id: v2.id,
        detail: {
          number: 2,
          parentVersionId: version.id,
          sha256: sha256Hex(bytes("<p>v2</p>")),
          blobCount: 1,
        },
      },
    ]);
    // Two roles with identical bytes: one blob row, both roles bound.
    expect(version.blobs.map((b) => [b.role, b.sha256])).toEqual([
      ["html", sha1],
      ["original", sha1],
    ]);
    expect(await orgState(w.orgId)).toMatchObject({ blobs: 2, uploads: 0 });
  });
});

describe("a stopped operation at shutdown (fix round of 2026-11-27)", () => {
  it("R39: shutdown's settling wait waits for a stoppable operation still inside its recording transaction", async () => {
    const w = await makeOrg(db(), ["alice"]);
    const deps: CoreDeps = { db: db(), blobs: new MemoryBlobStore() };
    const data = bytes("R39 stopped inside its recording transaction");
    const controller = new AbortController();
    let inCommit = () => {};
    const isInCommit = new Promise<void>((r) => {
      inCommit = r;
    });
    let releaseCommit = () => {};
    const commitHeld = new Promise<void>((r) => {
      releaseCommit = r;
    });
    let drained = false;
    try {
      // As a PDF markup save does it: a signal, and a stop that throws once it has aborted.
      const op = withUploads(deps, {
        operation: "version.create",
        digests: digestsOf([data]),
        async check() {
          return {
            ctx: null,
            orgId: w.orgId,
            blobs: [{ role: "original", bytes: data, mediaType: "text/plain" }],
          };
        },
        async commit() {
          inCommit();
          await commitHeld;
          return "recorded";
        },
        stop() {
          if (controller.signal.aborted) throw new Error("stopped");
        },
        signal: controller.signal,
      });
      op.catch(() => {});
      const inside = await Promise.race([isInCommit.then(() => true), sleep(5_000).then(() => false)]);
      expect(inside, "the operation is inside its recording transaction").toBe(true);
      // The caller goes away, and shutdown reads the registry while the transaction still runs.
      controller.abort();
      const drain = waitForSettlingUploads().then(() => {
        drained = true;
      });
      // One turn of the event loop: an empty registry would have resolved by now.
      await new Promise((r) => setImmediate(r));
      expect(drained, "shutdown waits for the operation still in its transaction").toBe(false);
      releaseCommit();
      const answer = await Promise.race([
        op.then(
          () => "recorded",
          (err: unknown) => (err as Error).message,
        ),
        sleep(5_000).then(() => "no answer"),
      ]);
      expect(answer, "its stop, the transaction's last step, rolled it back").toBe("stopped");
      const ended = await Promise.race([
        drain.then(() => "drained"),
        sleep(5_000).then(() => "still waiting"),
      ]);
      expect(ended).toBe("drained");
    } finally {
      releaseCommit();
    }
    // The wait ended only once the release had run (the pool may close now).
    expect(await orgState(w.orgId)).toMatchObject({ uploads: 0, pending: 0, blobs: 0 });
  });
});
