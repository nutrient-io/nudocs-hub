// Comparing two PDF versions by annotation state, against a fake DWS: a
// saved version against the agent upload it started from, matching by name across the export
// and upload round trip, form values, a version with no recorded state, access and audit.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  addVersion,
  COMPARE_TEXT_LIMIT,
  type CoreDeps,
  compareVersions,
  createAgentToken,
  DwsViewerClient,
  deleteItem,
  diffAnnotationStates,
  discardWorkingCopy,
  listItemAuditEvents,
  NotFoundError,
  openViewerDocument,
  openWorkingCopy,
  publishItem,
  RECORDED_STATE_MAX_BYTES,
  recordAnnotationState,
  removeGrant,
  resolveAgentToken,
  revokeAgentToken,
  saveWorkingCopy,
  setGrant,
  type UserPrincipal,
  type WorkingCopyStore,
} from "../src/index.js";
import { annotatedPdf, type FakeDws, startFakeDws } from "./fake-dws.js";
import { bytes, interceptQueries, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();
const fakes: FakeDws[] = [];
afterAll(async () => {
  await Promise.all(fakes.map((f) => f.stop()));
});
const silent = () => {};

async function env() {
  const fake = await startFakeDws();
  fakes.push(fake);
  const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
  const store: WorkingCopyStore = {
    provider: `cmp${randomBytes(4).toString("hex")}`,
    upload: (b, m) => client.upload(b, m),
    delete: (id) => client.delete(id),
    list: () => client.list(),
    exportPdf: (id) => client.exportPdf(id),
    instantJson: (id) => client.instantJson(id),
  };
  const deps: CoreDeps = { ...memoryDeps(t.db), viewerStore: store };
  let lastDoc = "";
  const edit = (who: UserPrincipal, itemId: string) =>
    openWorkingCopy(deps, who, itemId, {
      store,
      maxDocuments: 100,
      sessionTtlMs: 3_600_000,
      dataClasses: ["working", "confidential"],
      log: silent,
      session: async (id) => {
        lastDoc = id;
        return id;
      },
    });
  const save = (who: UserPrincipal, itemId: string, workingCopyId: string) =>
    saveWorkingCopy(deps, who, itemId, { workingCopyId }, { store, log: silent });
  const view = (who: UserPrincipal, itemId: string, versionId: string) =>
    openViewerDocument(deps, who, itemId, versionId, {
      store,
      maxDocuments: 100,
      protectOpenedWithinMs: 0,
      dataClasses: ["working", "confidential"],
      log: silent,
      session: async (id) => id,
    });
  return { fake, store, deps, edit, save, view, doc: () => lastDoc };
}

/**
 * Opens markup with the new copy's first Instant JSON read failing, so its base version gets no
 * recorded state: as for a working copy made before states were recorded (0014).
 */
async function editUnrecorded(e: Awaited<ReturnType<typeof env>>, who: UserPrincipal, itemId: string) {
  e.fake.failNext("instant_json", { status: 503 });
  return e.edit(who, itemId);
}

const publishPdf = (deps: CoreDeps, who: UserPrincipal, title: string) =>
  publishItem(deps, who, {
    kind: "pdf",
    title,
    bytes: bytes(`%PDF-1.7\n% ${title}\n%%EOF\n`),
    mediaType: "application/pdf",
  });

describe("comparing two PDF versions", () => {
  it("lists marks added, removed and changed, matched by name, and changed form values", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "vic"]);
    const { item } = await publishPdf(e.deps, w.alice, "compare");
    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "keep", type: "pspdfkit/ink", pageIndex: 0, creatorName: "alice" });
    e.fake.annotate(e.doc(), {
      name: "note",
      type: "pspdfkit/text",
      pageIndex: 1,
      text: { format: "plain", value: "first" },
    });
    e.fake.annotate(e.doc(), { name: "gone", type: "pspdfkit/ink", pageIndex: 0 });
    e.fake.setFormValue(e.doc(), "approved", "no");
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    e.fake.changeAnnotation(e.doc(), "note", { text: { format: "plain", value: "second" } });
    e.fake.removeAnnotation(e.doc(), "gone");
    e.fake.annotate(e.doc(), { name: "new", type: "pspdfkit/ink", pageIndex: 1, creatorName: "alice" });
    e.fake.setFormValue(e.doc(), "approved", "yes");
    const v3 = await e.save(w.alice, item.id, opened.workingCopy.id);

    const c = await compareVersions(e.deps, w.alice, item.id, v2.version.id, v3.version.id, {
      store: e.store,
    });
    expect(c).toMatchObject({
      comparable: true,
      from: { number: 2, source: "saved" },
      to: { number: 3, source: "saved" },
      unchanged: 1,
    });
    expect(c.added.map((a) => [a.name, a.pageIndex, a.creatorName])).toEqual([["new", 1, "alice"]]);
    expect(c.removed.map((a) => a.name)).toEqual(["gone"]);
    expect(c.changed.map((a) => [a.name, a.text, a.fields])).toEqual([["note", "second", ["text"]]]);
    expect(c.formFields).toEqual([{ name: "approved", from: "no", to: "yes" }]);

    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    const row = audit.entries.find((x) => x.action === "version.compare");
    expect(row?.detail).toMatchObject({ added: 1, removed: 1, changed: 1, formFields: 1 });
    expect(JSON.stringify(row?.detail)).not.toContain("second");
  });

  it("reads an agent upload's state from its cached copy at DWS, or says it was never recorded, and uploads nothing", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "first");
    const v2 = await addVersion(e.deps, w.alice, item.id, {
      bytes: bytes("%PDF-1.7\n% second\n%%EOF\n"),
      mediaType: "application/pdf",
    });
    const uploads = e.fake.uploads;

    const unrecorded = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.id, { store: e.store });
    expect(unrecorded).toMatchObject({
      comparable: false,
      from: { source: "not_recorded" },
      to: { source: "not_recorded" },
      added: [],
    });
    expect(e.fake.uploads).toBe(uploads);

    await e.view(w.alice, item.id, v1.id);
    const doc = await e.view(w.alice, item.id, v2.id);
    e.fake.annotate(doc.result, { name: "mark" });
    const viaCopy = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.id, { store: e.store });
    expect(viaCopy).toMatchObject({
      comparable: true,
      from: { source: "viewer_copy" },
      to: { source: "viewer_copy" },
    });
    expect(viaCopy.added.map((a) => a.name)).toEqual(["mark"]);
    expect(e.fake.uploads).toBe(uploads + 2);
  });

  it("says a cached copy that could not be read is unavailable, not unrecorded, and audits it", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "outage");
    await e.view(w.alice, item.id, v1.id);
    const opened = await editUnrecorded(e, w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "mark" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);

    e.fake.failNext("instant_json", { status: 503 });
    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(c).toMatchObject({
      comparable: false,
      from: { source: "unavailable" },
      to: { source: "saved" },
      added: [],
    });
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "version.compare")?.detail).toMatchObject({
      fromSource: "unavailable",
    });

    // The outage is over: the same comparison works.
    const again = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(again).toMatchObject({ comparable: true, from: { source: "viewer_copy" } });
  });

  it("says unavailable, not a comparison, when DWS answers 200 with something that is not Instant JSON", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "malformed");
    await e.view(w.alice, item.id, v1.id);
    const opened = await editUnrecorded(e, w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "mark" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);

    e.fake.failNext("instant_json", { status: 200, body: { error: "backend unavailable" } });
    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(c).toMatchObject({ comparable: false, from: { source: "unavailable" }, added: [] });
    e.fake.failNext("instant_json", {
      status: 200,
      body: { format: "https://pspdfkit.com/instant-json/v1", annotations: { not: "a list" } },
    });
    const d = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(d).toMatchObject({ comparable: false, from: { source: "unavailable" } });
  });

  it("says unavailable when a cached copy is stored but the hub has no DWS client to read it", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "noclient");
    await e.view(w.alice, item.id, v1.id);
    const opened = await editUnrecorded(e, w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "mark" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id);
    expect(c).toMatchObject({ comparable: false, from: { source: "unavailable" }, to: { source: "saved" } });
  });

  it("gives nothing to a caller whose access ended while it ran: the standard not-found, a denied row, no allowed row (S7)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "access ends");
    const v2 = await addVersion(e.deps, w.alice, item.id, {
      bytes: bytes("%PDF-1.7\n% second\n%%EOF\n"),
      mediaType: "application/pdf",
    });
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    // Cached copies with no recorded state: the comparison reads them at the provider.
    await e.view(w.alice, item.id, v1.id);
    const doc = await e.view(w.alice, item.id, v2.id);
    e.fake.annotate(doc.result, { name: "secret mark" });

    /** The store, holding the first provider read until `during` has run. */
    const holding = (during: () => Promise<unknown>): WorkingCopyStore => {
      let first = true;
      return {
        ...e.store,
        async instantJson(id) {
          if (first) {
            first = false;
            await during();
          }
          return e.store.instantJson(id);
        },
      };
    };
    const allowedFor = async (userId: string) =>
      (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries.filter(
        (x) => x.action === "version.compare" && x.outcome === "allowed" && x.actorUserId === userId,
      );

    // Bob's grant is removed while his comparison is at the provider.
    await expect(
      compareVersions(e.deps, w.bob, item.id, v1.id, v2.id, {
        store: holding(() =>
          removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId }),
        ),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await allowedFor(w.bob.userId), "no allowed row for a caller whose access ended").toEqual([]);
    const denied = (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries.filter(
      (x) => x.action === "version.compare" && x.outcome === "denied" && x.actorUserId === w.bob.userId,
    );
    expect(denied.map((x) => x.reason)).toEqual(["no_access"]);

    // A token revoked while its comparison is at the provider: the same. Two new versions, with
    // cached copies and no recorded state (the comparison above recorded the first two).
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const v3 = await addVersion(e.deps, w.alice, item.id, {
      bytes: bytes("%PDF-1.7\n% third\n%%EOF\n"),
      mediaType: "application/pdf",
    });
    const v4 = await addVersion(e.deps, w.alice, item.id, {
      bytes: bytes("%PDF-1.7\n% fourth\n%%EOF\n"),
      mediaType: "application/pdf",
    });
    await e.view(w.alice, item.id, v3.id);
    await e.view(w.alice, item.id, v4.id);
    const created = await createAgentToken(t.db, w.bob, { name: "cmp", scopes: ["read"], kind: "delegated" });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("token did not resolve");
    await expect(
      compareVersions(e.deps, agent, item.id, v3.id, v4.id, {
        store: holding(() => revokeAgentToken(t.db, w.bob, created.tokenId)),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const after = (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries.filter(
      (x) => x.action === "version.compare" && x.actorAgentId === created.agentId,
    );
    expect(after.map((x) => [x.outcome, x.reason])).toEqual([["denied", "token_revoked"]]);

    // Access that did not change: the comparison answers, and its allowed row is written. (v3 and
    // v4: removing Bob's grant above also deleted the item's cached copies, D19.)
    const ok = await compareVersions(e.deps, w.bob, item.id, v3.id, v4.id, { store: e.store });
    expect(ok.comparable).toBe(true);
    expect((await allowedFor(w.bob.userId)).length).toBe(1);
  });

  it("decides access for its answer under the token's and the item's locks: a revocation or a sharing change waits for it (S7, round 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "final decision");
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const created = await createAgentToken(t.db, w.bob, {
      name: "cmp-final",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("token did not resolve");

    // Hold the comparison inside its final transaction, after it decided and before it commits.
    let reached: () => void = () => {};
    const atHook = new Promise<void>((r) => {
      reached = r;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const held: CoreDeps = {
      ...e.deps,
      hooks: {
        async beforeCommit(op) {
          if (op !== "version.compare") return;
          reached();
          await gate;
        },
      },
    };
    const comparing = compareVersions(held, agent, item.id, v1.id, v1.id, { store: e.store });
    comparing.catch(() => {});
    let bound: ReturnType<typeof setTimeout> | undefined;
    const got = await Promise.race([
      atHook.then(() => "hook" as const),
      new Promise<"timeout">((r) => {
        bound = setTimeout(() => r("timeout"), 10_000);
      }),
    ]);
    clearTimeout(bound);
    expect(got, "the comparison reached its final decision").toBe("hook");

    // A revocation and a grant removal now: both wait for the comparison's transaction.
    const revoking = revokeAgentToken(t.db, w.bob, created.tokenId);
    const removing = removeGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
    });
    let waiting = 0;
    for (let i = 0; i < 2000 && waiting < 2; i++) {
      const [n] = await t.handle.sql<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      waiting = n?.waiting ?? 0;
      if (waiting < 2) await new Promise((r) => setImmediate(r));
    }
    expect(
      waiting,
      "the revocation and the removal wait for the answer's transaction",
    ).toBeGreaterThanOrEqual(2);
    const [revokedYet] = await t.handle.sql<{ revoked: boolean }[]>`
      SELECT revoked_at IS NOT NULL AS revoked FROM agent_tokens WHERE id = ${created.tokenId}`;
    expect(revokedYet?.revoked, "the revocation has not committed while the answer is being decided").toBe(
      false,
    );
    release();
    // The answer was decided before them, so it stands, with its allowed row; then they land.
    expect((await comparing).itemId).toBe(item.id);
    await Promise.all([revoking, removing]);
    const rows = (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries.filter(
      (x) => x.action === "version.compare" && x.actorAgentId === created.agentId,
    );
    expect(rows.map((x) => x.outcome)).toEqual(["allowed"]);
    // And after them, the same caller is refused.
    await expect(
      compareVersions(e.deps, agent, item.id, v1.id, v1.id, { store: e.store }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a token that expires while the final decision waits for the item's lock is refused (S7, round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "expires while waiting");
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const created = await createAgentToken(t.db, w.bob, {
      name: "cmp-expiry",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, created.rawToken);
    if (!agent) throw new Error("token did not resolve");
    await t.handle.sql`UPDATE agent_tokens SET expires_at = clock_timestamp() + interval '1500 milliseconds'
      WHERE id = ${created.tokenId}`;
    // Another transaction holds the item's lock; the comparison's final decision waits behind it.
    let outcome: Promise<unknown> | undefined;
    await t.handle.sql.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT id FROM items WHERE id = ${item.id} FOR UPDATE`;
      outcome = compareVersions(e.deps, agent, item.id, v1.id, v1.id, { store: e.store }).then(
        () => "answered",
        (err: unknown) => err,
      );
      let blocked = 0;
      for (let i = 0; i < 2000 && blocked === 0; i++) {
        const [n] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
        blocked = n?.n ?? 0;
        if (blocked === 0) await new Promise((r) => setImmediate(r));
      }
      expect(blocked, "the comparison waits for the item's lock").toBeGreaterThan(0);
      // Hold the lock until the token has expired (a condition read from the database, not a sleep).
      for (let i = 0; i < 100_000; i++) {
        const [x] = await t.handle.sql<{ expired: boolean }[]>`
          SELECT expires_at <= clock_timestamp() AS expired FROM agent_tokens WHERE id = ${created.tokenId}`;
        if (x?.expired) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    });
    expect(await outcome, "an expired token gets nothing").toBeInstanceOf(NotFoundError);
    const rows = (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries.filter(
      (x) => x.action === "version.compare" && x.actorAgentId === created.agentId,
    );
    expect(rows.map((x) => [x.outcome, x.reason])).toEqual([["denied", "token_expired"]]);
  });

  it("decides access before a failed read of a saved state is raised: a caller who lost access gets the not-found and its denied row (R29)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "r29 saved state unreadable");
    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "r29-mark" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const outage = new Error("r29: the blob store is out");
    /** Deps whose blob reads run `during` (once) and then fail, as a purged blob or an outage would. */
    const failingReads = (during: () => Promise<unknown>): CoreDeps => {
      let first = true;
      const blobs = e.deps.blobs;
      return {
        ...e.deps,
        blobs: {
          put: (ns, b, m) => blobs.put(ns, b, m),
          has: (a) => blobs.has(a),
          delete: (a) => blobs.delete(a),
          async get() {
            if (first) {
              first = false;
              await during();
            }
            throw outage;
          },
        },
      };
    };
    /** The comparison's outcome, bounded so a hang fails on its own assertion. */
    const settle = async (p: Promise<unknown>) => {
      let bound: ReturnType<typeof setTimeout> | undefined;
      const got = await Promise.race([
        p.then(
          () => "answered" as const,
          (err: unknown) => err,
        ),
        new Promise<"timeout">((r) => {
          bound = setTimeout(() => r("timeout"), 10_000);
        }),
      ]);
      clearTimeout(bound);
      return got;
    };
    const rowsFor = async (userId: string) =>
      (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries
        .filter((x) => x.action === "version.compare" && x.actorUserId === userId)
        .map((x) => [x.outcome, x.reason]);

    // Bob's grant is removed while the saved state is being read, and the read fails.
    const refused = await settle(
      compareVersions(
        failingReads(() =>
          removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId }),
        ),
        w.bob,
        item.id,
        v1.id,
        v2.version.id,
        { store: e.store },
      ),
    );
    expect(
      refused,
      "a caller who lost access gets the standard not-found, not the read's error",
    ).toBeInstanceOf(NotFoundError);
    expect(await rowsFor(w.bob.userId), "and its denied row").toEqual([["denied", "no_access"]]);

    // A caller who still has access gets the read's error (a 500), and no row, as before.
    const failed = await settle(
      compareVersions(
        failingReads(async () => {}),
        w.alice,
        item.id,
        v1.id,
        v2.version.id,
        { store: e.store },
      ),
    );
    expect(failed, "a caller with access gets the read's error").toBe(outage);
    expect(await rowsFor(w.alice.userId), "no version.compare row for the failed read").toEqual([]);
  });

  it("decides access as soon as a saved state's read fails, without waiting for the other version's provider read (R29, review 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "r29 failed read does not wait");
    // v1: a cached copy and no recorded state, so its load is a provider read. v2: a saved state.
    await e.view(w.alice, item.id, v1.id);
    const opened = await editUnrecorded(e, w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "r29-wait-mark" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });

    // The provider read is held at a gate; the test knows when it has started.
    let readStarted: () => void = () => {};
    const started = new Promise<void>((r) => {
      readStarted = r;
    });
    let releaseRead: () => void = () => {};
    const gate = new Promise<void>((r) => {
      releaseRead = r;
    });
    let heldRead: Promise<unknown> = Promise.resolve();
    const heldStore: WorkingCopyStore = {
      ...e.store,
      instantJson(id) {
        readStarted();
        const p = gate.then(() => e.store.instantJson(id));
        heldRead = p.catch(() => {});
        return p;
      },
    };
    // The saved state's read waits until the provider read has started, removes Bob's grant, fails.
    const blobs = e.deps.blobs;
    const failing: CoreDeps = {
      ...e.deps,
      blobs: {
        put: (ns, b, m) => blobs.put(ns, b, m),
        has: (a) => blobs.has(a),
        delete: (a) => blobs.delete(a),
        async get() {
          await started;
          await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
          throw new Error("r29: the saved state's blob is gone");
        },
      },
    };
    let bound: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        compareVersions(failing, w.bob, item.id, v1.id, v2.version.id, { store: heldStore }).then(
          () => "answered" as const,
          (err: unknown) => err,
        ),
        new Promise<"still waiting">((r) => {
          bound = setTimeout(() => r("still waiting"), 5_000);
        }),
      ]);
      expect(
        outcome,
        "the comparison answers the not-found while the other version's provider read is still held",
      ).toBeInstanceOf(NotFoundError);
      const denied = (await listItemAuditEvents(e.deps, w.alice, item.id, { limit: 100 })).entries
        .filter((x) => x.action === "version.compare" && x.actorUserId === w.bob.userId)
        .map((x) => [x.outcome, x.reason]);
      expect(denied, "its denied row is written while the read is held").toEqual([["denied", "no_access"]]);
    } finally {
      clearTimeout(bound);
      releaseRead();
      await heldRead;
    }
  });

  it("requires access (the standard not-found, audited) and versions of the same PDF item", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "mallory"]);
    const { item, version } = await publishPdf(e.deps, w.alice, "closed");
    const other = await publishPdf(e.deps, w.alice, "other");
    await expect(
      compareVersions(e.deps, w.mallory, item.id, version.id, version.id, { store: e.store }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      compareVersions(e.deps, w.alice, item.id, version.id, other.version.id, { store: e.store }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "version.compare")).toMatchObject({ outcome: "denied" });
  });

  it("ignores what a round trip changes (ids, an empty customData, timestamps)", () => {
    const a = {
      annotations: [
        { id: "A", name: "n", type: "pspdfkit/ink", customData: {}, updatedAt: "x", lineWidth: 4 },
      ],
      formFieldValues: new Map(),
    };
    const b = {
      annotations: [{ id: "B", name: "n", type: "pspdfkit/ink", updatedAt: "y", lineWidth: 4 }],
      formFieldValues: new Map(),
    };
    expect(diffAnnotationStates(a, b)).toMatchObject({ added: [], removed: [], changed: [], unchanged: 1 });
  });

  it("counts every mark with neither a name nor an id, and matches identical ones", () => {
    const unnamed = (x: number) => ({ type: "pspdfkit/ink", pageIndex: 0, lineWidth: x });
    const none = { annotations: [], formFieldValues: new Map() };
    const three = { annotations: [unnamed(1), unnamed(1), unnamed(2)], formFieldValues: new Map() };
    expect(diffAnnotationStates(none, three).added).toHaveLength(3);
    expect(diffAnnotationStates(three, none).removed).toHaveLength(3);
    // The same three after a round trip that gives them new timestamps: nothing changed.
    const later = {
      annotations: three.annotations.map((a) => ({ ...a, updatedAt: "later" })),
      formFieldValues: new Map(),
    };
    expect(diffAnnotationStates(three, later)).toMatchObject({ added: [], removed: [], unchanged: 3 });
    // One of the two identical marks erased: one removed, two the same.
    const two = { annotations: [unnamed(1), unnamed(2)], formFieldValues: new Map() };
    expect(diffAnnotationStates(three, two)).toMatchObject({ added: [], unchanged: 2 });
    expect(diffAnnotationStates(three, two).removed).toHaveLength(1);
  });

  it("never lets a literal name like review#1 stand in for the second mark named review", () => {
    const mark = (name: string, lineWidth: number) => ({
      name,
      type: "pspdfkit/ink",
      pageIndex: 0,
      lineWidth,
    });
    const none = { annotations: [], formFieldValues: new Map() };
    const three = {
      annotations: [mark("review", 1), mark("review", 2), mark("review#1", 3)],
      formFieldValues: new Map(),
    };
    expect(diffAnnotationStates(none, three)).toMatchObject({ omitted: 0 });
    expect(diffAnnotationStates(none, three).added).toHaveLength(3);
  });

  it("removes the erased one of two marks with the same name and leaves its namesake unchanged", () => {
    const a = { name: "dup", type: "pspdfkit/note", pageIndex: 0, text: "A" };
    const b = { name: "dup", type: "pspdfkit/note", pageIndex: 1, text: "B" };
    const d = diffAnnotationStates(
      { annotations: [a, b], formFieldValues: new Map() },
      { annotations: [b], formFieldValues: new Map() },
    );
    expect(d).toMatchObject({ added: [], changed: [], unchanged: 1 });
    expect(d.removed.map((r) => [r.pageIndex, r.text])).toEqual([[0, "A"]]);
  });

  it("lists a named mark deleted and an identical one added under another name as removed and added", () => {
    const mark = (name: string) => ({ name, type: "pspdfkit/note", pageIndex: 0, text: "same" });
    const d = diffAnnotationStates(
      { annotations: [mark("A")], formFieldValues: new Map() },
      { annotations: [mark("B")], formFieldValues: new Map() },
    );
    expect(d).toMatchObject({ unchanged: 0, matchedByContent: 0 });
    expect(d.removed.map((r) => r.name)).toEqual(["A"]);
    expect(d.added.map((r) => r.name)).toEqual(["B"]);
    // An unnamed mark read from two uploads (no name, a new id each time) is matched by content.
    const unnamed = (id: string) => ({ id, name: null, type: "pspdfkit/note", pageIndex: 0, text: "same" });
    const u = diffAnnotationStates(
      { annotations: [unnamed("ID1")], formFieldValues: new Map() },
      { annotations: [unnamed("ID2")], formFieldValues: new Map() },
    );
    expect(u).toMatchObject({ added: [], removed: [], unchanged: 1, matchedByContent: 1 });
  });

  it("does not let the order of nested properties change a mark or a form value", () => {
    const d = diffAnnotationStates(
      {
        annotations: [{ type: "pspdfkit/text", pageIndex: 0, text: { format: "plain", value: "same" } }],
        formFieldValues: new Map<string, unknown>([["pick", { a: 1, b: 2 }]]),
      },
      {
        annotations: [{ type: "pspdfkit/text", pageIndex: 0, text: { value: "same", format: "plain" } }],
        formFieldValues: new Map<string, unknown>([["pick", { b: 2, a: 1 }]]),
      },
    );
    expect(d).toMatchObject({ added: [], removed: [], changed: [], unchanged: 1, formFields: [] });
  });

  const long = (ch: string) => ch.repeat(COMPARE_TEXT_LIMIT + 50);
  const short = (ch: string) => ch.repeat(COMPARE_TEXT_LIMIT);

  it("cuts a mark's name, type, author and text", () => {
    const mark = { name: long("n"), type: long("t"), creatorName: long("c"), text: { value: long("x") } };
    const [a] = diffAnnotationStates(
      { annotations: [], formFieldValues: new Map() },
      { annotations: [mark], formFieldValues: new Map() },
    ).added;
    expect([a?.name, a?.type, a?.creatorName, a?.text]).toEqual([
      short("n"),
      short("t"),
      short("c"),
      short("x"),
    ]);
  });

  it("cuts changed field names, form field names and form values, and compares the values in full", () => {
    const from = {
      annotations: [{ name: "same", type: "pspdfkit/ink", [long("f")]: 1 }],
      formFieldValues: new Map<string, unknown>([
        [long("k"), `${long("v")}1`],
        ["choices", ["a"]],
      ]),
    };
    const to = {
      annotations: [{ name: "same", type: "pspdfkit/ink", [long("f")]: 2 }],
      formFieldValues: new Map<string, unknown>([
        // Differs from `from` only past the limit: still listed as changed.
        [long("k"), `${long("v")}2`],
        ["choices", { picked: long("p") }],
      ]),
    };
    const d = diffAnnotationStates(from, to);
    expect(d.changed.map((c) => c.fields)).toEqual([[short("f")]]);
    expect(d.formFields).toEqual([
      { name: "choices", from: '["a"]', to: `{"picked":"${long("p")}`.slice(0, COMPARE_TEXT_LIMIT) },
      { name: short("k"), from: short("v"), to: short("v") },
    ]);
  });
});

// A version's state recorded once (version_annotation_states, 0014), so a comparison stops
// depending on the cached copy at DWS, and an annotated upload whose marks have no stored name
// (no /NM) compares mark by mark with its first markup save. The fake names such marks anew on
// every upload, as live DWS did on 2026-11-26.
describe("recorded annotation states", () => {
  const unnamedMarks = [
    { type: "pspdfkit/ink", pageIndex: 0, creatorName: "agent", lineWidth: 3 },
    { type: "pspdfkit/text", pageIndex: 1, text: { format: "plain" as const, value: "hello" } },
  ];
  const publishAnnotated = (deps: CoreDeps, who: UserPrincipal, title: string) =>
    publishItem(deps, who, {
      kind: "pdf",
      title,
      bytes: new Uint8Array(annotatedPdf(`%PDF-1.7\n% ${title}\n%%EOF\n`, unnamedMarks)),
      mediaType: "application/pdf",
    });
  const stateRows = (versionId: string) =>
    t.handle
      .sql`SELECT source, sha256, working_copy_id FROM version_annotation_states WHERE version_id = ${versionId}
                 ORDER BY recorded_at`;
  const dwsReads = (fake: FakeDws) =>
    fake.count("instant_json") + fake.count("export") + fake.count("upload");

  it("compares an annotated upload with its first markup save mark by mark, from the working copy's read, and then without DWS", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "unnamed");
    // Opened in the viewer first: its cached copy is one upload, the working copy another, and
    // the two name the marks differently.
    const viewed = await e.view(w.alice, item.id, v1.id);
    const opened = await e.edit(w.alice, item.id);
    // Live DWS (2026-11-26): no name on either upload, and a different id on each.
    const cached = e.fake.doc(viewed.result).annotations;
    const copy = e.fake.doc(e.doc()).annotations;
    expect(cached.map((a) => a.name)).toEqual([null, null]);
    expect(copy.map((a) => a.name)).toEqual([null, null]);
    expect(copy.filter((a) => cached.some((b) => b.id === a.id))).toEqual([]);
    e.fake.annotate(e.doc(), { name: "added", type: "pspdfkit/ink", pageIndex: 0, creatorName: "alice" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);

    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(c).toMatchObject({
      comparable: true,
      from: { number: 1, source: "working_copy" },
      to: { number: 2, source: "saved" },
      removed: [],
      changed: [],
      unchanged: 2,
      matchedByContent: 0,
    });
    expect(c.added.map((a) => a.name)).toEqual(["added"]);
    expect((await stateRows(v1.id)).map((r) => r.source)).toEqual(["working_copy"]);

    // The cached copy is gone at DWS (evicted, or the plan's limit): nothing changes, and no
    // comparison asks DWS for anything.
    e.fake.documents.delete(viewed.result);
    const before = dwsReads(e.fake);
    const again = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(again).toMatchObject({ comparable: true, from: { source: "working_copy" }, removed: [] });
    expect(again.added.map((a) => a.name)).toEqual(["added"]);
    expect(dwsReads(e.fake)).toBe(before);
  });

  it("counts the newest working copy made from a version, whose upload a save names its marks after", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "twice");
    const first = await e.edit(w.alice, item.id);
    const firstIds = e.fake.doc(e.doc()).annotations.map((a) => a.id);
    await discardWorkingCopy(e.deps, w.alice, item.id, first.workingCopy.id, { store: e.store });
    const second = await e.edit(w.alice, item.id);
    expect(e.fake.doc(e.doc()).annotations.map((a) => a.id)).not.toEqual(firstIds);
    e.fake.annotate(e.doc(), { name: "added" });
    const v2 = await e.save(w.alice, item.id, second.workingCopy.id);

    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(c).toMatchObject({
      comparable: true,
      from: { source: "working_copy" },
      removed: [],
      matchedByContent: 0,
    });
    expect(c.added.map((a) => a.name)).toEqual(["added"]);
    // One row per version and source: the second working copy's state replaced the first's.
    expect((await stateRows(v1.id)).map((r) => r.working_copy_id)).toEqual([second.workingCopy.id]);
  });

  it("records a cached copy's state on the first comparison and reads DWS no more; a working copy's state then wins", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "viewer-first");
    const viewed = await e.view(w.alice, item.id, v1.id);
    const first = await compareVersions(e.deps, w.alice, item.id, v1.id, v1.id, { store: e.store });
    expect(first).toMatchObject({ comparable: true, from: { source: "viewer_copy" }, unchanged: 2 });
    expect((await stateRows(v1.id)).map((r) => r.source)).toEqual(["viewer_copy"]);

    e.fake.documents.delete(viewed.result);
    const reads = e.fake.count("instant_json");
    const second = await compareVersions(e.deps, w.alice, item.id, v1.id, v1.id, { store: e.store });
    expect(second).toMatchObject({ comparable: true, from: { source: "viewer_copy" }, unchanged: 2 });
    expect(e.fake.count("instant_json")).toBe(reads);

    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "added" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(c).toMatchObject({
      from: { source: "working_copy" },
      removed: [],
      matchedByContent: 0,
      unchanged: 2,
    });
  });

  it("says so when unnamed marks read from two uploads are matched by content", async () => {
    // v1's state came from its cached copy, and the working copy the save came from recorded
    // none (made before 0014, or its first read failed): two uploads, so the unnamed marks' ids differ.
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "by-content");
    await e.view(w.alice, item.id, v1.id);
    const opened = await editUnrecorded(e, w.alice, item.id);
    const [ink] = e.fake.doc(e.doc()).annotations;
    e.fake.changeAnnotation(e.doc(), ink?.id as string, { lineWidth: 9 });
    e.fake.annotate(e.doc(), { name: "added" });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);

    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v2.version.id, { store: e.store });
    expect(c).toMatchObject({
      comparable: true,
      from: { source: "viewer_copy" },
      to: { source: "saved" },
      matchedByContent: 1,
      unchanged: 1,
      changed: [],
    });
    // The unnamed mark that was also changed cannot be matched: removed and added (listed by id).
    expect(c.removed.map((a) => a.type)).toEqual(["pspdfkit/ink"]);
    expect(c.added.map((a) => a.name).sort()).toEqual(["added", ink?.id].sort());
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "version.compare")?.detail).toMatchObject({
      matchedByContent: 1,
    });
  });

  it("removes an item's recorded states when the item is deleted", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "deleted");
    await e.edit(w.alice, item.id);
    expect(await stateRows(v1.id)).toHaveLength(1);
    await deleteItem(e.deps, w.alice, item.id);
    expect(await stateRows(v1.id)).toHaveLength(0);
  });

  it("deletes the states of an item that code from before 0014 deleted, with its tombstone", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "old-delete");
    await e.edit(w.alice, item.id);
    // Another item's state, recorded before the tombstone: the trigger must leave it.
    const live = await publishAnnotated(e.deps, w.alice, "old-delete-live");
    await e.edit(w.alice, live.item.id);
    expect(await stateRows(v1.id)).toHaveLength(1);
    expect(await stateRows(live.version.id)).toHaveLength(1);
    // What deleteItem did before 0014: the item tombstoned, nothing else.
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${item.id}`;

    expect(await stateRows(v1.id)).toHaveLength(0);
    expect(await stateRows(live.version.id)).toHaveLength(1);
  });

  it("records a state over the size limit nowhere, and the editor still opens", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "too-large");
    const huge = new TextEncoder().encode(
      JSON.stringify({
        format: "https://pspdfkit.com/instant-json/v1",
        annotations: [
          { type: "pspdfkit/ink", pageIndex: 0, name: "big", note: "x".repeat(RECORDED_STATE_MAX_BYTES) },
        ],
      }),
    );
    const lines: string[] = [];
    const store: WorkingCopyStore = { ...e.store, instantJson: async () => huge };
    const opened = await openWorkingCopy({ ...e.deps, viewerStore: store }, w.alice, item.id, {
      store,
      maxDocuments: 100,
      sessionTtlMs: 3_600_000,
      dataClasses: ["working", "confidential"],
      log: (l) => lines.push(l),
      session: async (id) => id,
    });
    expect(opened.created).toBe(true);
    expect(await stateRows(v1.id)).toHaveLength(0);
    expect(lines.some((l) => l.includes("not recorded (too_large)"))).toBe(true);
  });

  it("records no state from a 200 answer that is not an Instant JSON document", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "error-200");
    const viewed = await e.view(w.alice, item.id, v1.id);
    e.fake.failNext("instant_json", { status: 200, body: { error: "backend unavailable" } });
    const opened = await e.edit(w.alice, item.id);
    expect(opened.created).toBe(true);
    expect(await stateRows(v1.id)).toHaveLength(0);
    // The comparison is not misled by an empty "state": it reads the healthy cached copy.
    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v1.id, { store: e.store });
    expect(c).toMatchObject({ comparable: true, from: { source: "viewer_copy" }, unchanged: 2 });
    expect(e.fake.doc(viewed.result)).toBeDefined();
    expect(
      await recordAnnotationState(e.deps, {
        itemId: item.id,
        versionId: v1.id,
        source: "viewer_copy",
        bytes: new TextEncoder().encode('{"error":"x"}'),
      }),
    ).toBe("not_instant_json");
    // A format that only mentions Instant JSON, or entries the hub would have to drop: not a state.
    for (const body of [
      '{"format":"not-instant-json","error":"backend unavailable"}',
      '{"format":"https://pspdfkit.com/instant-json/v1","annotations":[null,42]}',
      '{"format":"https://pspdfkit.com/instant-json/v1","formFieldValues":[{"value":1}]}',
    ]) {
      expect(
        await recordAnnotationState(e.deps, {
          itemId: item.id,
          versionId: v1.id,
          source: "viewer_copy",
          bytes: new TextEncoder().encode(body),
        }),
      ).toBe("not_instant_json");
    }
    // Only the healthy cached copy's state, recorded by the comparison above.
    expect((await stateRows(v1.id)).map((r) => r.source)).toEqual(["viewer_copy"]);
  });

  it("does not let a create that lost its lease become the baseline", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "takeover");
    // Create A reads its copy's Instant JSON only after its lease ran out and B took the row over.
    let reached = () => {};
    const paused = new Promise<void>((r) => {
      reached = r;
    });
    let resume = () => {};
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    const slow: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        reached();
        await gate;
        return json;
      },
    };
    const options = (store: WorkingCopyStore, leaseMs: number, onSession: (id: string) => void) => ({
      store,
      maxDocuments: 100,
      sessionTtlMs: 3_600_000,
      dataClasses: ["working", "confidential"] as const,
      leaseMs,
      log: silent,
      session: async (id: string) => {
        onSession(id);
        return id;
      },
    });
    const sessions: string[] = [];
    // A is a stalled uploader (O3: a live create renews its lease): its
    // renewals never reach the database, and its lease is let run out while it is paused.
    const stalledDb = interceptQueries(e.deps.db, (text, run) =>
      /UPDATE pdf_working_copies SET lease_until =/.test(text)
        ? Promise.reject(new Error("test: the stalled uploader's renewal never arrives"))
        : run(),
    );
    const a = openWorkingCopy({ ...e.deps, db: stalledDb, viewerStore: slow }, w.alice, item.id, {
      ...options(slow, 300, (id) => sessions.push(`a:${id}`)),
      dataClasses: ["working", "confidential"],
    }).catch((err: unknown) => err);
    await paused;
    await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
      WHERE item_id = ${item.id} AND state = 'creating'`;
    let bDoc = "";
    const b = await openWorkingCopy(e.deps, w.alice, item.id, {
      ...options(e.store, 60_000, (id) => {
        bDoc = id;
      }),
      dataClasses: ["working", "confidential"],
    });
    expect(b.created).toBe(true);
    resume();
    await a;

    const rows = await t.handle.sql<{ instant_json: string }[]>`
      SELECT instant_json FROM version_annotation_states WHERE version_id = ${v1.id} AND source = 'working_copy'`;
    expect(rows).toHaveLength(1);
    // Unnamed marks: B's document's ids, not A's.
    const ids = (
      JSON.parse(rows[0]?.instant_json as string) as { annotations: { id: string }[] }
    ).annotations.map((x) => x.id);
    expect(ids.sort()).toEqual(
      e.fake
        .doc(bDoc)
        .annotations.map((x) => x.id)
        .sort(),
    );
    // A lost its row and, looking again, opened B's copy: nothing of A's own document is used.
    expect(sessions).toEqual([`a:${bDoc}`]);
  });

  it("matches named marks by name only: a named mark deleted and an identical one added is removed and added", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "lineage-named");
    const first = await e.edit(w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "A", type: "pspdfkit/note", pageIndex: 0, creatorName: "alice" });
    const v2 = await e.save(w.alice, item.id, first.workingCopy.id);
    const second = await e.edit(w.alice, item.id);
    e.fake.removeAnnotation(e.doc(), "A");
    e.fake.annotate(e.doc(), { name: "B", type: "pspdfkit/note", pageIndex: 0, creatorName: "alice" });
    const v3 = await e.save(w.alice, item.id, second.workingCopy.id);
    const c = await compareVersions(e.deps, w.alice, item.id, v2.version.id, v3.version.id, {
      store: e.store,
    });
    expect(c).toMatchObject({
      from: { source: "saved" },
      to: { source: "saved" },
      matchedByContent: 0,
      unchanged: 0,
    });
    expect(c.removed.map((a) => a.name)).toEqual(["A"]);
    expect(c.added.map((a) => a.name)).toEqual(["B"]);
  });

  it("matches by content a save and a later re-upload of the same PDF, whose upload gave the unnamed marks new ids", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const pdf = new Uint8Array(annotatedPdf("%PDF-1.7\n% reupload\n%%EOF\n", unnamedMarks));
    const { item } = await publishItem(e.deps, w.alice, {
      kind: "pdf",
      title: "reupload",
      bytes: pdf,
      mediaType: "application/pdf",
    });
    const first = await e.edit(w.alice, item.id);
    const v2 = await e.save(w.alice, item.id, first.workingCopy.id);
    // The same PDF published again as v3 (an agent's update), then opened for markup.
    const v3 = await addVersion(e.deps, w.alice, item.id, { bytes: pdf, mediaType: "application/pdf" });
    await discardWorkingCopy(e.deps, w.alice, item.id, first.workingCopy.id, { store: e.store });
    expect((await e.edit(w.alice, item.id)).created).toBe(true);
    const c = await compareVersions(e.deps, w.alice, item.id, v2.version.id, v3.id, { store: e.store });
    expect(c).toMatchObject({
      from: { source: "saved" },
      to: { source: "working_copy" },
      added: [],
      removed: [],
    });
    expect(c).toMatchObject({ unchanged: 2, matchedByContent: 2 });
  });

  it("saves nothing when the Instant JSON read for the save is not a document", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "save-error-200");
    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.doc(), { name: "kept" });
    e.fake.failNext("instant_json", { status: 200, body: { error: "backend unavailable" } });
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).rejects.toMatchObject({
      name: "ViewerProviderError",
      kind: "unavailable",
    });
    const [n] = await t.handle.sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM versions WHERE item_id = ${item.id}`;
    expect(n?.n).toBe(1);
    // DWS answers properly again: the save goes through.
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    expect(v2.version.number).toBe(2);
  });

  it("reads a version compared with itself once", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishAnnotated(e.deps, w.alice, "self");
    await e.view(w.alice, item.id, v1.id);
    const reads = e.fake.count("instant_json");
    const c = await compareVersions(e.deps, w.alice, item.id, v1.id, v1.id, { store: e.store });
    expect(c).toMatchObject({ comparable: true, unchanged: 2 });
    expect(e.fake.count("instant_json")).toBe(reads + 1);
  });

  it("records nothing for a version that has its own saved state", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishAnnotated(e.deps, w.alice, "saved-base");
    const opened = await e.edit(w.alice, item.id);
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    await discardWorkingCopy(e.deps, w.alice, item.id, opened.workingCopy.id, { store: e.store });
    await e.edit(w.alice, item.id);
    expect(await stateRows(v2.version.id)).toHaveLength(0);
  });
});
