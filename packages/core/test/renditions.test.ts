// Renditions (services/renditions.ts): built lazily on first read by a producer, stored as a
// blob, one build at a time per rendition under a lease, failures backed off. The producer here
// is a fake; no vendor is called.
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { newId } from "../src/ids.js";
import {
  addVersion,
  type BlobRef,
  blobKey,
  type CoreDeps,
  createAgentToken,
  deleteItem,
  getOrBuildRendition,
  HtmlMarkdownProducer,
  MemoryBlobStore,
  NotFoundError,
  publishItem,
  type RenditionInput,
  type RenditionOptions,
  type RenditionOutput,
  type RenditionProducer,
  RenditionProducerError,
  type RenditionResult,
  readCachedRendition,
  recordItemGet,
  recordRenditionRead,
  removeGrant,
  resolveAgentToken,
  revokeAgentToken,
  searchItemsPage,
  setGrant,
  setHtmlInteractive,
  sha256Hex,
  waitForSettlingUploads,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();
// Nothing may depend on session state: the single-flight case also runs through the
// compose PgBouncer in transaction mode.
const pooled = useTestDatabase({ via: "pgbouncer" });

/** A producer that turns HTML into Markdown by prefixing it, and counts its calls. */
class FakeProducer implements RenditionProducer {
  readonly producer: string;
  calls: RenditionInput[] = [];
  /** Waits this long inside each call. */
  delayMs = 0;
  /** Thrown by the next calls while set. */
  failWith: unknown = null;
  /** Runs inside each call, before it answers. */
  during: (() => Promise<void>) | null = null;
  /** The answer, in place of the default Markdown. */
  answer: ((input: RenditionInput) => RenditionOutput) | null = null;
  constructor(
    name: string,
    readonly producerVersion = "1",
  ) {
    this.producer = name;
  }
  supports(itemKind: string, kind: string): boolean {
    return itemKind === "html" && (kind === "markdown" || kind === "text");
  }
  async produce(input: RenditionInput): Promise<RenditionOutput> {
    this.calls.push(input);
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.during) await this.during();
    if (this.failWith) throw this.failWith;
    if (this.answer) return this.answer(input);
    return {
      bytes: bytes(`# ${this.producer}\n\n${text(input.bytes)}`),
      mediaType: "text/markdown; charset=utf-8",
    };
  }
}

const options = (producer: RenditionProducer, extra: Partial<RenditionOptions> = {}): RenditionOptions => ({
  producer,
  dataClasses: ["working", "confidential"],
  waitMs: 5_000,
  pollMs: 20,
  log: () => {},
  ...extra,
});

/**
 * The test database with its raw statements observed: `onExecute` sees each statement's text
 * before it runs and may throw or wait (round 2 of fix-renditions).
 */
function spyDb(db: CoreDeps["db"], onExecute: (text: string) => Promise<void> | void): CoreDeps["db"] {
  return new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "execute" && typeof value === "function") {
        return async (q: unknown) => {
          await onExecute(JSON.stringify((q as { queryChunks?: unknown }).queryChunks ?? q));
          return value.call(target, q);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A memory blob store whose reads and writes a test can hold or fail. */
class HookedBlobs extends MemoryBlobStore {
  /** Runs before each read, with what is read. */
  beforeGet: ((ref: BlobRef) => Promise<void>) | null = null;
  /** Thrown by writes while set. */
  failPut: unknown = null;
  /** Runs before each write. */
  beforePut: ((data: Uint8Array) => Promise<void>) | null = null;
  /** Runs before each delete (a purge's). */
  beforeDelete: (() => Promise<void>) | null = null;
  override async delete(address: Parameters<MemoryBlobStore["delete"]>[0]): Promise<boolean> {
    if (this.beforeDelete) await this.beforeDelete();
    return super.delete(address);
  }
  override async get(ref: BlobRef): Promise<Uint8Array> {
    if (this.beforeGet) await this.beforeGet(ref);
    return super.get(ref);
  }
  override async put(namespace: string, data: Uint8Array, mediaType: string) {
    if (this.failPut) throw this.failPut;
    if (this.beforePut) await this.beforePut(data);
    return super.put(namespace, data, mediaType);
  }
}

async function setup(names: readonly ("alice" | "bob")[] = ["alice"], blobs?: HookedBlobs) {
  const w = await makeOrg(t.db, names);
  const deps: CoreDeps = blobs ? { db: t.db, blobs } : memoryDeps(t.db);
  const { item, version } = await publishItem(deps, w.alice, {
    kind: "html",
    title: "Rendition source",
    bytes: bytes("<p>rendered</p>"),
    mediaType: "text/html",
  });
  return { w, deps, item, version };
}

const rows = (versionId: string) => t.handle.sql<
  {
    id: string;
    status: string;
    blob_sha256: string | null;
    lease_id: string | null;
    lease_until: string | null;
    attempts: number;
    last_error: string | null;
    retry_after: string | null;
    producer: string;
    producer_version: string;
  }[]
>`SELECT id, status, blob_sha256, lease_id, lease_until, attempts, last_error, retry_after, producer, producer_version
  FROM renditions WHERE version_id = ${versionId} ORDER BY created_at`;

/** How far ahead of the database clock the rendition's retry_after is, in ms. */
async function backoffMs(versionId: string): Promise<number> {
  const [r] = await t.handle.sql<{ ms: number }[]>`
    SELECT (extract(epoch FROM retry_after - now()) * 1000)::float8 AS ms FROM renditions WHERE version_id = ${versionId}`;
  if (!r) throw new Error("no rendition row");
  return r.ms;
}

const builds = (itemId: string) =>
  t.handle.sql<{ outcome: string; reason: string | null; detail: Record<string, unknown> }[]>`
    SELECT outcome, reason, detail FROM audit_events
    WHERE item_id = ${itemId} AND action = 'rendition.build' ORDER BY at, id`;

function ready(r: RenditionResult) {
  expect({ ...r, bytes: undefined }).toMatchObject({ status: "ready" });
  if (r.status !== "ready") throw new Error("unreachable");
  return r;
}

const TIMED_OUT = Symbol("timed out");
/** The promise's value, or TIMED_OUT after `ms`: a broken rule must fail on an assertion, not on the test timeout. */
const within = <T>(ms: number, p: Promise<T>): Promise<T | typeof TIMED_OUT> =>
  Promise.race([p, new Promise<typeof TIMED_OUT>((r) => setTimeout(() => r(TIMED_OUT), ms))]);

describe("getOrBuildRendition", () => {
  it("preserves the admission error when releasing the unused lease also fails", async () => {
    const { w, deps, item } = await setup();
    const admission = new Error("capacity wait cancelled");
    const producer = new HtmlMarkdownProducer();
    producer.withCapacity = async () => {
      throw admission;
    };
    let attempted = false;
    const db = spyDb(deps.db, (statement) => {
      if (statement.includes("UPDATE renditions SET lease_id = NULL")) {
        attempted = true;
        throw new Error("lease cleanup unavailable");
      }
    });
    await expect(
      getOrBuildRendition({ ...deps, db }, w.alice, item.id, null, options(producer)),
    ).rejects.toBe(admission);
    expect(attempted).toBe(true);
  });

  it("returns pending on local saturation before reading the blob and leaves no failure or backoff", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    let reads = 0;
    blobs.beforeGet = async () => {
      reads++;
    };
    const producer = new HtmlMarkdownProducer();
    const get = () => getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Simulate a full local process without creating 66 workers.
    const occupied = Array.from({ length: 66 }, () => producer.withCapacity(() => hold));
    try {
      expect(await get()).toMatchObject({ status: "pending" });
      expect(reads).toBe(0);
      expect((await rows(version.id))[0]).toMatchObject({
        status: "pending",
        lease_id: null,
        lease_until: null,
        attempts: 0,
        retry_after: null,
        last_error: null,
      });
      expect(await builds(item.id)).toEqual([]);
    } finally {
      release();
      await Promise.all(occupied);
    }
    expect(text(ready(await get()).bytes)).toBe("rendered\n");
  });

  it("converts 40 first reads through the store without turning busy periods into failures", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const items = [];
    for (let i = 0; i < 40; i++) {
      const { item } = await publishItem(deps, w.alice, {
        kind: "html",
        title: `Report ${i}`,
        bytes: bytes(`<p>Report ${i}</p>`),
        mediaType: "text/html",
      });
      items.push(item.id);
    }
    const opts = options(new HtmlMarkdownProducer());
    const reports = await Promise.all(items.map((id) => getOrBuildRendition(deps, w.alice, id, null, opts)));
    for (const [i, report] of reports.entries()) expect(text(ready(report).bytes)).toBe(`Report ${i}\n`);
  });

  it("builds on the first read, stores the output as a blob, and serves it from the store after that", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_ready");

    const first = ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
    expect(first).toMatchObject({
      built: true,
      versionId: version.id,
      kind: "markdown",
      producer: "fake_ready",
    });
    expect(text(first.bytes)).toBe("# fake_ready\n\n<p>rendered</p>");
    expect(first.mediaType).toBe("text/markdown; charset=utf-8");
    expect(producer.calls).toHaveLength(1);
    expect(producer.calls[0]).toMatchObject({ itemKind: "html", kind: "markdown", mediaType: "text/html" });

    const [row] = await rows(version.id);
    expect(row).toMatchObject({
      status: "ready",
      blob_sha256: first.sha256,
      lease_id: null,
      lease_until: null,
    });
    expect(first.sha256).toBe(sha256Hex(first.bytes));
    expect(await deps.blobs.has({ namespace: w.orgId, sha256: first.sha256 })).toBe(true);

    const second = ready(await getOrBuildRendition(deps, w.alice, item.id, version.id, options(producer)));
    expect(second.built).toBe(false);
    expect(text(second.bytes)).toBe(text(first.bytes));
    expect(producer.calls).toHaveLength(1);

    expect(await builds(item.id)).toEqual([
      {
        outcome: "allowed",
        reason: null,
        detail: expect.objectContaining({ result: "ready", producer: "fake_ready", sha256: first.sha256 }),
      },
    ]);
  });

  it("two concurrent readers cause one build, and both get the rendition", async () => {
    const { w, deps, item, version } = await setup(["alice", "bob"]);
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const producer = new FakeProducer("fake_concurrent");
    producer.delayMs = 300;

    const both = await within(
      3_000,
      Promise.all([
        getOrBuildRendition(deps, w.alice, item.id, null, options(producer)),
        getOrBuildRendition(deps, w.bob, item.id, null, options(producer)),
      ]),
    );
    // The property first: whatever else happened, the producer ran once.
    expect(producer.calls).toHaveLength(1);
    if (both === TIMED_OUT) throw new Error("the readers did not finish within 3 s");
    const [a, b] = both;
    expect([ready(a).built, ready(b).built].sort()).toEqual([false, true]);
    expect(text(ready(a).bytes)).toBe(text(ready(b).bytes));
    expect(await rows(version.id)).toHaveLength(1);
  });

  it("three concurrent readers through PgBouncer in transaction mode cause one build", async () => {
    const w = await makeOrg(pooled.db, ["alice"]);
    const deps = memoryDeps(pooled.db);
    const { item } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Rendition through the pooler",
      bytes: bytes("<p>pooled</p>"),
      mediaType: "text/html",
    });
    const producer = new FakeProducer("fake_pooled");
    producer.delayMs = 300;
    const all = await within(
      3_000,
      Promise.all([1, 2, 3].map(() => getOrBuildRendition(deps, w.alice, item.id, null, options(producer)))),
    );
    expect(producer.calls).toHaveLength(1);
    if (all === TIMED_OUT) throw new Error("the readers did not finish within 3 s");
    expect(all.map((r) => ready(r).built).sort()).toEqual([false, false, true]);
  });

  it("a reader that finds another build in progress reports pending when it may not wait, and calls nothing", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_pending");
    // The first build is held inside its producer call until the second reader has answered.
    // Waiting for the row alone raced under load: the second reader could answer before the
    // first had called the producer (0 calls), or after it had finished (ready, not pending).
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    producer.during = () => held;
    const building = getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    try {
      for (let i = 0; i < 500 && producer.calls.length === 0; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect((await rows(version.id)).map((r) => r.status)).toEqual(["pending"]);

      const other = await within(
        2_000,
        getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { waitMs: 0 })),
      );
      expect(producer.calls).toHaveLength(1);
      expect(other === TIMED_OUT ? "timed out" : other.status).toBe("pending");
    } finally {
      release();
    }
    const first = await within(2_000, building);
    expect(first === TIMED_OUT ? "timed out" : first.status).toBe("ready");
  });

  it("takes over a row whose builder died (its lease expired)", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_takeover");
    // As a process leaves it when it dies mid-build.
    const renditionId = newId("rendition");
    await t.handle.sql`
      INSERT INTO renditions (id, org_id, version_id, kind, producer, producer_version, status, lease_id, lease_until)
      VALUES (${renditionId}, ${w.orgId}, ${version.id}, 'markdown', 'fake_takeover', '1', 'pending',
              'dead-lease', now() - interval '1 second')`;

    const r = ready(
      await getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { waitMs: 0 })),
    );
    expect(r).toMatchObject({ built: true, renditionId });
    expect(producer.calls).toHaveLength(1);
  });

  it("does not take a row whose lease is still live", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_live_lease");
    const renditionId = newId("rendition");
    await t.handle.sql`
      INSERT INTO renditions (id, org_id, version_id, kind, producer, producer_version, status, lease_id, lease_until)
      VALUES (${renditionId}, ${w.orgId}, ${version.id}, 'markdown', 'fake_live_lease', '1', 'pending',
              'live-lease', now() + interval '1 minute')`;

    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { waitMs: 100 }));
    expect(r).toMatchObject({ status: "pending", renditionId });
    expect(producer.calls).toHaveLength(0);
  });

  it("records a failed build, backs off without calling the producer, and builds again once the backoff has passed", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_failing");
    producer.failWith = new RenditionProducerError("fake_failing", "unavailable", 503, "fake answered 503");
    const opts = options(producer, { retry: { baseMs: 60_000, maxMs: 10 * 60_000 } });

    const failed = await getOrBuildRendition(deps, w.alice, item.id, null, opts);
    expect(failed).toMatchObject({
      status: "failed",
      attempts: 1,
      // A fixed reason and the status, never the producer's words (position 7).
      lastError: "unavailable: the producer could not be reached or did not answer (HTTP 503)",
    });
    if (failed.status !== "failed" || !failed.retryAfter)
      throw new Error("expected a failed result with retryAfter");
    expect(Math.abs(failed.retryAfter.getTime() - Date.now() - 60_000)).toBeLessThan(10_000);
    let [row] = await rows(version.id);
    // Not a pending row: nothing holds it, so it cannot block the next attempt.
    expect(row).toMatchObject({ status: "failed", lease_id: null, lease_until: null, attempts: 1 });
    const firstDelay = await backoffMs(version.id);
    expect(firstDelay).toBeGreaterThan(50_000);
    expect(firstDelay).toBeLessThanOrEqual(60_000);

    // Within the backoff: no producer call.
    const backingOff = await getOrBuildRendition(deps, w.alice, item.id, null, opts);
    expect(backingOff).toMatchObject({ status: "failed", attempts: 1 });
    expect(producer.calls).toHaveLength(1);

    // Due again and still failing: the backoff doubles.
    await t.handle
      .sql`UPDATE renditions SET retry_after = now() - interval '1 second' WHERE id = ${row?.id ?? ""}`;
    expect(await getOrBuildRendition(deps, w.alice, item.id, null, opts)).toMatchObject({
      status: "failed",
      attempts: 2,
    });
    [row] = await rows(version.id);
    const secondDelay = await backoffMs(version.id);
    expect(secondDelay).toBeGreaterThan(110_000);
    expect(secondDelay).toBeLessThanOrEqual(120_000);
    expect(producer.calls).toHaveLength(2);

    // Due again, and the producer works now.
    producer.failWith = null;
    await t.handle
      .sql`UPDATE renditions SET retry_after = now() - interval '1 second' WHERE id = ${row?.id ?? ""}`;
    const built = ready(await getOrBuildRendition(deps, w.alice, item.id, null, opts));
    expect(built.built).toBe(true);
    [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "ready", last_error: null, retry_after: null, attempts: 2 });
    expect((await builds(item.id)).map((b) => b.detail.result)).toEqual(["failed", "failed", "ready"]);
  });

  it("backs off for a day when the producer refused the bytes, and treats an unknown error as unavailable", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_rejecting");
    producer.failWith = new RenditionProducerError(
      "fake_rejecting",
      "rejected",
      422,
      "cannot read this file",
    );
    await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    let [row] = await rows(version.id);
    const delay = await backoffMs(version.id);
    expect(delay).toBeGreaterThan(23 * 3600_000);
    expect(row?.last_error).toBe("rejected: the producer refused this file (HTTP 422)");

    producer.failWith = new Error("socket hang up");
    await t.handle
      .sql`UPDATE renditions SET retry_after = now() - interval '1 second' WHERE id = ${row?.id ?? ""}`;
    await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    [row] = await rows(version.id);
    // Of an arbitrary error only its name is kept (its message may echo anything).
    expect(row).toMatchObject({ status: "failed", attempts: 2, last_error: "unavailable: an error (Error)" });
  });

  it("refuses a data class the producer may not receive: a denied rendition.build, and the producer is not called", async () => {
    const { w, deps, item, version } = await setup();
    // The API refuses to create customer items, so the row is changed directly.
    await t.handle.sql`UPDATE items SET data_class = 'customer' WHERE id = ${item.id}`;
    const producer = new FakeProducer("fake_customer");

    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    expect(r).toMatchObject({ status: "not_allowed", dataClass: "customer" });
    expect(producer.calls).toHaveLength(0);
    expect(await rows(version.id)).toHaveLength(0);
    expect(await builds(item.id)).toEqual([
      {
        outcome: "denied",
        reason: "rendition_data_class",
        detail: expect.objectContaining({ dataClass: "customer", producer: "fake_customer" }),
      },
    ]);
  });

  it("refuses a reader without access as a denied item.get, and builds nothing", async () => {
    const { w, deps, item, version } = await setup(["alice", "bob"]);
    const producer = new FakeProducer("fake_no_access");
    await expect(getOrBuildRendition(deps, w.bob, item.id, null, options(producer))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(producer.calls).toHaveLength(0);
    expect(await rows(version.id)).toHaveLength(0);
    const [denied] = await t.handle.sql`
      SELECT outcome, reason FROM audit_events WHERE item_id = ${item.id} AND action = 'item.get'`;
    expect(denied).toMatchObject({ outcome: "denied", reason: "no_access" });
  });

  it("does not hand the built rendition to a reader whose access was removed during the build", async () => {
    const { w, deps, item, version } = await setup(["alice", "bob"]);
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const producer = new FakeProducer("fake_revoked");
    producer.during = async () => {
      await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    };

    await expect(getOrBuildRendition(deps, w.bob, item.id, null, options(producer))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    // The rendition itself is the hub's and was recorded.
    const [row] = await rows(version.id);
    expect(row?.status).toBe("ready");
  });

  it("reports an unsupported kind without claiming anything", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_unsupported");
    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { kind: "cover" }));
    expect(r.status).toBe("unsupported");
    expect(producer.calls).toHaveLength(0);
    expect(await rows(version.id)).toHaveLength(0);
  });

  it("a new producer version builds its own row beside the old one", async () => {
    const { w, deps, item, version } = await setup();
    ready(
      await getOrBuildRendition(
        deps,
        w.alice,
        item.id,
        null,
        options(new FakeProducer("fake_versions", "1")),
      ),
    );
    const v2 = new FakeProducer("fake_versions", "2");
    expect(ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(v2))).built).toBe(true);
    expect((await rows(version.id)).map((r) => r.producer_version)).toEqual(["1", "2"]);
  });

  it("deleting the item removes its renditions and purges their blobs", async () => {
    const { w, deps, item, version } = await setup();
    const r = ready(
      await getOrBuildRendition(deps, w.alice, item.id, null, options(new FakeProducer("fake_delete"))),
    );
    const address = { namespace: w.orgId, sha256: r.sha256 };
    expect(await deps.blobs.has(address)).toBe(true);

    await deleteItem(deps, w.alice, item.id);
    expect(await rows(version.id)).toHaveLength(0);
    expect(await deps.blobs.has(address)).toBe(false);
    const left = await t.handle.sql`SELECT 1 FROM blobs WHERE org_id = ${w.orgId} AND sha256 = ${r.sha256}`;
    expect(left).toHaveLength(0);
  });

  it("an item deleted while its rendition is being stored leaves no row and no bytes", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_deleted_midway");
    const expected = bytes("# fake_deleted_midway\n\n<p>rendered</p>");
    const address = { namespace: w.orgId, sha256: sha256Hex(expected) };
    const hooked: CoreDeps = {
      ...deps,
      hooks: {
        async afterUpload(op) {
          // The rendition's bytes are in the store and nothing references them yet.
          if (op === "rendition.build") await deleteItem(deps, w.alice, item.id);
        },
      },
    };

    await expect(
      getOrBuildRendition(hooked, w.alice, item.id, null, options(producer)),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(producer.calls).toHaveLength(1);
    expect(await rows(version.id)).toHaveLength(0);
    expect(await deps.blobs.has(address)).toBe(false);
    const reservations = await t.handle.sql`
      SELECT 1 FROM blob_uploads WHERE storage_key = ${blobKey(address)}`;
    expect(reservations).toHaveLength(0);
  });

  it("keeps the message of an arbitrary producer exception out of last_error and the result", async () => {
    const { w, deps, item, version } = await setup();
    const producer = new FakeProducer("fake_leaky");
    const marker = "SENSITIVE-MARKER-7f3a";
    producer.failWith = new Error(`provider said: 500 {"echo":"${marker} Authorization: Bearer ${marker}"}`);
    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    expect(JSON.stringify(r)).not.toContain(marker);
    const [row] = await rows(version.id);
    expect(row?.last_error ?? "").not.toContain(marker);
    expect(r).toMatchObject({ status: "failed", lastError: "unavailable: an error (Error)" });
    // A reader during the backoff sees the same.
    const later = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    expect(JSON.stringify(later)).not.toContain(marker);
  });

  it("an answer that could not be stored is a failed, backed-off and audited attempt", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_store_fails");
    blobs.failPut = new Error("object store said 503");

    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer)).catch(
      (e: unknown) => e,
    );
    expect(r).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "unavailable: the rendition could not be stored",
    });
    const [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "failed", lease_id: null, attempts: 1 });
    expect(await backoffMs(version.id)).toBeGreaterThan(50_000);
    expect(await builds(item.id)).toEqual([
      {
        outcome: "allowed",
        reason: null,
        detail: expect.objectContaining({ result: "failed", stage: "store", attempt: 1 }),
      },
    ]);

    // Within the backoff the producer is not called again.
    blobs.failPut = null;
    expect(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer))).toMatchObject({
      status: "failed",
    });
    expect(producer.calls).toHaveLength(1);
  });

  it("reports the producer's media type, not that of a blob with the same bytes", async () => {
    const { w, deps, item } = await setup();
    // The same bytes for both kinds; only the media type differs.
    const producer = new FakeProducer("fake_media_types");
    producer.answer = (input) => ({
      bytes: bytes("plain words"),
      mediaType: input.kind === "markdown" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
    });

    const md = ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
    expect(md.mediaType).toBe("text/markdown; charset=utf-8");
    const txt = ready(
      await getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { kind: "text" })),
    );
    expect(txt.sha256).toBe(md.sha256);
    expect(txt.mediaType).toBe("text/plain; charset=utf-8");
    const cached = ready(
      await getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { kind: "text" })),
    );
    expect(cached).toMatchObject({ built: false, mediaType: "text/plain; charset=utf-8" });
    expect(ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer))).mediaType).toBe(
      "text/markdown; charset=utf-8",
    );
  });

  it("keeps its lease through a slow producer and a slow store: a second reader meanwhile calls nothing (position 1)", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice", "bob"], blobs);
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const producer = new FakeProducer("fake_slow_lease");
    const leaseMs = 3_000;
    const others: string[] = [];
    // Hold each stage until Postgres observes an actual extension by the
    // original builder. Sleeping for a lease period races the renewal timer.
    const lease = async () => {
      const [row] = await t.handle.sql<
        { id: string; until: string }[]
      >`SELECT lease_id AS id, extract(epoch FROM lease_until)::text AS until
         FROM renditions WHERE version_id = ${version.id} AND status = 'pending'`;
      if (!row?.id) throw new Error("expected a live lease");
      return row;
    };
    const checkReader = async () => {
      const before = await lease();
      await expect
        .poll(
          async () => {
            const after = await lease();
            return after.id === before.id && Number(after.until) > Number(before.until);
          },
          { timeout: 6_000, interval: 50 },
        )
        .toBe(true);
      const r = await within(
        3_000,
        getOrBuildRendition(deps, w.bob, item.id, null, options(producer, { leaseMs, waitMs: 0 })),
      );
      others.push(r === TIMED_OUT ? "timed out" : r.status);
    };
    producer.during = async () => {
      if (producer.calls.length === 1) await checkReader();
    };
    let stores = 0;
    blobs.beforePut = async () => {
      if (++stores === 1) await checkReader();
    };
    const first = getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { leaseMs }));
    const done = await within(20_000, first);
    expect(others, "inside the producer call, then inside the store").toEqual(["pending", "pending"]);
    expect(done === TIMED_OUT ? "timed out" : done.status).toBe("ready");
    expect(producer.calls).toHaveLength(1);
    expect(stores).toBe(1);
  });

  it("a token revoked while the original is read stops the build before the producer (position 2)", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const created = await createAgentToken(t.db, w.alice, {
      name: "rev-build",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("no agent");
    const producer = new FakeProducer("fake_token_revoked");
    blobs.beforeGet = async (ref) => {
      if (ref.sha256 === version.blobs[0]?.sha256) await revokeAgentToken(t.db, w.alice, created.tokenId);
    };
    await expect(getOrBuildRendition(deps, agent, item.id, null, options(producer))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(producer.calls, "nothing sent to the producer").toHaveLength(0);
    const denied = await t.handle.sql<{ reason: string }[]>`
      SELECT reason FROM audit_events WHERE item_id = ${item.id} AND action = 'item.get' AND outcome = 'denied'`;
    expect(denied.map((d) => d.reason)).toEqual(["token_revoked"]);
  });

  it("a token revoked or expired before delivery gets no rendition text (position 2)", async () => {
    const { w, deps, item } = await setup(["alice"]);
    const producer = new FakeProducer("fake_token_delivery");
    for (const how of ["revoked", "expired"] as const) {
      const created = await createAgentToken(t.db, w.alice, {
        name: `deliver-${how}`,
        scopes: ["read"],
        kind: "delegated",
      });
      const agent = await resolveAgentToken(t.db, created.rawToken);
      if (!agent) throw new Error("no agent");
      const r = ready(await getOrBuildRendition(deps, agent, item.id, null, options(producer)));
      if (how === "revoked") await revokeAgentToken(t.db, w.alice, created.tokenId);
      else
        await t.handle
          .sql`UPDATE agent_tokens SET expires_at = now() - interval '1 second' WHERE id = ${created.tokenId}`;
      await expect(recordRenditionRead(deps, agent, r), how).rejects.toBeInstanceOf(NotFoundError);
    }
    const opens = await t.handle.sql<{ outcome: string; reason: string | null }[]>`
      SELECT outcome, reason FROM audit_events WHERE item_id = ${item.id} AND action IN ('item.open', 'item.get')
      AND outcome = 'denied' ORDER BY at, id`;
    expect(opens.map((o) => o.reason)).toEqual(["token_revoked", "token_expired"]);
  });

  it("a producer that sends bytes off the hub has its attempt audited before the call (position 3)", async () => {
    const { w, deps, item } = await setup(["alice"]);
    const producer = new FakeProducer("fake_external");
    (producer as { external?: boolean }).external = true;
    let rowsDuringCall: string[] = [];
    producer.during = async () => {
      rowsDuringCall = (await builds(item.id)).map((b) => String(b.detail.result));
    };
    ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
    expect(rowsDuringCall, "written before the call returned").toEqual(["dispatched"]);
    expect((await builds(item.id)).map((b) => b.detail.result)).toEqual(["dispatched", "ready"]);

    // A producer that runs in the hub writes the outcome only, as before.
    const local = await setup(["alice"]);
    ready(
      await getOrBuildRendition(
        local.deps,
        local.w.alice,
        local.item.id,
        null,
        options(new FakeProducer("fake_local")),
      ),
    );
    expect((await builds(local.item.id)).map((b) => b.detail.result)).toEqual(["ready"]);
  });

  it("a build cancelled through its signal records a failed attempt, not a silent lease; before the call nothing is sent (position 3)", async () => {
    const { w, deps, item, version } = await setup(["alice"]);
    const producer = new FakeProducer("fake_cancelled");
    (producer as { external?: boolean }).external = true;
    const controller = new AbortController();
    producer.during = async () => {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    };
    const r = await getOrBuildRendition(
      deps,
      w.alice,
      item.id,
      null,
      options(producer, { signal: controller.signal }),
    );
    expect(r.status).toBe("failed");
    const [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "failed", lease_id: null, attempts: 1 });
    expect(row?.last_error).toBe("unavailable: the build was cancelled (the hub is stopping)");
    expect((await builds(item.id)).map((b) => [b.detail.result, b.detail.stage ?? null])).toEqual([
      ["dispatched", null],
      ["failed", "cancelled"],
    ]);

    // Cancelled before the call: nothing dispatched, the lease given up, no attempt counted.
    const other = await setup(["alice"]);
    const p2 = new FakeProducer("fake_cancelled_early");
    const early = new AbortController();
    early.abort();
    await expect(
      getOrBuildRendition(
        other.deps,
        other.w.alice,
        other.item.id,
        null,
        options(p2, { signal: early.signal }),
      ),
    ).rejects.toThrow();
    expect(p2.calls).toHaveLength(0);
    const [row2] = await rows(other.version.id);
    expect(row2).toMatchObject({ status: "pending", lease_id: null, attempts: 0 });
  });

  it("records that the producer cut its output, and reports it on the build and on every later read (position 5)", async () => {
    const { w, deps, item, version } = await setup(["alice"]);
    const producer = new FakeProducer("fake_truncating");
    producer.answer = () => ({
      bytes: bytes("cut"),
      mediaType: "text/markdown; charset=utf-8",
      truncated: true,
    });
    const built = ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
    expect(built).toMatchObject({ truncated: true, mediaType: "text/markdown; charset=utf-8" });
    const cached = ready(await getOrBuildRendition(deps, w.alice, item.id, version.id, options(producer)));
    expect(cached).toMatchObject({
      built: false,
      truncated: true,
      mediaType: "text/markdown; charset=utf-8",
    });
    expect((await builds(item.id)).at(-1)?.detail).toMatchObject({ result: "ready", truncated: true });

    const whole = await setup(["alice"]);
    const p2 = new FakeProducer("fake_whole");
    expect(
      ready(await getOrBuildRendition(whole.deps, whole.w.alice, whole.item.id, null, options(p2))),
    ).toMatchObject({
      truncated: false,
    });
  });

  it("keeps a fixed reason for a producer failure, never the producer's message text, and records one holding NUL (position 7)", async () => {
    const { w, deps, item, version } = await setup(["alice"]);
    const producer = new FakeProducer("fake_vendor_text");
    producer.failWith = new RenditionProducerError(
      "fake_vendor_text",
      "rejected",
      422,
      "DWS build failed: HTTP 422 (rejected): could not parse 'DOCUMENT-EXCERPT \u0000 confidential'",
    );
    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    if (r.status !== "failed") throw new Error(`expected failed, got ${r.status}`);
    expect(r.lastError).toBe("rejected: the producer refused this file (HTTP 422)");
    const [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "failed", lease_id: null, attempts: 1 });
    expect(row?.last_error).toBe("rejected: the producer refused this file (HTTP 422)");
    expect(JSON.stringify(await builds(item.id))).not.toContain("DOCUMENT-EXCERPT");
  });

  it("checks cancellation, access and the lease after the dispatch row, right before a vendor call (round 1)", async () => {
    const { w, deps, item, version } = await setup(["alice"]);
    const producer = new FakeProducer("fake_external_after_dispatch");
    (producer as { external?: boolean }).external = true;
    const controller = new AbortController();
    // The log line comes after the early checks and before the dispatch row: cancelled there,
    // only the checks after the row can stop the call.
    const log = (line: string) => {
      if (line.includes("rendition build:")) controller.abort();
    };
    await expect(
      getOrBuildRendition(
        deps,
        w.alice,
        item.id,
        null,
        options(producer, { signal: controller.signal, log }),
      ),
    ).rejects.toThrow();
    expect(producer.calls, "nothing sent").toHaveLength(0);
    expect((await builds(item.id)).map((b) => [b.detail.result, b.detail.reason ?? null])).toEqual([
      ["dispatched", null],
      ["abandoned", "cancelled"],
    ]);
    const [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "pending", lease_id: null, attempts: 0 });
  });

  it("a cancellation during the store records a failed attempt at once, and the late store finds its row taken (round 1)", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_cancel_in_store");
    (producer as { external?: boolean }).external = true;
    let releasePut = () => {};
    const putHeld = new Promise<void>((r) => {
      releasePut = r;
    });
    const controller = new AbortController();
    blobs.beforePut = async () => {
      controller.abort();
      await putHeld;
    };
    const r = await within(
      3_000,
      getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { signal: controller.signal })),
    );
    expect(r === TIMED_OUT ? "timed out" : r.status).toBe("failed");
    const [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "failed", lease_id: null, attempts: 1 });
    expect(row?.last_error).toBe("unavailable: the build was cancelled (the hub is stopping)");
    releasePut();
    // Wait for the late writer to finish before checking the final row.
    await expect
      .poll(async () => (await builds(item.id)).map((b) => [b.detail.result, b.detail.stage ?? null]), {
        timeout: 3_000,
      })
      .toEqual([
        ["dispatched", null],
        ["failed", "cancelled"],
        ["lost", null],
      ]);
    expect((await rows(version.id))[0]).toMatchObject({ status: "failed", blob_sha256: null });
  });

  it("never shows a provider's text from a failed row written before fixed reasons (round 1)", async () => {
    const { w, deps, item, version } = await setup(["alice"]);
    const producer = new FakeProducer("fake_legacy_row");
    producer.failWith = new RenditionProducerError("fake_legacy_row", "rejected", 422, "x");
    await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    await t.handle
      .sql`UPDATE renditions SET last_error = 'rejected: DWS build failed: HTTP 422 (rejected): cell LEGACY-EXCERPT'
      WHERE version_id = ${version.id}`;
    const r = await getOrBuildRendition(deps, w.alice, item.id, null, options(producer));
    if (r.status !== "failed") throw new Error(`expected failed, got ${r.status}`);
    expect(r.lastError).toBe("rejected: the producer refused this file");
    expect(r.attempts).toBe(1);
  });

  it("logs a producer failure by kind and status only, never its message (round 1)", async () => {
    const { w, deps, item } = await setup(["alice"]);
    const producer = new FakeProducer("fake_log_text");
    producer.failWith = new RenditionProducerError(
      "fake_log_text",
      "rejected",
      422,
      "LOG-EXCERPT from the file",
    );
    const lines: string[] = [];
    await getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { log: (l) => lines.push(l) }));
    expect(lines.join("\n")).not.toContain("LOG-EXCERPT");
    expect(lines.join("\n")).toContain("kind=rejected status=422");
  });

  it("writes no content receipt when the reader disconnected during the final access check (round 1)", async () => {
    const { w, deps, item } = await setup(["alice"]);
    const r = ready(
      await getOrBuildRendition(deps, w.alice, item.id, null, options(new FakeProducer("fake_disc"))),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(recordRenditionRead(deps, w.alice, r, {}, controller.signal)).rejects.toThrow(
      "the request was closed before the answer",
    );
    const opens = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${item.id} AND action = 'item.open'`;
    expect(opens).toHaveLength(0);
  });

  it("a cancellation that loses to a store already committing writes no failed outcome (round 2)", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_store_wins");
    (producer as { external?: boolean }).external = true;
    const controller = new AbortController();
    blobs.beforePut = async () => {
      // The store has won the row (as if its commit had taken the lock first), then the hub stops.
      await t.handle.sql`UPDATE renditions SET status = 'ready', lease_id = NULL, lease_until = NULL,
          blob_sha256 = ${version.blobs[0]?.sha256 ?? ""}, media_type = 'text/markdown'
        WHERE version_id = ${version.id}`;
      controller.abort();
    };
    await within(
      3_000,
      getOrBuildRendition(deps, w.alice, item.id, null, options(producer, { signal: controller.signal })),
    );
    const results = (await builds(item.id)).map((b) => b.detail.result);
    expect(results).not.toContain("failed");
    expect(results[0]).toBe("dispatched");
    expect(controller.signal.aborted, "the hub did stop during the store").toBe(true);
  });

  it("renews the lease before the last authorization check, not after it (round 2)", async () => {
    const base = await setup(["alice"]);
    const token = await createAgentToken(t.db, base.w.alice, {
      name: "order",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, token.rawToken);
    if (!agent) throw new Error("no agent");
    const statements: string[] = [];
    const spied: CoreDeps = { db: spyDb(t.db, (text) => void statements.push(text)), blobs: base.deps.blobs };
    const producer = new FakeProducer("fake_order");
    (producer as { external?: boolean }).external = true;
    let atCall = -1;
    producer.during = async () => {
      atCall = statements.length;
    };
    ready(await getOrBuildRendition(spied, agent, base.item.id, null, options(producer)));
    const before = statements.slice(0, atCall);
    const last = (needle: string) =>
      before
        .map((x, i) => (x.includes(needle) ? i : -1))
        .filter((i) => i >= 0)
        .at(-1) ?? -1;
    // Nothing that can wait comes between the token read and the call: the lease is renewed first.
    expect(last("agent_tokens"), "the token is read after the last renewal").toBeGreaterThan(
      last("SET lease_until"),
    );
  });

  it("a database error in the last checks gives the lease up and records the attempt abandoned (round 2)", async () => {
    const base = await setup(["alice"]);
    const token = await createAgentToken(t.db, base.w.alice, {
      name: "err",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, token.rawToken);
    if (!agent) throw new Error("no agent");
    const producer = new FakeProducer("fake_preflight_error");
    (producer as { external?: boolean }).external = true;
    let tokenReads = 0;
    const spied: CoreDeps = {
      db: spyDb(t.db, (text) => {
        // The first token read is the early check; the second, after the dispatch row, fails.
        if (text.includes("agent_tokens") && ++tokenReads === 2) throw new Error("connection reset");
      }),
      blobs: base.deps.blobs,
    };
    await expect(getOrBuildRendition(spied, agent, base.item.id, null, options(producer))).rejects.toThrow(
      "connection reset",
    );
    expect(producer.calls).toHaveLength(0);
    expect((await builds(base.item.id)).map((b) => [b.detail.result, b.detail.reason ?? null])).toEqual([
      ["dispatched", null],
      ["abandoned", "error"],
    ]);
    const [row] = await rows(base.version.id);
    expect(row).toMatchObject({ status: "pending", lease_id: null });
  });

  it("writes no content receipt when the reader disconnects while the final access check runs (round 2)", async () => {
    const base = await setup(["alice"]);
    const token = await createAgentToken(t.db, base.w.alice, {
      name: "disc2",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, token.rawToken);
    if (!agent) throw new Error("no agent");
    const r = ready(
      await getOrBuildRendition(
        base.deps,
        agent,
        base.item.id,
        null,
        options(new FakeProducer("fake_disc2")),
      ),
    );
    const controller = new AbortController();
    let abortedDuringCheck = false;
    const spied: CoreDeps = {
      db: spyDb(t.db, (text) => {
        if (text.includes("agent_tokens")) {
          controller.abort();
          abortedDuringCheck = true;
        }
      }),
      blobs: base.deps.blobs,
    };
    expect(controller.signal.aborted, "live when the receipt starts").toBe(false);
    await expect(recordRenditionRead(spied, agent, r, {}, controller.signal)).rejects.toThrow();
    expect(abortedDuringCheck).toBe(true);
    const opens = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${base.item.id} AND action = 'item.open'`;
    expect(opens).toHaveLength(0);
  });

  it("does not call the producer when its lease ran out while the version's bytes were read", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_slow_read");
    let held = false;
    blobs.beforeGet = async (ref) => {
      if (held || ref.sha256 !== version.blobs[0]?.sha256) return;
      held = true;
      // The read outlasts the lease, and another reader takes the row over and builds.
      await t.handle
        .sql`UPDATE renditions SET lease_until = now() - interval '1 second' WHERE version_id = ${version.id}`;
      ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
    };

    const r = await within(3_000, getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
    expect(producer.calls).toHaveLength(1);
    expect(r === TIMED_OUT ? "timed out" : r.status).toBe("ready");
  });

  it("does not send the bytes to the producer for a reader whose access was removed while they were read", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice", "bob"], blobs);
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const producer = new FakeProducer("fake_revoked_reading");
    blobs.beforeGet = async (ref) => {
      if (ref.sha256 !== version.blobs[0]?.sha256) return;
      blobs.beforeGet = null;
      await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    };

    await expect(getOrBuildRendition(deps, w.bob, item.id, null, options(producer))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(producer.calls).toHaveLength(0);
    // The claim is given up, so the next reader builds at once.
    const [row] = await rows(version.id);
    expect(row).toMatchObject({ status: "pending", lease_id: null });
    expect(await builds(item.id)).toEqual([]);
    const denied = await t.handle.sql`
      SELECT 1 FROM audit_events WHERE item_id = ${item.id} AND action = 'item.get' AND outcome = 'denied'`;
    expect(denied).toHaveLength(1);
  });

  it("does not hand another reader's rendition to a reader whose access was removed and whose build lost its row", async () => {
    const { w, deps, item, version } = await setup(["alice", "bob"]);
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const bobs = new FakeProducer("fake_lost_revoked");
    const alices = new FakeProducer("fake_lost_revoked");
    bobs.during = async () => {
      await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
      // Bob's lease runs out; Alice takes the row over and records the rendition.
      await t.handle
        .sql`UPDATE renditions SET lease_until = now() - interval '1 second' WHERE version_id = ${version.id}`;
      ready(await getOrBuildRendition(deps, w.alice, item.id, null, options(alices)));
    };

    await expect(getOrBuildRendition(deps, w.bob, item.id, null, options(bobs))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect([bobs.calls.length, alices.calls.length]).toEqual([1, 1]);
  });
});

describe("rendition builds at shutdown (fix round of 2026-11-27)", () => {
  it("R19: a build cancelled while it reads the original gives its lease up at once, and the next reader builds", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_r19");
    const original = sha256Hex(bytes("<p>rendered</p>"));
    let reading = () => {};
    const isReading = new Promise<void>((r) => {
      reading = r;
    });
    let releaseRead = () => {};
    const readHeld = new Promise<void>((r) => {
      releaseRead = r;
    });
    // Only the first read of the original is held: the store's get, as a slow S3 read would be.
    let held = false;
    blobs.beforeGet = async (ref) => {
      if (ref.sha256 !== original || held) return;
      held = true;
      reading();
      await readHeld;
    };
    const controller = new AbortController();
    const building = getOrBuildRendition(
      deps,
      w.alice,
      item.id,
      null,
      options(producer, { signal: controller.signal }),
    );
    building.catch(() => {});
    try {
      expect(await within(3_000, isReading), "the build is reading the original").not.toBe(TIMED_OUT);
      controller.abort(new Error("the hub is stopping"));
      const ended = await within(
        2_000,
        building.then(
          () => "answered",
          () => "cancelled",
        ),
      );
      expect(ended, "the cancelled build ended while its read of the original was still held").toBe(
        "cancelled",
      );
      const [row] = await rows(version.id);
      expect(row, "its lease was given up, and no attempt counted").toMatchObject({
        status: "pending",
        lease_id: null,
        attempts: 0,
      });
      expect(producer.calls).toHaveLength(0);
      // The next reader builds now, not once the lease has run out.
      const next = await within(3_000, getOrBuildRendition(deps, w.alice, item.id, null, options(producer)));
      expect(next === TIMED_OUT ? "timed out" : next.status).toBe("ready");
      expect(producer.calls).toHaveLength(1);
    } finally {
      releaseRead();
    }
  });

  it("R20: shutdown's settling wait covers the store a cancelled build left behind, its release and its lost row", async () => {
    const blobs = new HookedBlobs();
    const { w, deps, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_r20");
    let putting = () => {};
    const isPutting = new Promise<void>((r) => {
      putting = r;
    });
    let releasePut = () => {};
    const putHeld = new Promise<void>((r) => {
      releasePut = r;
    });
    blobs.beforePut = async () => {
      putting();
      await putHeld;
    };
    let deleting = () => {};
    const isDeleting = new Promise<void>((r) => {
      deleting = r;
    });
    let releaseDelete = () => {};
    const deleteHeld = new Promise<void>((r) => {
      releaseDelete = r;
    });
    blobs.beforeDelete = async () => {
      deleting();
      await deleteHeld;
    };
    const controller = new AbortController();
    let drained = false;
    try {
      const building = getOrBuildRendition(
        deps,
        w.alice,
        item.id,
        null,
        options(producer, { signal: controller.signal }),
      );
      building.catch(() => {});
      expect(await within(3_000, isPutting), "the build is storing its output").not.toBe(TIMED_OUT);
      controller.abort(new Error("the hub is stopping"));
      const r = await within(3_000, building);
      expect(r === TIMED_OUT ? "timed out" : r.status, "the cancellation is recorded at once").toBe("failed");
      // The put settles; the late store finds its row taken and releases its reservation, whose
      // purge is held at the store's delete: the cleanup is in progress.
      releasePut();
      expect(await within(3_000, isDeleting), "the late store's release purges its bytes").not.toBe(
        TIMED_OUT,
      );
      const drain = waitForSettlingUploads().then(() => {
        drained = true;
      });
      // One turn of the event loop: an empty registry would have resolved by now.
      await new Promise((res) => setImmediate(res));
      expect(drained, "shutdown's settling wait waits for that cleanup").toBe(false);
      releaseDelete();
      expect(await within(3_000, drain), "and ends once it is done").not.toBe(TIMED_OUT);
    } finally {
      releasePut();
      releaseDelete();
    }
    // Everything the late store owed was done before the wait ended (the pool may close now).
    const [left] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM blob_uploads WHERE org_id = ${w.orgId}`;
    expect(left?.n, "the reservation is released").toBe(0);
    expect((await builds(item.id)).map((b) => [b.detail.result, b.detail.stage ?? null])).toEqual([
      ["failed", "cancelled"],
      ["lost", null],
    ]);
    expect((await rows(version.id))[0]).toMatchObject({ status: "failed", blob_sha256: null });
  });

  it("review 2: a cancellation slow to return after its commit keeps the settling wait until its lost row is written", async () => {
    const blobs = new HookedBlobs();
    const { w, item, version } = await setup(["alice"], blobs);
    const producer = new FakeProducer("fake_review2");
    // The output's key is already in a blob row of the org, so the late store's release is one
    // transaction and queues no purge: that transaction is the store's last database step.
    const output = bytes(`# ${producer.producer}\n\n<p>rendered</p>`);
    const sha = sha256Hex(output);
    await t.handle.sql`INSERT INTO blobs (org_id, sha256, size, media_type, storage_key)
      VALUES (${w.orgId}, ${sha}, ${output.byteLength}, 'text/markdown', ${blobKey({ namespace: w.orgId, sha256: sha })})`;
    // Transactions observed through the handle the build uses: the first one after the abort is
    // the cancellation's, held after its COMMIT (a late acknowledgement); the second one after
    // the put is released is the store's release.
    let phase: "before" | "cancelling" | "storing" = "before";
    let afterPut = 0;
    let cancelCommitted = () => {};
    const isCancelCommitted = new Promise<void>((r) => {
      cancelCommitted = r;
    });
    let releaseCancel = () => {};
    const cancelHeld = new Promise<void>((r) => {
      releaseCancel = r;
    });
    let storeReleased = () => {};
    const isStoreReleased = new Promise<void>((r) => {
      storeReleased = r;
    });
    const db = new Proxy(t.db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== "transaction" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (...args: unknown[]) => {
          const which = phase === "cancelling" ? "cancel" : phase === "storing" ? ++afterPut : 0;
          if (phase === "cancelling") phase = "before";
          try {
            const r = await value.apply(target, args);
            if (which === "cancel") {
              cancelCommitted();
              await cancelHeld;
            }
            return r;
          } finally {
            if (which === 2) storeReleased();
          }
        };
      },
    }) as CoreDeps["db"];
    const deps: CoreDeps = { db, blobs };
    let putting = () => {};
    const isPutting = new Promise<void>((r) => {
      putting = r;
    });
    let releasePut = () => {};
    const putHeld = new Promise<void>((r) => {
      releasePut = r;
    });
    blobs.beforePut = async () => {
      putting();
      await putHeld;
    };
    const controller = new AbortController();
    let drained = false;
    try {
      const building = getOrBuildRendition(
        deps,
        w.alice,
        item.id,
        null,
        options(producer, { signal: controller.signal }),
      );
      building.catch(() => {});
      expect(await within(3_000, isPutting), "the build is storing its output").not.toBe(TIMED_OUT);
      phase = "cancelling";
      controller.abort(new Error("the hub is stopping"));
      expect(await within(3_000, isCancelCommitted), "the cancellation committed").not.toBe(TIMED_OUT);
      // The store goes on: its put settles, it finds its row taken and releases its upload.
      phase = "storing";
      releasePut();
      expect(await within(3_000, isStoreReleased), "the late store released its upload").not.toBe(TIMED_OUT);
      const drain = waitForSettlingUploads().then(() => {
        drained = true;
      });
      // One turn of the event loop: the store has settled, and an empty registry would have
      // resolved by now.
      await new Promise((res) => setImmediate(res));
      expect(drained, "shutdown's settling wait waits for the cancellation's outcome").toBe(false);
      releaseCancel();
      expect(await within(3_000, drain), "and ends once the cancellation is done").not.toBe(TIMED_OUT);
      // The pool may close now: the lost row is already written.
      expect((await builds(item.id)).map((b) => [b.detail.result, b.detail.stage ?? null])).toEqual([
        ["failed", "cancelled"],
        ["lost", null],
      ]);
    } finally {
      releasePut();
      releaseCancel();
    }
    const [left] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM blob_uploads WHERE org_id = ${w.orgId}`;
    expect(left?.n, "the reservation is released").toBe(0);
    expect((await rows(version.id))[0]).toMatchObject({ status: "failed", blob_sha256: null });
  });
});

describe("recordItemGet's last statements (review of the fix round of 2026-11-27)", () => {
  /** Holds every audit insert of the test database at a table lock until `unlock()`. */
  async function lockAuditTable() {
    const holder = postgres(t.handle.directUrl, { max: 1, onnotice: () => {} });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let unlock = () => {};
    const unlocked = new Promise<void>((r) => {
      unlock = r;
    });
    const holding = holder.begin(async (tx) => {
      await tx`LOCK TABLE audit_events IN EXCLUSIVE MODE`;
      locked();
      await unlocked;
    });
    holding.catch(() => {});
    expect(await within(5_000, isLocked), "the audit table is locked").not.toBe(TIMED_OUT);
    return {
      unlock,
      async end() {
        unlock();
        await holding.catch(() => {});
        await holder.end({ timeout: 5 });
      },
    };
  }

  /** Polls a condition on the database, bounded: the assertion names what never happened. */
  async function until(what: string, cond: () => Promise<boolean>) {
    const deadline = Date.now() + 10_000;
    while (!(await cond())) {
      expect(Date.now() < deadline, what).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** A backend of this test database waits for a lock on a relation (the audit insert). */
  const insertWaits = async () => {
    const [row] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND l.locktype = 'relation' AND a.datname = current_database()`;
    return (row?.n ?? 0) > 0;
  };

  async function readyForAgent(name: string) {
    const { w, deps, item } = await setup(["alice"]);
    const created = await createAgentToken(t.db, w.alice, { name, scopes: ["read"], kind: "delegated" });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("no agent");
    const r = ready(await getOrBuildRendition(deps, agent, item.id, null, options(new FakeProducer(name))));
    const receipts = async () =>
      t.handle.sql<{ action: string; outcome: string; reason: string | null }[]>`
        SELECT action, outcome, reason FROM audit_events
        WHERE item_id = ${item.id} AND action IN ('item.get', 'item.open') ORDER BY at, id`;
    return { deps, item, agent, tokenId: created.tokenId, r, receipts };
  }

  it("review 1: a token that expires while get's receipts wait gets not-found, and no allowed row", async () => {
    const { deps, item, agent, tokenId, r, receipts } = await readyForAgent("fake_review1_expiry");
    // The token's row is held FOR SHARE by the get's decision, so it cannot be expired by an
    // update while the receipts wait: its expiry is set just ahead, and the database clock is
    // waited on (a condition, not a sleep) until it has passed, while the receipts are held.
    const [exp] = await t.handle.sql<{ at: string }[]>`
      UPDATE agent_tokens SET expires_at = clock_timestamp() + interval '3 seconds' WHERE id = ${tokenId}
      RETURNING expires_at::text AS at`;
    const expiresAt = exp?.at;
    if (!expiresAt) throw new Error("the token's expiry was not set");
    const lock = await lockAuditTable();
    try {
      const got = recordItemGet(deps, agent, item.id, { rendition: { result: r, detail: {} } });
      const outcome = got.then(
        () => "answered",
        (err: unknown) => (err instanceof NotFoundError ? "not_found" : String(err)),
      );
      // Waiting at the insert means the decision passed: the token was live then.
      await until("the get's first receipt waits at the audit table", insertWaits);
      await until("the token's expiry has passed by the database clock", async () => {
        const [c] = await t.handle.sql<
          { past: boolean }[]
        >`SELECT clock_timestamp() > ${expiresAt}::timestamptz AS past`;
        return c?.past === true;
      });
      lock.unlock();
      expect(await within(5_000, outcome), "a token that expired while the receipts waited").toBe(
        "not_found",
      );
    } finally {
      await lock.end();
    }
    expect((await receipts()).map((x) => [x.action, x.outcome, x.reason])).toEqual([
      ["item.get", "denied", "token_expired"],
    ]);
  });

  it("review 4: a caller who goes away while get's receipts wait is not recorded as having read", async () => {
    const { deps, item, agent, r, receipts } = await readyForAgent("fake_review4_signal");
    const controller = new AbortController();
    const lock = await lockAuditTable();
    try {
      const got = recordItemGet(deps, agent, item.id, {
        rendition: { result: r, detail: {} },
        signal: controller.signal,
      });
      const outcome = got.then(
        () => "answered",
        (err: unknown) => (err as Error).message,
      );
      await until("the get's first receipt waits at the audit table", insertWaits);
      controller.abort();
      lock.unlock();
      expect(await within(5_000, outcome), "the receipts of an answer nobody received").toBe(
        "the request was closed before the answer",
      );
    } finally {
      await lock.end();
    }
    expect(await receipts(), "no allowed row").toEqual([]);
  });
});

describe("N19: readCachedRendition & batched hasCover on searchItemsPage", () => {
  const COVER_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

  class FakeCoverProducer implements RenditionProducer {
    readonly producer = "fake_cover";
    readonly producerVersion = "1";
    calls = 0;
    supports(_itemKind: string, kind: string): boolean {
      return kind === "cover";
    }
    async produce(): Promise<RenditionOutput> {
      this.calls += 1;
      return { bytes: COVER_PNG, mediaType: "image/png" };
    }
  }

  it("returns missing without creating rows or calling producers, serves ready covers, enforces access, and tracks hasCover", async () => {
    const { w, deps, item, version } = await setup(["alice", "bob"]);

    // Unauthorized caller gets NotFoundError and writes denied item.get.
    await expect(readCachedRendition(deps, w.bob, item.id, null, { kind: "cover" })).rejects.toBeInstanceOf(
      NotFoundError,
    );

    // Uncached: returns missing and inserts ZERO rows into renditions.
    const miss = await readCachedRendition(deps, w.alice, item.id, null, { kind: "cover" });
    expect(miss).toEqual({
      status: "missing",
      itemId: item.id,
      versionId: version.id,
      kind: "cover",
    });
    expect(await rows(version.id)).toEqual([]);

    // searchItemsPage reports hasCover: false before any ready cover exists.
    const pageBefore = await searchItemsPage(deps, w.alice);
    expect(pageBefore.entries.find((e) => e.id === item.id)?.hasCover).toBe(false);

    // Pending or failed rows are ignored by readCachedRendition and hasCover.
    const pendingId = newId("rendition");
    await t.handle.sql`
      INSERT INTO renditions (id, org_id, version_id, kind, producer, producer_version, status)
      VALUES (${pendingId}::uuid, ${item.orgId}::uuid, ${version.id}::uuid, 'cover', 'other', '1', 'pending')`;
    expect(await readCachedRendition(deps, w.alice, item.id, null, { kind: "cover" })).toMatchObject({
      status: "missing",
    });
    expect((await searchItemsPage(deps, w.alice)).entries.find((e) => e.id === item.id)?.hasCover).toBe(
      false,
    );

    // Build a real cover via getOrBuildRendition.
    const coverProducer = new FakeCoverProducer();
    const built = await getOrBuildRendition(deps, w.alice, item.id, version.id, {
      producer: coverProducer,
      kind: "cover",
      dataClasses: ["working"],
      log: () => {},
    });
    expect(built.status).toBe("ready");
    expect(coverProducer.calls).toBe(1);

    // readCachedRendition returns ready bytes directly from DB + blob store.
    const hit = await readCachedRendition(deps, w.alice, item.id, version.id, { kind: "cover" });
    expect(hit.status).toBe("ready");
    if (hit.status === "ready") {
      expect(hit.bytes).toEqual(COVER_PNG);
      expect(hit.mediaType).toBe("image/png");
      expect(hit.built).toBe(false);
    }

    // searchItemsPage now reports hasCover: true for the current version.
    const pageReady = await searchItemsPage(deps, w.alice);
    expect(pageReady.entries.find((e) => e.id === item.id)?.hasCover).toBe(true);

    // Adding a new version without a cover resets hasCover on the current version to false.
    const v2 = await addVersion(deps, w.alice, item.id, {
      bytes: bytes("<p>v2</p>"),
      mediaType: "text/html",
    });
    const pageV2 = await searchItemsPage(deps, w.alice);
    expect(pageV2.entries.find((e) => e.id === item.id)?.hasCover).toBe(false);
    expect(await readCachedRendition(deps, w.alice, item.id, v2.id, { kind: "cover" })).toMatchObject({
      status: "missing",
      versionId: v2.id,
    });
  });

  it("requireInteractiveHtml rechecks owner interactive opt-in right before external producer dispatch (C10)", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const blobs = new HookedBlobs();
    const deps: CoreDeps = { db: t.db, blobs };
    const { item, version } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Confidential interactive HTML",
      bytes: bytes("<h1>Secret</h1><script>x()</script>"),
      mediaType: "text/html",
      dataClass: "confidential",
    });
    // Owner opts in, then turns interactive mode back off during blob read before dispatch.
    await setHtmlInteractive(deps, w.alice, item.id, true);
    blobs.beforeGet = async () => {
      blobs.beforeGet = null;
      await setHtmlInteractive(deps, w.alice, item.id, false);
    };
    const producer: RenditionProducer = {
      producer: "fake_external_cover",
      producerVersion: "1",
      external: true,
      supports: (_itemKind, kind) => kind === "cover",
      async produce(): Promise<RenditionOutput> {
        called += 1;
        return { bytes: COVER_PNG, mediaType: "image/png" };
      },
    };
    let called = 0;
    const res = await getOrBuildRendition(deps, w.alice, item.id, version.id, {
      producer,
      kind: "cover",
      dataClasses: ["working", "confidential"],
      requireInteractiveHtml: true,
      log: () => {},
    });
    expect(res.status).toBe("not_allowed");
    expect(called).toBe(0);
  });
});
