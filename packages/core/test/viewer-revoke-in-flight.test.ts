// An open already in flight when access is removed (fix-viewer-revoke). A viewer-session request
// that passed its opening check before a sharing change committed must not upload the file to
// DWS afterwards: the caller's access is checked again under the item lock when the upload is
// reserved or taken over, and again before the bytes are sent. An upload that completed for a
// caller who lost access by a path that did not revoke copies is queued for deletion. For a PDF
// and an XLSX, against the fake DWS. Barriers, no sleeps.
import { describe, expect, it } from "vitest";
import {
  type CoreDeps,
  DwsViewerClient,
  listItemAuditEvents,
  NotFoundError,
  openViewerDocument,
  publishItem,
  removeGrant,
  setGrant,
  type UserPrincipal,
  ViewerProviderError,
} from "../src/index.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const KINDS = [
  { kind: "pdf", mediaType: "application/pdf", body: (n: string) => bytes(`%PDF-1.7\n% ${n}\n%%EOF\n`) },
  {
    kind: "xlsx",
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: (n: string) => bytes(`PK\u0003\u0004 workbook ${n}`),
  },
] as const;

/** A promise and the function that resolves it. */
function barrier() {
  let open = () => {};
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}

/** The test database, with a hook before the first statement whose text contains `needle`. */
function holdBefore(db: CoreDeps["db"], needle: string, hook: () => Promise<void>): CoreDeps["db"] {
  let done = false;
  return new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "execute" && typeof value === "function") {
        return async (q: unknown) => {
          if (!done && JSON.stringify((q as { queryChunks?: unknown }).queryChunks ?? "").includes(needle)) {
            done = true;
            await hook();
          }
          return value.call(target, q);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function open(deps: CoreDeps, who: UserPrincipal, itemId: string, c: DwsViewerClient, waitMs?: number) {
  return openViewerDocument(deps, who, itemId, null, {
    ...(waitMs !== undefined ? { waitMs } : {}),
    store: c,
    maxDocuments: 100,
    protectOpenedWithinMs: 0,
    dataClasses: ["working", "confidential"],
    log: () => {},
    pollMs: 20,
    session: (externalId) =>
      c.createSession({
        allowed_documents: [{ document_id: externalId, permissions: ["read"] }],
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
  });
}

const rowsFor = (itemId: string) =>
  t.handle.sql<{ state: string; delete_reason: string | null; delete_requested: boolean }[]>`
    SELECT state, delete_reason, delete_requested_at IS NOT NULL AS delete_requested
    FROM viewer_documents WHERE item_id = ${itemId} ORDER BY created_at, id`;

async function withFake(run: (f: FakeDws, c: DwsViewerClient) => Promise<void>) {
  const f = await startFakeDws();
  const c = new DwsViewerClient({ apiKey: f.apiKey, baseUrl: f.url, timeoutMs: 5_000 });
  try {
    await run(f, c);
  } finally {
    f.holdUpload = null;
    await f.stop();
  }
}

/** Alice owns an item of `kind`, shared with Bob as a viewer; nothing is at DWS yet. */
async function shared(deps: CoreDeps, k: (typeof KINDS)[number]) {
  const w = await makeOrg(t.db, ["alice", "bob", "carol"]);
  const { item, version } = await publishItem(deps, w.alice, {
    kind: k.kind,
    title: `in-flight ${k.kind}`,
    bytes: k.body(`${k.kind}-${Math.random()}`),
    mediaType: k.mediaType,
  });
  await setGrant(deps, w.alice, item.id, {
    principalType: "user",
    principalId: w.bob.userId,
    role: "viewer",
  });
  return { w, item, version };
}

describe("an open in flight when access is removed", () => {
  for (const k of KINDS) {
    it(`${k.kind}: removed between the opening check and the reservation: nothing is uploaded, the open is refused`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item } = await shared(base, k);
        // Held at the open's first look at the cache, after its opening check: the grant goes.
        const deps: CoreDeps = {
          ...base,
          db: holdBefore(base.db, "FROM viewer_documents", async () => {
            await removeGrant(base, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
          }),
        };
        await expect(open(deps, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
        expect(f.uploads, "nothing reached DWS").toBe(0);
        expect(f.sessions).toEqual([]);
        expect(await rowsFor(item.id)).toEqual([]);
        const audit = await listItemAuditEvents(base, w.alice, item.id);
        expect(
          audit.entries.filter((e) => e.action === "item.open").map((e) => [e.outcome, e.reason]),
        ).toEqual([["denied", "no_access"]]);
      }));

    it(`${k.kind}: removed while the upload is held at DWS: one upload, the copy queued for deletion, no session, no second upload`, () =>
      withFake(async (f, c) => {
        const deps: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item } = await shared(deps, k);
        const held = barrier();
        const removed = barrier();
        f.holdUpload = async () => {
          held.open();
          await removed.opened;
        };
        const opening = open(deps, w.bob, item.id, c);
        await held.opened;
        await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
        removed.open();
        await expect(opening).rejects.toBeInstanceOf(NotFoundError);
        expect(f.uploads, "the one in flight, and no retry").toBe(1);
        expect(f.sessions).toEqual([]);
        const rows = await rowsFor(item.id);
        expect(rows.length).toBeGreaterThan(0);
        expect(
          rows.every((r) => r.delete_requested),
          "every copy queued for deletion",
        ).toBe(true);
        expect(f.documents.size, "and deleted at DWS").toBe(0);
      }));

    it(`${k.kind}: access lost during the upload by a path that revokes no copy: the new copy is queued for deletion, no session`, () =>
      withFake(async (f, c) => {
        const deps: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item } = await shared(deps, k);
        const held = barrier();
        const gone = barrier();
        f.holdUpload = async () => {
          held.open();
          await gone.opened;
        };
        const opening = open(deps, w.bob, item.id, c);
        await held.opened;
        // The grant row goes without a sharing change (no copies are revoked by it).
        await t.handle.sql`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.bob.userId}`;
        gone.open();
        await expect(opening).rejects.toBeInstanceOf(NotFoundError);
        expect(f.uploads).toBe(1);
        expect(f.sessions).toEqual([]);
        const rows = await rowsFor(item.id);
        expect(rows.map((r) => [r.delete_requested, r.delete_reason])).toEqual([[true, "access_revoked"]]);
        expect(f.documents.size, "deleted at DWS").toBe(0);
      }));

    it(`${k.kind}: removed after the reservation, before the bytes are sent: nothing is sent`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item, version } = await shared(base, k);
        // Held while the original is read for the upload: the reservation exists, nothing is sent yet.
        const realGet = base.blobs.get.bind(base.blobs);
        let held = false;
        const blobs = Object.create(base.blobs) as typeof base.blobs;
        blobs.get = async (ref) => {
          if (!held && ref.sha256 === version.blobs[0]?.sha256) {
            held = true;
            await removeGrant(base, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
          }
          return realGet(ref);
        };
        await expect(open({ ...base, blobs }, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
        expect(held, "the read was held").toBe(true);
        expect(f.uploads, "nothing reached DWS").toBe(0);
        expect(f.sessions).toEqual([]);
        expect((await rowsFor(item.id)).every((r) => r.delete_requested)).toBe(true);
      }));

    it(`${k.kind}: a grant lost before the send with the reservation still live: refused and audited, nothing sent (round 1)`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item, version } = await shared(base, k);
        const realGet = base.blobs.get.bind(base.blobs);
        let held = false;
        const blobs = Object.create(base.blobs) as typeof base.blobs;
        blobs.get = async (ref) => {
          if (!held && ref.sha256 === version.blobs[0]?.sha256) {
            held = true;
            // No sharing change: the reservation stays live.
            await t.handle
              .sql`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.bob.userId}`;
          }
          return realGet(ref);
        };
        await expect(open({ ...base, blobs }, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
        expect(f.uploads).toBe(0);
        const audit = await listItemAuditEvents(base, w.alice, item.id);
        expect(
          audit.entries.filter((e) => e.action === "item.open").map((e) => [e.outcome, e.reason]),
        ).toEqual([["denied", "no_access"]]);
      }));

    it(`${k.kind}: a reservation cancelled for someone else's removal: the caller who keeps access still gets a session (round 1)`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item, version } = await shared(base, k);
        const carol = w.carol;
        await setGrant(base, w.alice, item.id, {
          principalType: "user",
          principalId: carol.userId,
          role: "viewer",
        });
        const realGet = base.blobs.get.bind(base.blobs);
        let held = false;
        const blobs = Object.create(base.blobs) as typeof base.blobs;
        blobs.get = async (ref) => {
          if (!held && ref.sha256 === version.blobs[0]?.sha256) {
            held = true;
            // Bob is removed: every copy of the item, Carol's reservation included, is queued.
            await removeGrant(base, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
          }
          return realGet(ref);
        };
        const opened = await open({ ...base, blobs }, carol, item.id, c);
        expect(held).toBe(true);
        expect(opened.uploaded).toBe(true);
        expect(f.uploads, "nothing sent for the cancelled reservation, one upload for the new one").toBe(1);
        expect(f.sessions).toHaveLength(1);
      }));

    it(`${k.kind}: a failing final access query leaves the shared copy alone (round 1)`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item } = await shared(base, k);
        let failNextSelect = false;
        f.onUpload = () => {
          failNextSelect = true;
        };
        const db = new Proxy(base.db, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (prop === "select" && typeof value === "function") {
              return (...args: unknown[]) => {
                if (failNextSelect) {
                  failNextSelect = false;
                  throw new Error("connection reset");
                }
                return value.apply(target, args);
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        await expect(open({ ...base, db }, w.bob, item.id, c)).rejects.toThrow("connection reset");
        f.onUpload = null;
        const rows = await rowsFor(item.id);
        expect(rows.map((r) => [r.state, r.delete_requested])).toEqual([["ready", false]]);
        expect(f.documents.size, "the copy stays at DWS").toBe(1);
      }));

    it(`${k.kind}: a reservation lost again and again stops at the wait bound, not in a loop (round 2)`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item, version } = await shared(base, k);
        const realGet = base.blobs.get.bind(base.blobs);
        let reads = 0;
        const blobs = Object.create(base.blobs) as typeof base.blobs;
        blobs.get = async (ref) => {
          if (ref.sha256 === version.blobs[0]?.sha256) {
            reads++;
            if (reads > 5) throw new Error("looping");
            // The lease runs out while the original is read, every time.
            await t.handle.sql`UPDATE viewer_documents SET lease_until = now() - interval '1 second'
              WHERE item_id = ${item.id} AND state = 'uploading'`;
          }
          return realGet(ref);
        };
        const err = await open({ ...base, blobs }, w.bob, item.id, c, 0).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ViewerProviderError);
        expect((err as ViewerProviderError).kind).toBe("unavailable");
        expect(reads, "one read, then the wait bound").toBe(1);
        expect(f.uploads).toBe(0);
      }));

    it(`${k.kind}: a lease that runs out while the send waits for the item lock is not renewed (round 2)`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item, version } = await shared(base, k);
        const locked = barrier();
        const release = barrier();
        let lockTx: Promise<unknown> = Promise.resolve();
        const realGet = base.blobs.get.bind(base.blobs);
        let held = false;
        const blobs = Object.create(base.blobs) as typeof base.blobs;
        blobs.get = async (ref) => {
          if (!held && ref.sha256 === version.blobs[0]?.sha256) {
            held = true;
            // Another transaction holds the item row while the send's transaction waits for it.
            lockTx = t.handle.sql.begin(async (sql) => {
              await sql`SELECT 1 FROM items WHERE id = ${item.id} FOR UPDATE`;
              locked.open();
              await release.opened;
              // The lease runs out now: after the send's transaction began, before it gets the lock.
              await sql`UPDATE viewer_documents SET lease_until = clock_timestamp()
                WHERE item_id = ${item.id} AND state = 'uploading'`;
            });
            await locked.opened;
          }
          return realGet(ref);
        };
        const opening = open({ ...base, blobs }, w.bob, item.id, c, 0).catch((e: unknown) => e);
        // Wait until the send's transaction is blocked on the item lock, within a bound: a send
        // that takes no lock never waits, and must fail on the assertion below, not on the test
        // timeout. The holder is let go whatever happens, so no lock transaction outlives the test.
        let waited = false;
        try {
          const until = Date.now() + 10_000;
          while (Date.now() < until) {
            const [waiting] = await t.handle.sql<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
            if ((waiting?.n ?? 0) > 0) {
              waited = true;
              break;
            }
            await new Promise((r) => setImmediate(r));
          }
        } finally {
          release.open();
          await lockTx;
        }
        const result = await opening;
        expect(waited, "the send's transaction waited for the item lock").toBe(true);
        expect(f.uploads, "the expired reservation sent nothing").toBe(0);
        expect(result).toBeInstanceOf(ViewerProviderError);
      }));

    it(`${k.kind}: a refusal whose audit write fails still queues the copy this open uploaded (round 2)`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item } = await shared(base, k);
        let failNextInsert = false;
        const gone = barrier();
        const held = barrier();
        f.holdUpload = async () => {
          held.open();
          await gone.opened;
        };
        f.onUpload = () => {
          failNextInsert = true;
        };
        const db = new Proxy(base.db, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (prop === "insert" && typeof value === "function") {
              return (...args: unknown[]) => {
                if (failNextInsert) {
                  failNextInsert = false;
                  throw new Error("audit insert failed");
                }
                return value.apply(target, args);
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const opening = open({ ...base, db }, w.bob, item.id, c).catch((e: unknown) => e);
        await held.opened;
        await t.handle.sql`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.bob.userId}`;
        gone.open();
        const err = await opening;
        f.onUpload = null;
        expect((err as Error).message).toBe("audit insert failed");
        expect(f.sessions).toEqual([]);
        const rows = await rowsFor(item.id);
        expect(rows.map((r) => [r.delete_requested, r.delete_reason])).toEqual([[true, "access_revoked"]]);
      }));

    it(`${k.kind}: a caller who lost access does not take over a dead upload`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item, version } = await shared(base, k);
        // A dead uploader's row (its lease expired).
        await t.handle.sql`
          INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, state, lease_id, lease_until)
          SELECT gen_random_uuid(), org_id, id, ${version.id}::uuid, ${c.provider}, 'uploading', 'dead', now() - interval '1 minute'
          FROM items WHERE id = ${item.id}`;
        // The grant goes without a sharing change (no copy is queued), after the opening check.
        const deps: CoreDeps = {
          ...base,
          db: holdBefore(base.db, "FROM viewer_documents", async () => {
            await t.handle
              .sql`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.bob.userId}`;
          }),
        };
        await expect(open(deps, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
        expect(f.uploads).toBe(0);
        // Left as it was: not taken over, not given up by this caller.
        expect(await rowsFor(item.id)).toEqual([
          { state: "uploading", delete_reason: null, delete_requested: false },
        ]);
      }));
  }
});

describe("access removed while the session is made (R25)", () => {
  for (const k of KINDS) {
    it(`${k.kind}: removed during the provider's session call: the session is not handed out, and the open is a denied item.open`, () =>
      withFake(async (f, c) => {
        const base: CoreDeps = { ...memoryDeps(t.db), viewerStore: c };
        const { w, item } = await shared(base, k);
        // A copy is already cached (opened once), so the sharing change finds it.
        await open(base, w.bob, item.id, c);
        // The second open passes every check before the session; Bob is removed while DWS makes it.
        let removed = false;
        const second = openViewerDocument(base, w.bob, item.id, null, {
          store: c,
          maxDocuments: 100,
          protectOpenedWithinMs: 0,
          dataClasses: ["working", "confidential"],
          log: () => {},
          pollMs: 20,
          session: async (externalId) => {
            const token = await c.createSession({
              allowed_documents: [{ document_id: externalId, permissions: ["read"] }],
              exp: Math.floor(Date.now() / 1000) + 3600,
            });
            await removeGrant(base, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
            removed = true;
            return token;
          },
        });
        const outcome = await second.then(
          () => "handed out",
          (err: unknown) => err,
        );
        expect(removed, "the removal ran during the session call").toBe(true);
        expect(outcome, "the session made before the removal is not handed out").toBeInstanceOf(
          NotFoundError,
        );
        const audit = await listItemAuditEvents(base, w.alice, item.id);
        expect(
          audit.entries
            .filter((e) => e.action === "item.open")
            .map((e) => [e.outcome, e.reason ?? null])
            .reverse(),
          "the first open allowed, the second denied: no allowed row after the removal",
        ).toEqual([
          ["allowed", null],
          ["denied", "no_access"],
        ]);
      }));
  }
});
