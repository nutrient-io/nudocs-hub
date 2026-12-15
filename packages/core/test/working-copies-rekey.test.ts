// Re-key moves that fail must not cost more than they have to (fix2-rekey: the second whole-main
// review's S1, S3, S4, S5, S8, O2, O4). Against the fake DWS, with barriers. A separate file
// from working-copies.test.ts, which other work is changing.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { idToUuid, newId } from "../src/ids.js";
import {
  type CoreDeps,
  DwsViewerClient,
  deleteItem,
  instantStateSha256,
  maintainWorkingCopies,
  openViewerDocument,
  openWorkingCopy,
  publishItem,
  purgeEndedWorkingCopies,
  reconcileViewerDocuments,
  rekeyWorkingCopies,
  saveWorkingCopy,
  type UserPrincipal,
  type WorkingCopyStore,
} from "../src/index.js";
import { countUnknownDocuments, documentsOverCap } from "../src/services/viewer-documents.js";
import { documentsStillToGo, requestWorkingCopyRekey } from "../src/services/working-copies.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import { bytes, interceptQueries, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();
const fakes: FakeDws[] = [];
afterAll(async () => {
  for (const f of fakes) await f.stop();
});

const silent = () => {};
const SESSION_TTL_MS = 3_600_000;
const pdf = (n: string) => bytes(`%PDF-1.7\n% ${n}\n%%EOF\n`);

async function env() {
  const fake = await startFakeDws();
  fakes.push(fake);
  const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
  const provider = `wcr${randomBytes(4).toString("hex")}`;
  const store: WorkingCopyStore = {
    provider,
    upload: (b, m) => client.upload(b, m),
    delete: (id) => client.delete(id),
    list: () => client.list(),
    exportPdf: (id, o) => client.exportPdf(id, o),
    instantJson: (id, o) => client.instantJson(id, o),
  };
  const deps: CoreDeps = {
    ...memoryDeps(t.db),
    viewerStore: store,
    viewerLimits: { maxDocuments: 100, sessionTtlMs: SESSION_TTL_MS },
  };
  const sessions: { externalId: string }[] = [];
  const edit = (who: UserPrincipal, itemId: string, o: { store?: WorkingCopyStore } = {}) =>
    openWorkingCopy(deps, who, itemId, {
      store: o.store ?? store,
      maxDocuments: 100,
      maxWorkingCopies: 2,
      sessionTtlMs: SESSION_TTL_MS,
      dataClasses: ["working", "confidential"],
      log: silent,
      error: silent,
      pollMs: 20,
      accept: () => {},
      session: async (externalId) => {
        sessions.push({ externalId });
        return { token: `token-for-${externalId}` };
      },
      auditDetail: () => ({ provider: "dws" }),
    });
  const rekey = (ids: string[], o: Partial<Parameters<typeof rekeyWorkingCopies>[1]> = {}) =>
    rekeyWorkingCopies(deps, {
      store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      ids,
      log: silent,
      error: silent,
      ...o,
    });
  return { fake, client, store, provider, deps, edit, sessions, rekey };
}

/** A working copy open on a fresh PDF item; returns the item, the row id and its document. */
async function opened(e: Awaited<ReturnType<typeof env>>, title: string) {
  const w = await makeOrg(t.db, ["alice"]);
  const { item, version } = await publishItem(e.deps, w.alice, {
    kind: "pdf",
    title,
    bytes: pdf(title),
    mediaType: "application/pdf",
  });
  const o = await e.edit(w.alice, item.id);
  return { w, item, version, id: o.workingCopy.id, doc: e.sessions.at(-1)?.externalId as string };
}

const requestRekey = async (itemId: string) =>
  (
    await t.handle.sql<{ id: string }[]>`
      UPDATE pdf_working_copies SET rekey_requested_at = now()
      WHERE item_id = ${itemId} AND end_requested_at IS NULL AND state = 'ready' RETURNING id`
  ).map((r) => r.id);

/** Resolves once `cond` holds, checking between event-loop turns (a condition, not a delay). */
async function until(cond: () => Promise<boolean>) {
  while (!(await cond())) await new Promise((r) => setImmediate(r));
}

describe("the claim's lease (S5, position 4)", () => {
  it("a claim that waited for the row longer than its lease still holds a live lease at its first provider call", async () => {
    const e = await env();
    const c = await opened(e, "claim waits");
    const ids = await requestRekey(c.item.id);
    const leaseMs = 300;
    let liveAtFirstCall: boolean | null = null;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        if (liveAtFirstCall === null) {
          const [r] = await t.handle.sql<{ live: boolean }[]>`
            SELECT lease_until > clock_timestamp() AS live FROM pdf_working_copies WHERE id = ${c.id}`;
          liveAtFirstCall = r?.live ?? false;
        }
        return e.store.instantJson(id, o);
      },
    };
    // Another transaction holds the copy's row while the claim waits for it, until longer than
    // a lease has passed since the claim's transaction began.
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let lockedAt = 0;
    const holder = t.handle.sql.begin(async (sql) => {
      await sql`SELECT 1 FROM pdf_working_copies WHERE id = ${c.id} FOR UPDATE`;
      lockedAt = Date.now();
      await released;
    });
    await until(async () => lockedAt > 0);
    const moving = e.rekey(ids, { store, leaseMs });
    await until(async () => {
      const [w] = await t.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database()`;
      return (w?.n ?? 0) > 0;
    });
    await until(async () => Date.now() - lockedAt > 2 * leaseMs);
    release();
    await holder;
    const r = await moving;
    expect(r, JSON.stringify(r)).toMatchObject({ rekeyed: 1 });
    expect(liveAtFirstCall, "the lease was live when the first provider call started").toBe(true);
  });
});

const NOT_INSTANT_JSON = bytes('{"error":"temporarily unavailable"}');

/** A store whose Instant JSON reads answer 200 with an error object (not Instant JSON) for `ids`. */
function malformedFor(store: WorkingCopyStore, ids: () => Set<string>): WorkingCopyStore {
  return {
    ...store,
    instantJson: async (id, o) => (ids().has(id) ? NOT_INSTANT_JSON : store.instantJson(id, o)),
  };
}

const makeIdle = (itemId: string) =>
  t.handle.sql`UPDATE pdf_working_copies SET last_session_at = now() - interval '3 days',
    ready_at = now() - interval '3 days', created_at = now() - interval '3 days' WHERE item_id = ${itemId}`;

const endsOf = (itemId: string) =>
  t.handle.sql<{ reason: string | null; detail: Record<string, unknown> }[]>`
    SELECT reason, detail FROM audit_events WHERE item_id = ${itemId} AND action = 'working_copy.end' ORDER BY at, id`;

describe("only Instant JSON proves a state (S4, position 5)", () => {
  it("a copy created while its Instant JSON read answers something else has no clean state, so it is never ended as clean", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishItem(e.deps, w.alice, {
      kind: "pdf",
      title: "malformed at create",
      bytes: pdf("malformed at create"),
      mediaType: "application/pdf",
    });
    const bad = new Set<string>();
    const store = malformedFor(e.store, () => bad);
    // Every read of the new document answers the error object.
    const realUpload = store.upload;
    store.upload = async (b, m) => {
      const id = await realUpload(b, m);
      bad.add(id);
      return id;
    };
    const o = await e.edit(w.alice, item.id, { store });
    const [row] = await t.handle.sql<{ clean: string | null }[]>`
      SELECT clean_state_sha256 AS clean FROM pdf_working_copies WHERE id = ${o.workingCopy.id}`;
    expect(row?.clean, "no clean state from an answer that is not Instant JSON").toBeNull();
    // Unsaved markup, then idle: maintenance must not end it.
    e.fake.annotate(e.sessions.at(-1)?.externalId as string, { name: "unsaved" });
    await makeIdle(item.id);
    const m = await maintainWorkingCopies(e.deps, {
      store,
      maxDocuments: 100,
      sessionTtlMs: 1000,
      log: silent,
      error: silent,
    });
    expect(m.idleEnded).toBe(0);
  });

  it("isClean answers false for an answer that is not Instant JSON, even when its hash matches the recorded clean state", async () => {
    const e = await env();
    const c = await opened(e, "malformed at the idle check");
    e.fake.annotate(c.doc, { name: "unsaved" });
    // A clean state recorded from the same error object (as the base wrote it).
    await t.handle
      .sql`UPDATE pdf_working_copies SET clean_state_sha256 = ${instantStateSha256(NOT_INSTANT_JSON)}
      WHERE id = ${c.id}`;
    await makeIdle(c.item.id);
    const store = malformedFor(e.store, () => new Set([c.doc]));
    const m = await maintainWorkingCopies(e.deps, {
      store,
      maxDocuments: 100,
      sessionTtlMs: 1000,
      log: silent,
      error: silent,
    });
    expect(m.idleEnded).toBe(0);
    expect(e.fake.documents.has(c.doc)).toBe(true);
  });

  it("a move whose reads answer something that is not Instant JSON is never recorded as settled", async () => {
    const e = await env();
    const c = await opened(e, "malformed during the move");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const store = malformedFor(e.store, () => new Set([c.doc]));
    const r = await e.rekey(await requestRekey(c.item.id), { store });
    expect(r.skipped).toBe(0);
    const settled = (await endsOf(c.item.id)).filter(
      (x) => x.detail.reason === "rekeyed" && x.detail.recentMarkupMayBeLost !== true,
    );
    expect(settled, "no settled cutover proven by two error objects").toEqual([]);
  });
});

/**
 * DWS full: its cap is the copy's document plus one more, taken by a cached copy whose delete is
 * pending at the hub and keeps failing (an Office copy of another item, say). Returns a store whose
 * delete of that document always fails.
 */
async function fullBehindAFailingDelete(
  e: Awaited<ReturnType<typeof env>>,
  c: Awaited<ReturnType<typeof opened>>,
) {
  const blocker = e.fake.addExternalDocument();
  await t.handle.sql`
    INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, external_id, state,
                                  uploaded_at, delete_requested_at, delete_reason)
    SELECT gen_random_uuid(), org_id, ${c.item.id}::uuid, ${c.version.id}::uuid, ${e.provider},
           ${blocker}, 'ready', now(), now(), 'evicted'
    FROM items WHERE id = ${c.item.id}`;
  e.fake.maxDocuments = 2;
  const store: WorkingCopyStore = {
    ...e.store,
    delete: async (id) => {
      if (id === blocker) throw new Error("this delete keeps failing");
      return e.store.delete(id);
    },
  };
  return { blocker, store };
}

describe("a kept move has a deadline (O2, position 3)", () => {
  it("a second sharing change does not restart the time a re-key has been waiting", async () => {
    const e = await env();
    const c = await opened(e, "asked twice");
    await t.db.transaction((tx) => requestWorkingCopyRekey(tx, c.item.id));
    await t.handle
      .sql`UPDATE pdf_working_copies SET rekey_requested_at = now() - interval '1 hour' WHERE id = ${c.id}`;
    await t.db.transaction((tx) => requestWorkingCopyRekey(tx, c.item.id));
    const [r] = await t.handle.sql<{ older: boolean }[]>`
      SELECT rekey_requested_at < now() - interval '59 minutes' AS older FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(r?.older, "the first unanswered request's time stands").toBe(true);
  });

  it("refused for room past the deadline, the move ends the copy for access, with its audit row, though a delete elsewhere is still pending", async () => {
    const e = await env();
    const c = await opened(e, "kept too long");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const { store } = await fullBehindAFailingDelete(e, c);
    const ids = await requestRekey(c.item.id);
    // Within the deadline: kept, its re-key still asked for (as before).
    expect(await e.rekey(ids, { store, roomWaitMs: 10, keepMaxMs: 60_000 })).toMatchObject({
      kept: 1,
      lost: 0,
    });
    // Waiting longer than the deadline: the next refusal ends the copy, and its document goes.
    await t.handle
      .sql`UPDATE pdf_working_copies SET rekey_requested_at = now() - interval '2 minutes' WHERE id = ${c.id}`;
    expect(await e.rekey(ids, { store, roomWaitMs: 10, keepMaxMs: 60_000 })).toMatchObject({
      kept: 0,
      lost: 1,
    });
    expect(e.fake.documents.has(c.doc), "the removed person's token stops working").toBe(false);
    const end = (await endsOf(c.item.id)).at(-1);
    expect(end?.detail).toMatchObject({ reason: "access_revoked", unsavedMarkupLost: true });
  });
});

/** A promise that never settles: a process that died mid-call never comes back. */
const never = () => new Promise<never>(() => {});

const liveRowOf = async (itemId: string) =>
  (
    await t.handle.sql<{ id: string; external_id: string; end_reason: string | null }[]>`
      SELECT id, external_id, end_reason FROM pdf_working_copies
      WHERE item_id = ${itemId} AND end_requested_at IS NULL AND state = 'ready'`
  )[0];

describe("a move that died is never the reason the original is deleted (S1, position 1)", () => {
  it("died after its replacement was recorded: the next claim deletes the replacement first, and the move succeeds with every mark", async () => {
    const e = await env();
    const c = await opened(e, "died after the record");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    // DWS holds the copy's document and one more.
    e.fake.maxDocuments = 2;
    let uploaded = false;
    let hung = false;
    const dying: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        // The read after the upload: the process dies here, its catch never runs.
        if (uploaded) {
          hung = true;
          return never();
        }
        return e.store.instantJson(id, o);
      },
      upload: async (b, m) => {
        const x = await e.store.upload(b, m);
        uploaded = true;
        return x;
      },
    };
    void e.rekey(ids, { store: dying, leaseMs: 600_000 });
    await until(async () => hung);
    // The lease runs out, as a dead process's does.
    await t.handle
      .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
    const r = await e.rekey(ids, { roomWaitMs: 10 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const live = await liveRowOf(c.item.id);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toContain("unsaved");
    // The dead move's replacement is gone, and only the new copy's document is left.
    expect([...e.fake.documents.keys()]).toEqual([live?.external_id]);
  });

  it("died between DWS's answer and the record: a refusal for room keeps the copy instead of ending it", async () => {
    const e = await env();
    const c = await opened(e, "died before the record");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    e.fake.maxDocuments = 2;
    let stored = false;
    const dying: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        await e.store.upload(b, m);
        stored = true;
        // DWS stored it; the answer never reaches the hub.
        return never();
      },
    };
    void e.rekey(ids, { store: dying, leaseMs: 600_000 });
    await until(async () => stored);
    await t.handle
      .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
    const r = await e.rekey(ids, { roomWaitMs: 10 });
    expect(r).toMatchObject({ kept: 1, lost: 0 });
    expect(e.fake.documents.has(c.doc), "the copy's document stays").toBe(true);
    expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved");
  });
});

describe("a replacement is one document, counted once (O4, position 7)", () => {
  it("reconciliation during a move knows its replacement, and a viewer open at a cap of three is not refused for it", async () => {
    const e = await env();
    const c = await opened(e, "reconciled during a move");
    const ids = await requestRekey(c.item.id);
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let held = false;
    let uploaded = false;
    const holding: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        const x = await e.store.upload(b, m);
        uploaded = true;
        return x;
      },
      instantJson: async (id, o) => {
        if (uploaded && !held) {
          held = true;
          await released;
        }
        return e.store.instantJson(id, o);
      },
    };
    const moving = e.rekey(ids, { store: holding });
    await until(async () => held);
    const r = await reconcileViewerDocuments(e.deps, e.store, { log: silent, error: silent });
    expect(r.unknownIds, "the move's replacement is known").toEqual([]);
    // DWS holds the copy's document and the replacement; a cached copy of another PDF is the third.
    const other = await publishItem(e.deps, c.w.alice, {
      kind: "pdf",
      title: "viewed during the move",
      bytes: pdf("viewed during the move"),
      mediaType: "application/pdf",
    });
    const viewed = await openViewerDocument(e.deps, c.w.alice, other.item.id, null, {
      store: e.store,
      maxDocuments: 3,
      protectOpenedWithinMs: SESSION_TTL_MS,
      dataClasses: ["working", "confidential"],
      log: silent,
      session: async (externalId) => externalId,
    }).then(
      () => "opened",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    release();
    await moving;
    expect(viewed).toBe("opened");
  });

  it("a replacement a dead move recorded counts once, and is not an unknown document", async () => {
    const e = await env();
    const c = await opened(e, "dead move's replacement counted");
    const x = e.fake.addExternalDocument();
    await t.handle.sql`UPDATE pdf_working_copies SET rekey_upload_external_id = ${x}, lease_purpose = 'rekey',
      lease_id = 'dead', lease_until = now() - interval '1 minute' WHERE id = ${c.id}`;
    await t.handle.sql`INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
      VALUES (${e.provider}, ${x}, now())`;
    // The copy's document and the dead move's replacement: two, with a cap of two.
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBe(0);
    expect(await countUnknownDocuments(t.db, e.provider)).toBe(0);
  });
});

/** A store on which an editor draws once, while the first attempt's export is uploaded. */
function drawsDuringFirstExport(
  e: Awaited<ReturnType<typeof env>>,
  doc: string,
  extra: Partial<WorkingCopyStore> = {},
) {
  let exports = 0;
  return {
    ...e.store,
    exportPdf: async (id: string, o?: { signal?: AbortSignal }) => {
      const out = await e.store.exportPdf(id, o);
      if (id === doc && ++exports === 1) e.fake.annotate(doc, { name: "drawn during the move" });
      return out;
    },
    ...extra,
  } as WorkingCopyStore;
}

describe("a stored replacement is never given up before its successor is stored (S3, position 2)", () => {
  it("the second attempt's upload fails: the first replacement is adopted, not settled, and nothing is lost", async () => {
    const e = await env();
    const c = await opened(e, "second upload fails");
    e.fake.annotate(c.doc, { name: "unsaved" });
    let uploads = 0;
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        if (++uploads === 2) throw new Error("the second upload failed");
        return e.store.upload(b, m);
      },
    });
    const r = await e.rekey(await requestRekey(c.item.id), { store });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const live = await liveRowOf(c.item.id);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toContain("unsaved");
    expect((await endsOf(c.item.id)).at(-1)?.detail).toMatchObject({
      reason: "rekeyed",
      recentMarkupMayBeLost: true,
    });
  });

  it("room for the successor: it is uploaded while the first stays, then the first goes, and every mark is kept", async () => {
    const e = await env();
    const c = await opened(e, "room for the successor");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const uploaded: string[] = [];
    let firstStoredAtSecondUpload: boolean | null = null;
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        if (uploaded.length === 1) firstStoredAtSecondUpload = e.fake.documents.has(uploaded[0] as string);
        const x = await e.store.upload(b, m);
        uploaded.push(x);
        return x;
      },
    });
    const r = await e.rekey(await requestRekey(c.item.id), { store });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(
      firstStoredAtSecondUpload,
      "the first replacement is still stored when its successor is uploaded",
    ).toBe(true);
    const live = await liveRowOf(c.item.id);
    expect(
      e.fake
        .doc(live?.external_id as string)
        .annotations.map((x) => x.name)
        .sort(),
    ).toEqual(["drawn during the move", "unsaved"]);
    expect([...e.fake.documents.keys()]).toEqual([live?.external_id]);
  });

  it("no room for a second replacement within one over the cap: the first is adopted without another upload", async () => {
    const e = await env();
    const c = await opened(e, "no room for the successor");
    e.fake.annotate(c.doc, { name: "unsaved" });
    let uploads = 0;
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        uploads++;
        return e.store.upload(b, m);
      },
    });
    // The hub's cap is the copy's document alone: the first replacement is the one over it.
    const r = await e.rekey(await requestRekey(c.item.id), { store, maxDocuments: 1 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(uploads, "no second upload").toBe(1);
    const live = await liveRowOf(c.item.id);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toContain("unsaved");
  });
});

describe("a verified clean re-key keeps compare's baseline usable (S8, position 6)", () => {
  const baseline = async (versionId: string) =>
    (
      await t.handle.sql<{ working_copy_id: string | null; instant_json: string }[]>`
        SELECT working_copy_id, instant_json FROM version_annotation_states
        WHERE version_id = ${versionId} AND source = 'working_copy'`
    )[0];

  it("a clean move records the replacement's annotation state as the base version's baseline", async () => {
    const e = await env();
    const c = await opened(e, "clean move, baseline follows");
    expect((await baseline(c.version.id))?.working_copy_id).toBe(c.id);
    expect(await e.rekey(await requestRekey(c.item.id))).toMatchObject({ rekeyed: 1 });
    const live = await liveRowOf(c.item.id);
    const after = await baseline(c.version.id);
    expect(after?.working_copy_id).toBe(live?.id);
    const newJson = new TextDecoder().decode(await e.client.instantJson(live?.external_id as string));
    expect(after?.instant_json).toBe(newJson);
  });

  it("a move of a copy with unsaved edits keeps the original baseline", async () => {
    const e = await env();
    const c = await opened(e, "dirty move, baseline stays");
    const before = await baseline(c.version.id);
    e.fake.annotate(c.doc, { name: "unsaved" });
    expect(await e.rekey(await requestRekey(c.item.id))).toMatchObject({ rekeyed: 1 });
    expect(await baseline(c.version.id)).toEqual(before);
  });
});

/** Runs `body` with a trigger on pdf_working_copies that raises when `when` (plpgsql) holds. */
async function withTrigger<T>(kind: "UPDATE" | "INSERT", when: string, body: () => Promise<T>): Promise<T> {
  const fn = `t_${randomBytes(6).toString("hex")}`;
  await t.handle.sql.unsafe(
    `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $$`,
  );
  await t.handle.sql.unsafe(
    `CREATE TRIGGER ${fn} BEFORE ${kind} ON pdf_working_copies FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
  );
  try {
    return await body();
  } finally {
    await t.handle.sql.unsafe(`DROP TRIGGER ${fn} ON pdf_working_copies`);
    await t.handle.sql.unsafe(`DROP FUNCTION ${fn}()`);
  }
}

describe("Codex review, round 1", () => {
  it("a database error renewing the lease before the first provider call keeps the copy (finding 1)", async () => {
    const e = await env();
    const c = await opened(e, "renewal fails on the database");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    const r = await withTrigger(
      "UPDATE",
      `NEW.id = '${idToUuid(c.id)}' AND NEW.lease_id IS NOT DISTINCT FROM OLD.lease_id AND NEW.lease_until IS DISTINCT FROM OLD.lease_until`,
      () => e.rekey(ids),
    );
    expect(r).toMatchObject({ kept: 1, lost: 0 });
    expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved");
    expect((await liveRowOf(c.item.id))?.id).toBe(c.id);
  });

  it("a move that died before its record keeps the copy on every refusal for room within the deadline, not only the first (finding 2)", async () => {
    const e = await env();
    const c = await opened(e, "died before the record, claimed twice");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    e.fake.maxDocuments = 2;
    let stored = false;
    const dying: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        await e.store.upload(b, m);
        stored = true;
        return never();
      },
    };
    void e.rekey(ids, { store: dying, leaseMs: 600_000 });
    await until(async () => stored);
    await t.handle
      .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
    expect(await e.rekey(ids, { roomWaitMs: 10 })).toMatchObject({ kept: 1, lost: 0 });
    // The next minute's claim: DWS is still full of the unknown upload.
    expect(await e.rekey(ids, { roomWaitMs: 10 })).toMatchObject({ kept: 1, lost: 0 });
    expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved");
  });

  it("a successor whose record cannot queue the first replacement leaves no document unaccounted for (finding 3)", async () => {
    const e = await env();
    const c = await opened(e, "orphan of the first replacement refused");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    const r = await withTrigger(
      "INSERT",
      `NEW.item_id = '${idToUuid(c.item.id)}' AND NEW.end_reason = 'orphaned_upload'`,
      () => e.rekey(ids, { store: drawsDuringFirstExport(e, c.doc) }),
    );
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const live = await liveRowOf(c.item.id);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toContain("unsaved");
    const rows = await t.handle.sql<{ external_id: string }[]>`
      SELECT external_id FROM pdf_working_copies WHERE item_id = ${c.item.id} AND ended_at IS NULL`;
    const known = new Set(rows.map((x) => x.external_id));
    for (const d of e.fake.documents.keys()) expect(known.has(d), `${d} is known to the hub`).toBe(true);
  });

  it("an item deleted after a move died with its replacement recorded: the purge deletes the replacement too (finding 4)", async () => {
    const e = await env();
    const c = await opened(e, "died, then the item deleted");
    const ids = await requestRekey(c.item.id);
    let uploaded = false;
    let hung = false;
    const dying: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        if (uploaded) {
          hung = true;
          return never();
        }
        return e.store.instantJson(id, o);
      },
      upload: async (b, m) => {
        const x = await e.store.upload(b, m);
        uploaded = true;
        return x;
      },
    };
    void e.rekey(ids, { store: dying, leaseMs: 600_000 });
    await until(async () => hung);
    await t.handle
      .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
    const [row] = await t.handle.sql<{ recorded: string }[]>`
      SELECT rekey_upload_external_id AS recorded FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(row?.recorded).toBeTruthy();
    await deleteItem(e.deps, c.w.alice, c.item.id);
    await purgeEndedWorkingCopies(e.deps, e.store);
    expect(e.fake.documents.has(row?.recorded as string), "the dead move's replacement is deleted").toBe(
      false,
    );
    expect(e.fake.documents.has(c.doc)).toBe(false);
  });

  it("a cutover waiting to commit holds the provider's move lock, so a lease that ran out meanwhile lets no second move start (finding 5)", async () => {
    const e = await env();
    const a = await opened(e, "move A, cutover held");
    const b = await opened(e, "move B, waits");
    const idsA = await requestRekey(a.item.id);
    const idsB = await requestRekey(b.item.id);
    let held: (() => void) | null = null;
    let inCutover = false;
    e.deps.hooks = {
      beforeCommit: async (op) => {
        if (op !== "working_copy.rekey" || inCutover) return;
        inCutover = true;
        await new Promise<void>((r) => {
          held = r;
        });
      },
    };
    const moveA = e.rekey(idsA, { leaseMs: 300 });
    await until(async () => held !== null);
    // A's committed lease runs out while its cutover waits (its renewals wait for the row).
    await until(async () => {
      const [r] = await t.handle.sql<{ out: boolean }[]>`
        SELECT lease_until <= clock_timestamp() AS out FROM pdf_working_copies WHERE id = ${a.id}`;
      return r?.out === true;
    });
    let bDone = false;
    const moveB = e.rekey(idsB).then((r) => {
      bDone = true;
      return r;
    });
    // A backend of this database waiting on an advisory lock: B's claim on the provider's move lock
    // (the key is a parameter, so the text names only the function).
    const waitingOnTheMoveLock = async () => {
      const [r] = await t.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'
          AND query LIKE '%pg_advisory_xact_lock%'`;
      return (r?.n ?? 0) > 0;
    };
    try {
      await until(async () => bDone || (await waitingOnTheMoveLock()));
      expect(bDone, "B's move did not start while A's cutover was uncommitted").toBe(false);
    } finally {
      (held as unknown as () => void)();
    }
    expect(await moveA).toMatchObject({ rekeyed: 1 });
    // After A commits, B claims (or is skipped while A's old document is deleted): either way, never during.
    await moveB;
  });

  it("the deadline is checked when the refusal arrives, not when the move was claimed (finding 7)", async () => {
    const e = await env();
    const c = await opened(e, "deadline passes during the move");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const { store: full } = await fullBehindAFailingDelete(e, c);
    let aged = false;
    const store: WorkingCopyStore = {
      ...full,
      upload: async (b, m) => {
        if (!aged) {
          aged = true;
          // Claimed within the deadline; it passes before DWS answers.
          await t.handle
            .sql`UPDATE pdf_working_copies SET rekey_requested_at = now() - interval '2 minutes' WHERE id = ${c.id}`;
        }
        return full.upload(b, m);
      },
    };
    const r = await e.rekey(await requestRekey(c.item.id), { store, roomWaitMs: 10, keepMaxMs: 60_000 });
    expect(r).toMatchObject({ kept: 0, lost: 1 });
  });
});

/** A move that dies after its upload is recorded (its next read never answers); returns the row's record. */
async function diedAfterRecord(e: Awaited<ReturnType<typeof env>>, c: Awaited<ReturnType<typeof opened>>) {
  const ids = await requestRekey(c.item.id);
  let uploaded = false;
  let hung = false;
  const dying: WorkingCopyStore = {
    ...e.store,
    instantJson: async (id, o) => {
      if (uploaded) {
        hung = true;
        return never();
      }
      return e.store.instantJson(id, o);
    },
    upload: async (b, m) => {
      const x = await e.store.upload(b, m);
      uploaded = true;
      return x;
    },
  };
  void e.rekey(ids, { store: dying, leaseMs: 600_000 });
  await until(async () => hung);
  await t.handle
    .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
  const [row] = await t.handle.sql<{ recorded: string }[]>`
    SELECT rekey_upload_external_id AS recorded FROM pdf_working_copies WHERE id = ${c.id}`;
  return { ids, recorded: row?.recorded as string };
}

describe("Codex review, round 2", () => {
  it("a successor whose record's COMMIT answer is lost is never guessed: the copy is kept, then moved, and no document is left over (findings 1 and 2)", async () => {
    const e = await env();
    const c = await opened(e, "successor commit answer lost");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    let uploads = 0;
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        uploads++;
        return e.store.upload(b, m);
      },
    });
    let lost = false;
    const db = new Proxy(e.deps.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (fn: never) => {
            const answer = await target.transaction(fn);
            // The successor's record (the second upload's transaction) commits; its answer is lost.
            if (answer === (true as never) && uploads === 2 && !lost) {
              lost = true;
              throw new Error("connection lost after COMMIT");
            }
            return answer;
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const r = await rekeyWorkingCopies(
      { ...e.deps, db },
      { store, maxDocuments: 100, sessionTtlMs: SESSION_TTL_MS, ids, log: silent, error: silent },
    );
    expect(lost).toBe(true);
    expect(r).toMatchObject({ kept: 1, rekeyed: 0, lost: 0 });
    expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved");
    expect(await e.rekey(ids)).toMatchObject({ rekeyed: 1, lost: 0 });
    await purgeEndedWorkingCopies(e.deps, e.store);
    const live = await liveRowOf(c.item.id);
    expect(
      e.fake
        .doc(live?.external_id as string)
        .annotations.map((x) => x.name)
        .sort(),
    ).toEqual(["drawn during the move", "unsaved"]);
    expect([...e.fake.documents.keys()]).toEqual([live?.external_id]);
  });

  it("a renewal that waited for a row another transaction only locked does not revive a lease that ran out meanwhile (finding 4)", async () => {
    const e = await env();
    const c = await opened(e, "renewal waits for a lock");
    const ids = await requestRekey(c.item.id);
    let reading: (() => void) | null = null;
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        if (++reads === 1) await new Promise<void>((r) => (reading = r));
        return e.store.instantJson(id, o);
      },
    };
    const move = e.rekey(ids, { store, leaseMs: 1_000 });
    await until(async () => reading !== null);
    // Another transaction locks the row and holds it, writing nothing.
    let unlock: (() => void) | null = null;
    const locker = t.handle.sql
      .begin(async (tx) => {
        await tx`SELECT 1 FROM pdf_working_copies WHERE id = ${c.id} FOR UPDATE`;
        await new Promise<void>((r) => (unlock = r));
        throw new Error("rolled back");
      })
      .catch(() => {});
    await until(async () => unlock !== null);
    try {
      // A renewal waits for the row, and the lease runs out while it does.
      await until(async () => {
        const [r] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pdf_working_copies%'
            AND query NOT LIKE '%pg_stat_activity%'`;
        return (r?.n ?? 0) > 0;
      });
      await until(async () => {
        const [r] = await t.handle.sql<{ out: boolean }[]>`
          SELECT lease_until <= clock_timestamp() AS out FROM pdf_working_copies WHERE id = ${c.id}`;
        return r?.out === true;
      });
    } finally {
      (unlock as unknown as () => void)();
      await locker;
    }
    // The renewal has run (nothing waits for the row any more) before the move goes on.
    await until(async () => {
      const [r] = await t.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%pdf_working_copies%'
          AND query NOT LIKE '%pg_stat_activity%'`;
      return (r?.n ?? 0) === 0;
    });
    const [after] = await t.handle.sql<{ live: boolean }[]>`
      SELECT lease_until > clock_timestamp() AS live FROM pdf_working_copies WHERE id = ${c.id}`;
    (reading as unknown as () => void)();
    expect(after?.live, "the lease that ran out was not revived").toBe(false);
    expect(await move).toMatchObject({ rekeyed: 0 });
  });

  it("a recorded replacement whose delete fails never stops the original's delete; it is deleted on the next run (finding 5)", async () => {
    const e = await env();
    const c = await opened(e, "replacement delete fails, item deleted");
    const { recorded } = await diedAfterRecord(e, c);
    const refusing: WorkingCopyStore = {
      ...e.store,
      delete: async (id: string) => {
        if (id === recorded) throw new Error("DWS refuses this delete");
        return e.store.delete(id);
      },
    };
    // The item's deletion purges its copies itself, through the same refusing provider.
    await deleteItem({ ...e.deps, viewerStore: refusing }, c.w.alice, c.item.id);
    await purgeEndedWorkingCopies(e.deps, refusing);
    expect(e.fake.documents.has(c.doc), "the original, with its tokens, is deleted").toBe(false);
    expect(e.fake.documents.has(recorded)).toBe(true);
    const [row] = await t.handle.sql<{ recorded: string | null }[]>`
      SELECT rekey_upload_external_id AS recorded FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(row?.recorded).toBe(recorded);
    await purgeEndedWorkingCopies(e.deps, e.store);
    expect(e.fake.documents.has(recorded)).toBe(false);
  });

  it("a dead move's replacement that can be neither deleted nor queued keeps its record (finding 6)", async () => {
    const e = await env();
    const c = await opened(e, "dead replacement handoff fails");
    const { ids, recorded } = await diedAfterRecord(e, c);
    const refusing: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        if (id === recorded) throw new Error("DWS refuses this delete");
        return e.store.delete(id);
      },
    };
    const r = await withTrigger(
      "INSERT",
      `NEW.item_id = '${idToUuid(c.item.id)}' AND NEW.end_reason = 'orphaned_upload'`,
      () => e.rekey(ids, { store: refusing }),
    );
    expect(r).toMatchObject({ kept: 1, lost: 0 });
    const [row] = await t.handle.sql<{ recorded: string | null }[]>`
      SELECT rekey_upload_external_id AS recorded FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(row?.recorded, "the record stays for the next claim").toBe(recorded);
  });

  it("a row an earlier binary's purge completed with a replacement still recorded: the purge deletes the replacement (finding 8)", async () => {
    const e = await env();
    const c = await opened(e, "completed by an older purge");
    const { recorded } = await diedAfterRecord(e, c);
    // An older binary ends the row and deletes only its own document.
    await e.store.delete(c.doc);
    await t.handle.sql`
      UPDATE pdf_working_copies
      SET end_requested_at = now(), end_reason = 'access_revoked', state = 'ended', ended_at = now(),
          lease_id = NULL, lease_until = NULL, lease_purpose = NULL
      WHERE id = ${c.id}`;
    await purgeEndedWorkingCopies(e.deps, e.store);
    expect(e.fake.documents.has(recorded)).toBe(false);
    const [row] = await t.handle.sql<{ recorded: string | null }[]>`
      SELECT rekey_upload_external_id AS recorded FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(row?.recorded).toBeNull();
  });
});

/** Races `p` against a short bound, so a regression fails on an assertion, not the test's timeout. */
async function within<T>(p: Promise<T>, what: string, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, bound]);
  } finally {
    clearTimeout(timer);
  }
}

describe("fix round of 2026-11-27", () => {
  it("a move whose lease ran out, resuming after its successor queued its replacement, does not queue it again (R50)", async () => {
    const e = await env();
    const c = await opened(e, "dead move resumes");
    const ids = await requestRekey(c.item.id);
    // DWS refuses every delete of the first move's replacement, whoever asks.
    let replacement = "";
    const refusingDelete = (id: string) => {
      if (id === replacement) throw new Error("DWS refuses this delete");
      return e.store.delete(id);
    };
    // The first move stops at its read after the upload (its replacement recorded) until released.
    let reached = false;
    let resume: () => void = () => {};
    const resumed = new Promise<void>((r) => {
      resume = r;
    });
    let uploaded = false;
    const first: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => refusingDelete(id),
      upload: async (b, m) => {
        replacement = await e.store.upload(b, m);
        uploaded = true;
        return replacement;
      },
      instantJson: async (id, o) => {
        if (uploaded && !reached) {
          reached = true;
          await resumed;
        }
        return e.store.instantJson(id, o);
      },
    };
    const firstMove = e.rekey(ids, { store: first, leaseMs: 600_000 }).catch((err: unknown) => err);
    try {
      await within(
        until(async () => reached),
        "the first move reached its read after the upload",
      );
      // Its lease runs out, as a stalled process's does; the next claim takes the copy over.
      await t.handle
        .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
      const second = await e.rekey(ids, { store: { ...e.store, delete: async (id) => refusingDelete(id) } });
      expect(second).toMatchObject({ rekeyed: 1, lost: 0 });
    } finally {
      resume();
    }
    await within(firstMove, "the first move ended");
    const pending = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM pdf_working_copies
      WHERE provider = ${e.provider} AND external_id = ${replacement} AND ended_at IS NULL`;
    expect(e.fake.documents.has(replacement), "DWS still stores it").toBe(true);
    expect(pending.length, "one row queues the replacement for deletion").toBe(1);
  });

  it("a move whose lease ran out, resuming after its replacement's orphan row was purged, does not queue it again (R50, review round 1)", async () => {
    const e = await env();
    const c = await opened(e, "dead move resumes after the purge");
    const ids = await requestRekey(c.item.id);
    let replacement = "";
    // DWS refuses deletes of the replacement while this is set.
    let refuse = true;
    const refusingDelete = (id: string) => {
      if (refuse && id === replacement) throw new Error("DWS refuses this delete");
      return e.store.delete(id);
    };
    let reached = false;
    let resume: () => void = () => {};
    const resumed = new Promise<void>((r) => {
      resume = r;
    });
    let uploaded = false;
    const first: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => refusingDelete(id),
      upload: async (b, m) => {
        replacement = await e.store.upload(b, m);
        uploaded = true;
        return replacement;
      },
      instantJson: async (id, o) => {
        if (uploaded && !reached) {
          reached = true;
          await resumed;
        }
        return e.store.instantJson(id, o);
      },
    };
    const firstMove = e.rekey(ids, { store: first, leaseMs: 600_000 }).catch((err: unknown) => err);
    try {
      await within(
        until(async () => reached),
        "the first move reached its read after the upload",
      );
      await t.handle
        .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
      // The next claim's delete of the replacement is refused, so it queues it as an orphan.
      const second = await e.rekey(ids, { store: { ...e.store, delete: async (id) => refusingDelete(id) } });
      expect(second).toMatchObject({ rekeyed: 1, lost: 0 });
      // DWS answers again: the purge deletes the replacement and ends its orphan row.
      refuse = false;
      await purgeEndedWorkingCopies(e.deps, e.store);
      expect(e.fake.documents.has(replacement), "the purge deleted it").toBe(false);
      // From now on DWS refuses that delete again (an error, not a 404).
      refuse = true;
    } finally {
      resume();
    }
    await within(firstMove, "the first move ended");
    const pending = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM pdf_working_copies
      WHERE provider = ${e.provider} AND external_id = ${replacement} AND ended_at IS NULL`;
    expect(pending.length, "no pending row counts the deleted replacement").toBe(0);
  });

  it("a reconciliation's delete of an unknown document skips one a move recorded as its replacement after the known set was read (R49)", async () => {
    const e = await env();
    const c = await opened(e, "replacement recorded during reconciliation");
    // DWS stored a move's replacement; the hub has not recorded it yet, so the listing finds it unknown.
    const replacement = e.fake.addExternalDocument(new Date(Date.now() - 3_600_000));
    let recordedBeforeClaim = false;
    const db = interceptQueries(e.deps.db, async (text, run) => {
      // The move records its replacement (under its live lease) after the reconciliation read
      // what it knows, just before the reconciliation claims the unknown entry for deletion.
      if (!recordedBeforeClaim && text.includes("UPDATE viewer_unknown_documents u SET lease_id")) {
        recordedBeforeClaim = true;
        await t.handle.sql`
          UPDATE pdf_working_copies
          SET rekey_upload_external_id = ${replacement}, lease_id = 'a-live-move',
              lease_until = now() + interval '3 minutes', lease_purpose = 'rekey'
          WHERE id = ${c.id}`;
      }
      return run();
    });
    const r = await reconcileViewerDocuments({ ...e.deps, db }, e.store, {
      deleteUnknown: true,
      unknownMinAgeMs: 0,
      log: silent,
      warn: silent,
    });
    expect(r.unknownIds, "unknown when the known set was read").toContain(replacement);
    expect(recordedBeforeClaim, "the record landed before the claim").toBe(true);
    expect(e.fake.documents.has(replacement), "the move's recorded replacement is not deleted").toBe(true);
    expect(r.unknownDeleted).toBe(0);
  });

  it("a save that claims the copy after a dead move's lease ran out keeps the evidence of its unknown upload: the next refusal for room keeps the copy (R45)", async () => {
    const e = await env();
    const c = await opened(e, "save after a dead move");
    const ids = await requestRekey(c.item.id);
    // DWS holds the copy's document and one more: the dead move's upload takes that place.
    e.fake.maxDocuments = 2;
    let stored = false;
    const dying: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        await e.store.upload(b, m);
        stored = true;
        // DWS stored it; the answer never reaches the hub, and the process dies.
        return never();
      },
    };
    void e.rekey(ids, { store: dying, leaseMs: 600_000 });
    await within(
      until(async () => stored),
      "the dead move's upload was stored",
    );
    // Its lease runs out, as a dead process's does (set to the past at this barrier).
    await t.handle
      .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;
    // An editor saves before the next claim; the save's claim and its record take the lease.
    const saved = await saveWorkingCopy(
      e.deps,
      c.w.alice,
      c.item.id,
      { workingCopyId: c.id },
      { store: e.store, log: silent },
    );
    expect(saved.version.number).toBe(2);
    e.fake.annotate(c.doc, { name: "unsaved after the save" });
    const r = await e.rekey(ids, { roomWaitMs: 10 });
    expect(r, "refused for room within the deadline: kept, not ended").toMatchObject({ kept: 1, lost: 0 });
    expect(e.fake.documents.has(c.doc), "the copy's document stays").toBe(true);
    expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved after the save");
  });

  for (const applied of [false, true]) {
    it(`a successor whose record's COMMIT is lost (${applied ? "applied, its answer lost" : "rolled back"}) is named exactly once, and the copy's document is untouched (R46, review round 1)`, async () => {
      const e = await env();
      const c = await opened(e, `successor commit lost, ${applied ? "applied" : "rolled back"}`);
      e.fake.annotate(c.doc, { name: "unsaved" });
      const ids = await requestRekey(c.item.id);
      const uploaded: string[] = [];
      const store = drawsDuringFirstExport(e, c.doc, {
        upload: async (b, m) => {
          const id = await e.store.upload(b, m);
          uploaded.push(id);
          return id;
        },
      });
      let lost = false;
      const db = new Proxy(e.deps.db, {
        get(target, prop) {
          if (prop === "transaction") {
            // The swap transaction (replaceUpload, returning true after the durable
            // recordSuccessorUpload transaction): its body runs, then the connection drops at the
            // COMMIT: after it applied (only its answer is lost), or before (it rolls back).
            return async (fn: (tx: never) => Promise<unknown>) => {
              if (applied) {
                const answer = await target.transaction(fn as never);
                if (uploaded.length === 2 && answer === (true as never) && !lost) {
                  lost = true;
                  throw new Error("connection lost after COMMIT");
                }
                return answer;
              }
              return target.transaction(async (tx) => {
                const answer = await fn(tx as never);
                if (uploaded.length === 2 && answer === (true as never) && !lost) {
                  lost = true;
                  throw new Error("connection lost at COMMIT");
                }
                return answer;
              });
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const errors: string[] = [];
      const r = await rekeyWorkingCopies(
        { ...e.deps, db },
        {
          store,
          maxDocuments: 100,
          sessionTtlMs: SESSION_TTL_MS,
          ids,
          log: silent,
          error: (l) => errors.push(l),
        },
      );
      expect(lost).toBe(true);
      expect(r).toMatchObject({ kept: 1, rekeyed: 0, lost: 0 });
      expect(
        errors.some((l) => l.includes("is kept (")),
        "logs kept reason",
      ).toBe(true);
      expect(
        errors.some((l) => l.includes("read as missing")),
        "must not claim read as missing for unknown successor commit",
      ).toBe(false);
      const [first, successor] = uploaded as [string, string];
      // When DB is reachable after the lost commit, the queued successor (and when applied, the
      // replaced first upload) is purged immediately during rekeyWorkingCopies rather than waiting
      // for a separate sweep.
      expect(
        e.fake.documents.has(successor),
        "the successor is deleted at DWS immediately before a separate purge",
      ).toBe(false);
      if (applied) {
        expect(
          e.fake.documents.has(first),
          "the replaced first upload is deleted at DWS immediately before a separate purge",
        ).toBe(false);
      }
      // Exactly one place names the successor (its orphan row), so it counts once.
      const [places] = await t.handle.sql<{ n: number }[]>`
        SELECT (SELECT count(*) FROM pdf_working_copies WHERE provider = ${e.provider} AND external_id = ${successor})::int
             + (SELECT count(*) FROM pdf_working_copies WHERE provider = ${e.provider} AND rekey_upload_external_id = ${successor})::int AS n`;
      expect(places?.n, "one place names the successor").toBe(1);
      const [row] = await t.handle.sql<
        { external_id: string; state: string; ended: boolean; recorded: string | null }[]
      >`SELECT external_id, state, end_requested_at IS NOT NULL AS ended, rekey_upload_external_id AS recorded
        FROM pdf_working_copies WHERE id = ${c.id}`;
      expect(row, "the copy is kept on its own document").toMatchObject({
        external_id: c.doc,
        state: "ready",
        ended: false,
      });
      expect(row?.recorded).toBe(applied ? null : first);
      expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved");
      await purgeEndedWorkingCopies(e.deps, e.store);
      expect(e.fake.documents.has(successor), "the successor is deleted at DWS").toBe(false);
      // The next claim moves the copy, and nothing is left over once the purge has run.
      expect(await e.rekey(ids)).toMatchObject({ rekeyed: 1, lost: 0 });
      await purgeEndedWorkingCopies(e.deps, e.store);
      const live = await liveRowOf(c.item.id);
      expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toContain("unsaved");
      expect([...e.fake.documents.keys()]).toEqual([live?.external_id]);
    });
  }

  it("a successor whose record's COMMIT is lost while the database stays out for the recovery write is named in an error line (R46, review round 1, finding 2)", async () => {
    const e = await env();
    const c = await opened(e, "successor commit lost, database still out");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    const uploaded: string[] = [];
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        uploaded.push(id);
        return id;
      },
    });
    // From the swap's COMMIT on, every transaction fails (rolled back): the database is out.
    let out = false;
    const db = new Proxy(e.deps.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return (fn: (tx: never) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              if (out) throw new Error("connection refused");
              const answer = await fn(tx as never);
              if (uploaded.length === 2 && answer === (true as never)) {
                out = true;
                throw new Error("connection lost at COMMIT");
              }
              return answer;
            });
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const errors: string[] = [];
    const r = await rekeyWorkingCopies(
      { ...e.deps, db },
      {
        store,
        maxDocuments: 100,
        sessionTtlMs: SESSION_TTL_MS,
        ids,
        log: silent,
        error: (l) => errors.push(l),
      },
    );
    expect(out).toBe(true);
    expect(r).toMatchObject({ kept: 1, lost: 0 });
    const successor = uploaded[1] as string;
    const named = errors.filter((l) => l.includes(successor) && l.includes(`provider=${e.provider}`));
    expect(named, "an error line names the provider and the successor's id").toHaveLength(1);
  });

  it("a reconciliation whose listing saw a late create's upload, abandoned and deleted after the known set was read, does not count it as unknown (R37)", async () => {
    const e = await env();
    const c = await opened(e, "late create abandoned during reconciliation");
    // A late create's upload: stored at DWS when the listing runs, not yet recorded by any row.
    const upload = e.fake.addExternalDocument();
    let abandoned = false;
    const db = interceptQueries(e.deps.db, async (text, run) => {
      // After the reconciliation read what it knows and before it records what it does not, the
      // create's final transaction records the upload and abandons it over the cap, and
      // the purge deletes it.
      if (!abandoned && text.includes("INSERT INTO viewer_unknown_documents")) {
        abandoned = true;
        const id = newId("workingCopy");
        await t.handle.sql`
          INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                          ready_at, end_requested_at, end_reason)
          SELECT ${id}::uuid, org_id, item_id, provider, ${upload}, 'ready', base_version_id, now(), now(), 'create_abandoned'
          FROM pdf_working_copies WHERE id = ${c.id}`;
        expect(await purgeEndedWorkingCopies(e.deps, e.store, { ids: [id] })).toMatchObject({ deleted: 1 });
      }
      return run();
    });
    const r = await reconcileViewerDocuments({ ...e.deps, db }, e.store, { log: silent, warn: silent });
    expect(abandoned, "the create was abandoned and purged during the reconciliation").toBe(true);
    expect(r.unknownIds, "unknown when the known set was read").toContain(upload);
    expect(e.fake.documents.has(upload), "deleted at DWS").toBe(false);
    expect(await countUnknownDocuments(e.deps.db, e.provider), "a deleted document is not counted").toBe(0);
  });

  it("a reconciliation that records its unknown entries while the purge has deleted a late create's upload but not yet ended its row does not count it (R37, review round 1)", async () => {
    const e = await env();
    const c = await opened(e, "purge between delete and end during reconciliation");
    const upload = e.fake.addExternalDocument();
    // The purge's last statement (the row ended, after the provider's delete) is held here.
    let deleted = false;
    let finish: () => void = () => {};
    const finished = new Promise<void>((r) => {
      finish = r;
    });
    const purgeDb = interceptQueries(e.deps.db, async (text, run) => {
      if (text.includes("SET state = 'ended', ended_at = now()")) {
        deleted = true;
        await finished;
      }
      return run();
    });
    let purge: Promise<unknown> | null = null;
    const db = interceptQueries(e.deps.db, async (text, run) => {
      // After the reconciliation read what it knows and before it records what it does not, the
      // late create records the upload and abandons it, and the purge deletes it at DWS
      // and has not yet ended its row.
      if (purge === null && text.includes("INSERT INTO viewer_unknown_documents")) {
        const id = newId("workingCopy");
        await t.handle.sql`
          INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                          ready_at, end_requested_at, end_reason)
          SELECT ${id}::uuid, org_id, item_id, provider, ${upload}, 'ready', base_version_id, now(), now(), 'create_abandoned'
          FROM pdf_working_copies WHERE id = ${c.id}`;
        purge = purgeEndedWorkingCopies({ ...e.deps, db: purgeDb }, e.store, { ids: [id] });
        await within(
          until(async () => deleted),
          "the purge deleted the upload and reached its last statement",
        );
      }
      return run();
    });
    try {
      const r = await reconcileViewerDocuments({ ...e.deps, db }, e.store, { log: silent, warn: silent });
      expect(r.unknownIds, "unknown when the known set was read").toContain(upload);
    } finally {
      finish();
    }
    await within(purge ?? Promise.resolve(), "the purge ended the row");
    expect(e.fake.documents.has(upload), "deleted at DWS").toBe(false);
    expect(await countUnknownDocuments(e.deps.db, e.provider), "a deleted document is not counted").toBe(0);
  });
});

describe("durable successor (R46 residue), purge order (R47), and reconciliation guards (R49, R35)", () => {
  it("recordSuccessorUpload failure before commit deletes the successor immediately at DWS and adopts the first replacement (R46)", async () => {
    const e = await env();
    const c = await opened(e, "recordSuccessorUpload rolled back");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    const uploaded: string[] = [];
    const deleted: string[] = [];
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        uploaded.push(id);
        return id;
      },
      delete: async (id) => {
        deleted.push(id);
        return e.store.delete(id);
      },
    });
    const r = await withTrigger(
      "UPDATE",
      `NEW.id = '${idToUuid(c.id)}' AND NEW.rekey_successor_external_id IS NOT NULL`,
      () => e.rekey(ids, { store }),
    );
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(uploaded).toHaveLength(2);
    const [first, successor] = uploaded as [string, string];
    expect(deleted, "successor deleted immediately at DWS").toContain(successor);
    expect(e.fake.documents.has(successor), "successor is gone at DWS").toBe(false);
    const live = await liveRowOf(c.item.id);
    expect(live?.external_id, "cut over onto first replacement").toBe(first);
    expect((await endsOf(c.item.id)).at(-1)?.detail).toMatchObject({
      reason: "rekeyed",
      recentMarkupMayBeLost: true,
    });
    expect([...e.fake.documents.keys()]).toEqual([first]);
  });

  for (const cleanup of ["rekey", "purge"] as const) {
    it(`swap COMMIT unknown while DB stays out leaves rekey_successor_external_id durable, counted once, known to reconciliation, and cleaned up by ${cleanup} (R46 residue)`, async () => {
      const e = await env();
      const c = await opened(e, `durable successor survives db outage (${cleanup})`);
      e.fake.annotate(c.doc, { name: "unsaved" });
      const ids = await requestRekey(c.item.id);
      const uploaded: string[] = [];
      const store = drawsDuringFirstExport(e, c.doc, {
        upload: async (b, m) => {
          const id = await e.store.upload(b, m);
          uploaded.push(id);
          return id;
        },
      });
      let out = false;
      const db = new Proxy(e.deps.db, {
        get(target, prop) {
          if (prop === "transaction") {
            return (fn: (tx: never) => Promise<unknown>) =>
              target.transaction(async (tx) => {
                if (out) throw new Error("connection refused");
                const answer = await fn(tx as never);
                if (uploaded.length === 2 && answer === (true as never)) {
                  out = true;
                  throw new Error("connection lost at COMMIT");
                }
                return answer;
              });
          }
          if (prop === "execute") {
            return (...args: unknown[]) => {
              if (out) return Promise.reject(new Error("connection refused"));
              return (target.execute as (...a: unknown[]) => unknown)(...args);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const r = await rekeyWorkingCopies(
        { ...e.deps, db },
        { store, maxDocuments: 100, sessionTtlMs: SESSION_TTL_MS, ids, log: silent, error: silent },
      );
      expect(out).toBe(true);
      expect(r).toMatchObject({ kept: 1, rekeyed: 0, lost: 0 });
      const [first, successor] = uploaded as [string, string];
      const [row] = await t.handle.sql<{ recorded: string | null; successor: string | null }[]>`
        SELECT rekey_upload_external_id AS recorded, rekey_successor_external_id AS successor
        FROM pdf_working_copies WHERE id = ${c.id}`;
      expect(row).toEqual({ recorded: first, successor });

      // Simulate lease expiry after the outage so next claim / cap accounting / still-to-go see the dead move.
      await t.handle
        .sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second' WHERE id = ${c.id}`;

      // Three documents stored at DWS (c.doc, first, successor): counted once each in documentsOverCap.
      expect(await documentsOverCap(t.db, e.provider, 3, 0)).toBe(0);
      // Both first and successor are still to go.
      expect(await documentsStillToGo(t.db, e.provider)).toBe(2);
      // Known to reconciliation (neither is reported unknown or inserted into viewer_unknown_documents).
      const rec = await reconcileViewerDocuments(e.deps, e.store, {
        deleteUnknown: true,
        unknownMinAgeMs: 0,
        log: silent,
        warn: silent,
      });
      expect(rec.unknownIds).toEqual([]);
      expect(rec.unknownDeleted).toBe(0);
      expect(await countUnknownDocuments(t.db, e.provider)).toBe(0);

      if (cleanup === "rekey") {
        // Next claim deletes both first and successor before moving the copy cleanly.
        expect(await e.rekey(ids)).toMatchObject({ rekeyed: 1, lost: 0 });
        await purgeEndedWorkingCopies(e.deps, e.store);
        expect(e.fake.documents.has(first)).toBe(false);
        expect(e.fake.documents.has(successor)).toBe(false);
        const live = await liveRowOf(c.item.id);
        expect([...e.fake.documents.keys()]).toEqual([live?.external_id]);
      } else {
        // Deleting the item and purging deletes c.doc, first, and successor and clears both columns.
        await deleteItem(e.deps, c.w.alice, c.item.id);
        await purgeEndedWorkingCopies(e.deps, e.store);
        expect([...e.fake.documents.keys()]).toEqual([]);
        const [after] = await t.handle.sql<
          { state: string; ended: boolean; recorded: string | null; successor: string | null }[]
        >`
          SELECT state, ended_at IS NOT NULL AS ended,
                 rekey_upload_external_id AS recorded, rekey_successor_external_id AS successor
          FROM pdf_working_copies WHERE id = ${c.id}`;
        expect(after).toEqual({ state: "ended", ended: true, recorded: null, successor: null });
      }
    });
  }

  it("purgeEndedWorkingCopies deletes external_id first and marks the row ended before deleting replacements; a failed replacement delete stays ended and finishes via claimed.done without double-counting (R47)", async () => {
    const e = await env();
    const c = await opened(e, "R47 purge order");
    const recorded = e.fake.addExternalDocument();
    const successor = e.fake.addExternalDocument();
    await t.handle.sql`
      UPDATE pdf_working_copies
      SET end_requested_at = now(), end_reason = 'access_revoked',
          rekey_upload_external_id = ${recorded}, rekey_successor_external_id = ${successor}
      WHERE id = ${c.id}`;

    const deleteOrder: string[] = [];
    let stateWhenRecordedDeleteStarted: { state: string; ended: boolean } | null = null;
    const refusing: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        deleteOrder.push(id);
        if (id === recorded) {
          const [snap] = await t.handle.sql<{ state: string; ended: boolean }[]>`
            SELECT state, ended_at IS NOT NULL AS ended FROM pdf_working_copies WHERE id = ${c.id}`;
          stateWhenRecordedDeleteStarted = snap ?? null;
          throw new Error("DWS refuses recorded delete");
        }
        return e.store.delete(id);
      },
    };

    const firstPass = await purgeEndedWorkingCopies(e.deps, refusing, { ids: [c.id] });
    expect(firstPass).toMatchObject({ attempted: 1, failed: 1, deleted: 0 });
    expect(deleteOrder, "original deleted first, then recorded, then successor").toEqual([
      c.doc,
      recorded,
      successor,
    ]);
    expect(
      stateWhenRecordedDeleteStarted,
      "row is already state='ended' and ended_at IS NOT NULL before replacement delete runs",
    ).toEqual({ state: "ended", ended: true });
    expect(e.fake.documents.has(c.doc), "original deleted at DWS").toBe(false);
    expect(e.fake.documents.has(successor), "successor deleted and cleared even when recorded failed").toBe(
      false,
    );
    expect(e.fake.documents.has(recorded), "failed recorded stays at DWS for next run").toBe(true);

    const [mid] = await t.handle.sql<
      {
        state: string;
        ended: boolean;
        lease_id: string | null;
        recorded: string | null;
        successor: string | null;
        delete_attempts: number;
        last_error: string | null;
      }[]
    >`
      SELECT state, ended_at IS NOT NULL AS ended, lease_id,
             rekey_upload_external_id AS recorded, rekey_successor_external_id AS successor,
             delete_attempts, last_error
      FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(mid).toMatchObject({
      state: "ended",
      ended: true,
      lease_id: null,
      recorded,
      successor: null,
      delete_attempts: 1,
    });
    expect(mid?.last_error).toContain("DWS refuses recorded delete");
    // Only the failed replacement is counted in documentsOverCap (not the already-deleted original).
    expect(await documentsOverCap(t.db, e.provider, 1, 0)).toBe(0);

    // Next purge run deletes only recorded via claimed.done without touching c.doc again.
    const secondDeletes: string[] = [];
    const secondPass = await purgeEndedWorkingCopies(
      e.deps,
      {
        ...e.store,
        delete: async (id) => {
          secondDeletes.push(id);
          return e.store.delete(id);
        },
      },
      { ids: [c.id] },
    );
    expect(secondPass).toMatchObject({ attempted: 1, deleted: 1, failed: 0 });
    expect(secondDeletes).toEqual([recorded]);
    expect(e.fake.documents.has(recorded)).toBe(false);
    const [afterSecond] = await t.handle.sql<{ delete_attempts: number }[]>`
      SELECT delete_attempts FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(afterSecond?.delete_attempts, "exactly one attempt counted per purge pass").toBe(2);
    expect(await documentsOverCap(t.db, e.provider, 0, 0)).toBe(0);
  });

  it("purgeEndedWorkingCopies leaves the row pending when deleting external_id fails (R47)", async () => {
    const e = await env();
    const c = await opened(e, "R47 original delete fails");
    const recorded = e.fake.addExternalDocument();
    await t.handle.sql`
      UPDATE pdf_working_copies
      SET end_requested_at = now(), end_reason = 'access_revoked', rekey_upload_external_id = ${recorded}
      WHERE id = ${c.id}`;
    const deleted: string[] = [];
    const refusing: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        deleted.push(id);
        if (id === c.doc) throw new Error("original delete failed");
        return e.store.delete(id);
      },
    };
    const r = await purgeEndedWorkingCopies(e.deps, refusing, { ids: [c.id] });
    expect(r).toMatchObject({ attempted: 1, failed: 1 });
    expect(deleted, "stops after original fails; does not touch replacement yet").toEqual([c.doc]);
    const [row] = await t.handle.sql<
      { state: string; ended: boolean; recorded: string | null }[]
    >`SELECT state, ended_at IS NOT NULL AS ended, rekey_upload_external_id AS recorded
      FROM pdf_working_copies WHERE id = ${c.id}`;
    expect(row).toEqual({ state: "ready", ended: false, recorded });
  });

  for (const mode of ["claimed", "deleted"] as const) {
    it(`recordUpload refuses when reconciliation has already ${mode === "claimed" ? "claimed the upload for deletion" : "deleted the upload"} (R49 other order)`, async () => {
      const e = await env();
      const c = await opened(e, `R49 other order recordUpload (${mode})`);
      e.fake.annotate(c.doc, { name: "unsaved" });
      const ids = await requestRekey(c.item.id);
      let uploadedId = "";
      const store: WorkingCopyStore = {
        ...e.store,
        upload: async (b, m) => {
          uploadedId = await e.store.upload(b, m);
          if (mode === "claimed") {
            await t.handle.sql`
              INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at, lease_id, lease_until)
              VALUES (${e.provider}, ${uploadedId}, now(), 'reconcile-lease', clock_timestamp() + interval '3 minutes')`;
          } else {
            await e.store.delete(uploadedId);
            await t.handle.sql`
              INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at, gone_at, deleted_by_hub_at)
              VALUES (${e.provider}, ${uploadedId}, now(), now(), now())`;
          }
          return uploadedId;
        },
      };
      const errors: string[] = [];
      const r = await e.rekey(ids, { store, error: (l) => errors.push(l) });
      expect(r, "keeps the working copy instead of adopting a document being deleted").toMatchObject({
        kept: 1,
        rekeyed: 0,
        lost: 0,
      });
      expect(
        errors.some((l) =>
          l.includes("is kept (reconciliation already claimed or deleted the replacement upload)"),
        ),
        "logs kept reason for claimed_by_reconciliation",
      ).toBe(true);
      expect(
        errors.some((l) => l.includes("read as missing")),
        "must not claim read as missing for claimed_by_reconciliation",
      ).toBe(false);
      const [row] = await t.handle.sql<
        { external_id: string; recorded: string | null; end_requested_at: Date | null }[]
      >`
        SELECT external_id, rekey_upload_external_id AS recorded, end_requested_at
        FROM pdf_working_copies WHERE id = ${c.id}`;
      expect(row).toEqual({ external_id: c.doc, recorded: null, end_requested_at: null });
      const orphans = await t.handle.sql<{ id: string }[]>`
        SELECT id FROM pdf_working_copies WHERE provider = ${e.provider} AND external_id = ${uploadedId}`;
      expect(orphans, "must not call giveUpUpload/insert an orphan row").toEqual([]);
      expect(e.fake.doc(c.doc).annotations.map((x) => x.name)).toContain("unsaved");
    });
  }

  for (const stage of ["recordSuccessorUpload", "replaceUpload"] as const) {
    it(`${stage} refuses to adopt a successor already claimed for deletion by reconciliation and adopts first instead (R49 other order)`, async () => {
      const e = await env();
      const c = await opened(e, `R49 other order ${stage}`);
      e.fake.annotate(c.doc, { name: "unsaved" });
      const ids = await requestRekey(c.item.id);
      const uploaded: string[] = [];
      const deleted: string[] = [];
      const store = drawsDuringFirstExport(e, c.doc, {
        upload: async (b, m) => {
          const id = await e.store.upload(b, m);
          uploaded.push(id);
          if (stage === "recordSuccessorUpload" && uploaded.length === 2) {
            await t.handle.sql`
              INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at, lease_id, lease_until)
              VALUES (${e.provider}, ${id}, now(), 'reconcile-lease', clock_timestamp() + interval '3 minutes')`;
          }
          return id;
        },
        delete: async (id) => {
          deleted.push(id);
          return e.store.delete(id);
        },
      });
      let injectedBeforeReplace = false;
      const db =
        stage === "replaceUpload"
          ? interceptQueries(e.deps.db, async (text, run) => {
              if (!injectedBeforeReplace && uploaded.length === 2 && text.includes("FOR KEY SHARE")) {
                injectedBeforeReplace = true;
                const succ = uploaded[1] as string;
                await t.handle.sql`
                  INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at, lease_id, lease_until)
                  VALUES (${e.provider}, ${succ}, now(), 'reconcile-lease', clock_timestamp() + interval '3 minutes')
                  ON CONFLICT (provider, external_id) DO UPDATE
                  SET gone_at = NULL, deleted_by_hub_at = NULL,
                      lease_id = 'reconcile-lease', lease_until = clock_timestamp() + interval '3 minutes'`;
              }
              return run();
            })
          : e.deps.db;
      const r = await rekeyWorkingCopies(
        { ...e.deps, db },
        { store, maxDocuments: 100, sessionTtlMs: SESSION_TTL_MS, ids, log: silent, error: silent },
      );
      expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
      const [first, successor] = uploaded as [string, string];
      if (stage === "replaceUpload") expect(injectedBeforeReplace).toBe(true);
      const live = await liveRowOf(c.item.id);
      expect(live?.external_id, "cut over onto first, never onto successor").toBe(first);
      expect(deleted, "did not delete reconciliation-owned successor").not.toContain(successor);
      const [oldRow] = await t.handle.sql<{ successor: string | null }[]>`
        SELECT rekey_successor_external_id AS successor FROM pdf_working_copies WHERE id = ${c.id}`;
      expect(oldRow?.successor, "rekey_successor_external_id is cleared").toBeNull();
      const orphans = await t.handle.sql<{ id: string }[]>`
        SELECT id FROM pdf_working_copies WHERE provider = ${e.provider} AND external_id = ${successor}`;
      expect(orphans, "no orphan row created for reconciliation-owned successor").toEqual([]);
    });
  }

  it("replaceUpload ambiguous COMMIT on claimed_by_reconciliation is treated as unknown and does not call store.delete(successor)", async () => {
    const e = await env();
    const c = await opened(e, "replaceUpload claimed_by_reconciliation unknown commit");
    e.fake.annotate(c.doc, { name: "unsaved" });
    const ids = await requestRekey(c.item.id);
    const uploaded: string[] = [];
    const deleted: string[] = [];
    const store = drawsDuringFirstExport(e, c.doc, {
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        uploaded.push(id);
        return id;
      },
      delete: async (id) => {
        deleted.push(id);
        return e.store.delete(id);
      },
    });
    let injected = false;
    let lostCommit = false;
    const intercepted = interceptQueries(e.deps.db, async (text, run) => {
      if (!injected && uploaded.length === 2 && text.includes("FOR KEY SHARE")) {
        injected = true;
        const succ = uploaded[1] as string;
        await t.handle.sql`
          INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at, lease_id, lease_until)
          VALUES (${e.provider}, ${succ}, now(), 'reconcile-lease', clock_timestamp() + interval '3 minutes')
          ON CONFLICT (provider, external_id) DO UPDATE
          SET gone_at = NULL, deleted_by_hub_at = NULL,
              lease_id = 'reconcile-lease', lease_until = clock_timestamp() + interval '3 minutes'`;
      }
      return run();
    });
    const db = new Proxy(intercepted, {
      get(target, prop) {
        if (prop === "transaction") {
          return (fn: (tx: never) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              const answer = await fn(tx as never);
              if (uploaded.length === 2 && answer === "claimed_by_reconciliation" && !lostCommit) {
                lostCommit = true;
                throw new Error("connection lost at COMMIT");
              }
              return answer;
            });
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const r = await rekeyWorkingCopies(
      { ...e.deps, db },
      { store, maxDocuments: 100, sessionTtlMs: SESSION_TTL_MS, ids, log: silent, error: silent },
    );
    expect(injected).toBe(true);
    expect(lostCommit).toBe(true);
    expect(r).toMatchObject({ kept: 1, rekeyed: 0, lost: 0 });
    const [, successor] = uploaded as [string, string];
    expect(
      deleted,
      "caller must not call store.delete(successor) directly when claimed_by_reconciliation commit is ambiguous",
    ).not.toContain(successor);
  });

  it("recordUpload atomically stamps gone_at on an unclaimed viewer_unknown_documents row (R49 & R35)", async () => {
    const e = await env();
    const c = await opened(e, "recordUpload stamps gone_at");
    const ids = await requestRekey(c.item.id);
    let uploadedId = "";
    let goneAfterRecord: boolean | null = null;
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        uploadedId = await e.store.upload(b, m);
        await t.handle.sql`
          INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
          VALUES (${e.provider}, ${uploadedId}, now())`;
        return uploadedId;
      },
      instantJson: async (id, o) => {
        if (uploadedId && goneAfterRecord === null) {
          const [u] = await t.handle.sql<{ gone: boolean }[]>`
            SELECT gone_at IS NOT NULL AS gone FROM viewer_unknown_documents
            WHERE provider = ${e.provider} AND external_id = ${uploadedId}`;
          goneAfterRecord = u?.gone ?? false;
        }
        return e.store.instantJson(id, o);
      },
    };
    const r = await e.rekey(ids, { store });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(goneAfterRecord, "viewer_unknown_documents.gone_at stamped atomically by recordUpload").toBe(true);
  });

  for (const col of ["rekey_upload_external_id", "rekey_successor_external_id"] as const) {
    it(`reconcileViewerDocuments unknown-insert guard excludes ${col} recorded after the known set was read (R35)`, async () => {
      const e = await env();
      const c = await opened(e, `R35 insert guard ${col}`);
      const replacement = e.fake.addExternalDocument(new Date(Date.now() - 3_600_000));
      let recordedBeforeInsert = false;
      const db = interceptQueries(e.deps.db, async (text, run) => {
        if (!recordedBeforeInsert && text.includes("INSERT INTO viewer_unknown_documents")) {
          recordedBeforeInsert = true;
          if (col === "rekey_upload_external_id") {
            await t.handle.sql`
              UPDATE pdf_working_copies SET rekey_upload_external_id = ${replacement} WHERE id = ${c.id}`;
          } else {
            await t.handle.sql`
              UPDATE pdf_working_copies SET rekey_successor_external_id = ${replacement} WHERE id = ${c.id}`;
          }
        }
        return run();
      });
      const r = await reconcileViewerDocuments({ ...e.deps, db }, e.store, {
        deleteUnknown: true,
        unknownMinAgeMs: 0,
        log: silent,
        warn: silent,
      });
      expect(recordedBeforeInsert).toBe(true);
      expect(r.unknownIds).toContain(replacement);
      expect(r.unknownDeleted).toBe(0);
      expect(e.fake.documents.has(replacement)).toBe(true);
      const unknownRows = await t.handle.sql<{ external_id: string }[]>`
        SELECT external_id FROM viewer_unknown_documents
        WHERE provider = ${e.provider} AND external_id = ${replacement}`;
      expect(unknownRows, `${col} was excluded by the INSERT NOT EXISTS guard`).toEqual([]);
    });
  }

  it("reconcileViewerDocuments delete-claim guard skips rekey_successor_external_id recorded after the known set was read (R49 & R46)", async () => {
    const e = await env();
    const c = await opened(e, "R49 delete-claim guard successor");
    const successor = e.fake.addExternalDocument(new Date(Date.now() - 3_600_000));
    let recordedBeforeClaim = false;
    const db = interceptQueries(e.deps.db, async (text, run) => {
      if (!recordedBeforeClaim && text.includes("UPDATE viewer_unknown_documents u SET lease_id")) {
        recordedBeforeClaim = true;
        await t.handle.sql`
          UPDATE pdf_working_copies
          SET rekey_successor_external_id = ${successor}, lease_id = 'a-live-move',
              lease_until = now() + interval '3 minutes', lease_purpose = 'rekey'
          WHERE id = ${c.id}`;
      }
      return run();
    });
    const r = await reconcileViewerDocuments({ ...e.deps, db }, e.store, {
      deleteUnknown: true,
      unknownMinAgeMs: 0,
      log: silent,
      warn: silent,
    });
    expect(recordedBeforeClaim).toBe(true);
    expect(r.unknownDeleted).toBe(0);
    expect(e.fake.documents.has(successor), "durable successor is not deleted by reconciliation").toBe(true);
  });

  it("priorUploads cleanup log distinguishes deleted vs handed-off orphans when delete fails", async () => {
    const e = await env();
    const c1 = await opened(e, "prior upload delete succeeds");
    const dead1 = await diedAfterRecord(e, c1);
    const deletedLogs: string[] = [];
    expect(await e.rekey(dead1.ids, { log: (l) => deletedLogs.push(l) })).toMatchObject({
      rekeyed: 1,
      lost: 0,
    });
    expect(
      deletedLogs.some((l) => l.includes(`deleted the replacement a dead move left (${dead1.recorded})`)),
      "logs deleted when store.delete succeeds",
    ).toBe(true);
    expect(
      deletedLogs.some((l) => l.includes("handed off the replacement a dead move left")),
      "does not log handed off when store.delete succeeds",
    ).toBe(false);

    const c2 = await opened(e, "prior upload delete fails");
    const dead2 = await diedAfterRecord(e, c2);
    const refusing: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        if (id === dead2.recorded) throw new Error("DWS refuses this delete");
        return e.store.delete(id);
      },
    };
    const handedOffLogs: string[] = [];
    expect(await e.rekey(dead2.ids, { store: refusing, log: (l) => handedOffLogs.push(l) })).toMatchObject({
      rekeyed: 1,
      lost: 0,
    });
    expect(
      handedOffLogs.some((l) =>
        l.includes(
          `handed off the replacement a dead move left (${dead2.recorded}) as an orphan for the sweep`,
        ),
      ),
      "logs handed off as orphan when store.delete fails",
    ).toBe(true);
    expect(
      handedOffLogs.some((l) => l.includes(`deleted the replacement a dead move left (${dead2.recorded})`)),
      "must not log deleted when store.delete failed",
    ).toBe(false);
    await purgeEndedWorkingCopies(e.deps, e.store);
    expect(e.fake.documents.has(dead2.recorded), "handed-off orphan is deleted by sweep").toBe(false);
  });
});
