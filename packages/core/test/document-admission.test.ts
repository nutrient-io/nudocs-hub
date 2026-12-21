// Unified document admission under lockCap, single-snapshot atomic counters, statement_timestamp()
// clock semantics, and makeRoom / uploadInto / createInto admission guards (M4 Document Admission:
// R10, R23, R34/R48, R35, R36, and PgBouncer transaction mode).
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { newId } from "../src/ids.js";
import {
  type CoreDeps,
  DwsViewerClient,
  deleteItem,
  openViewerDocument,
  openWorkingCopy,
  publishItem,
  rekeyWorkingCopies,
  type UserPrincipal,
  ViewerProviderError,
  type WorkingCopyStore,
} from "../src/index.js";
import {
  admissionState,
  deletesInFlight,
  documentsOverCap,
  lockCap,
  makeRoom,
} from "../src/services/viewer-documents.js";
import { documentsStillToGo } from "../src/services/working-copies.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import {
  bytes,
  createTestDatabase,
  interceptQueries,
  makeOrg,
  memoryDeps,
  useTestDatabase,
  VIAS,
  type Via,
} from "./helpers.js";

const t = useTestDatabase();
const fakes: FakeDws[] = [];
afterAll(async () => {
  for (const f of fakes) await f.stop();
});

const silent = () => {};
const SESSION_TTL_MS = 3_600_000;
const pdf = (label: string) => bytes(`%PDF-1.7\n% ${label}\n%%EOF\n`);

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function env(
  opts: {
    db?: CoreDeps["db"];
    maxDocuments?: number;
    maxWorkingCopies?: number;
    protectOpenedWithinMs?: number;
    fakeMaxDocuments?: number;
  } = {},
) {
  const db = opts.db ?? t.db;
  const fake = await startFakeDws(
    opts.fakeMaxDocuments !== undefined ? { maxDocuments: opts.fakeMaxDocuments } : {},
  );
  fakes.push(fake);
  const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
  const provider = `adm_${randomBytes(4).toString("hex")}`;
  const store: WorkingCopyStore = {
    provider,
    upload: (b, m) => client.upload(b, m),
    delete: (id) => client.delete(id),
    list: () => client.list(),
    exportPdf: (id, o) => client.exportPdf(id, o),
    instantJson: (id, o) => client.instantJson(id, o),
  };
  const maxDocuments = opts.maxDocuments ?? 100;
  const maxWorkingCopies = opts.maxWorkingCopies ?? 2;
  const protectOpenedWithinMs = opts.protectOpenedWithinMs ?? SESSION_TTL_MS;
  const deps: CoreDeps = {
    ...memoryDeps(db),
    viewerStore: store,
    viewerLimits: { maxDocuments, sessionTtlMs: SESSION_TTL_MS },
  };
  const sessions: { kind: "view" | "edit"; externalId: string }[] = [];

  const publishPdf = (who: UserPrincipal, title: string) =>
    publishItem(deps, who, {
      kind: "pdf",
      title,
      bytes: pdf(title),
      mediaType: "application/pdf",
    });

  const view = (
    who: UserPrincipal,
    itemId: string,
    o: {
      deps?: CoreDeps;
      store?: WorkingCopyStore;
      maxDocuments?: number;
      protectOpenedWithinMs?: number;
      leaseMs?: number;
    } = {},
  ) =>
    openViewerDocument(o.deps ?? deps, who, itemId, null, {
      store: o.store ?? store,
      maxDocuments: o.maxDocuments ?? maxDocuments,
      protectOpenedWithinMs: o.protectOpenedWithinMs ?? protectOpenedWithinMs,
      dataClasses: ["working", "confidential"],
      log: silent,
      pollMs: 20,
      ...(o.leaseMs !== undefined ? { leaseMs: o.leaseMs } : {}),
      accept: () => {},
      session: async (externalId) => {
        sessions.push({ kind: "view", externalId });
        return { token: `view-${externalId}` };
      },
    });

  const edit = (
    who: UserPrincipal,
    itemId: string,
    o: {
      deps?: CoreDeps;
      store?: WorkingCopyStore;
      maxDocuments?: number;
      maxWorkingCopies?: number;
      sessionTtlMs?: number;
      leaseMs?: number;
    } = {},
  ) =>
    openWorkingCopy(o.deps ?? deps, who, itemId, {
      store: o.store ?? store,
      maxDocuments: o.maxDocuments ?? maxDocuments,
      maxWorkingCopies: o.maxWorkingCopies ?? maxWorkingCopies,
      sessionTtlMs: o.sessionTtlMs ?? SESSION_TTL_MS,
      dataClasses: ["working", "confidential"],
      log: silent,
      error: silent,
      pollMs: 20,
      ...(o.leaseMs !== undefined ? { leaseMs: o.leaseMs } : {}),
      accept: () => {},
      session: async (externalId) => {
        sessions.push({ kind: "edit", externalId });
        return { token: `edit-${externalId}` };
      },
      auditDetail: () => ({ provider: "dws" }),
    });

  const rekey = (ids: string[], o: Partial<Parameters<typeof rekeyWorkingCopies>[1]> = {}) =>
    rekeyWorkingCopies(deps, {
      store,
      maxDocuments,
      sessionTtlMs: SESSION_TTL_MS,
      ids,
      log: silent,
      error: silent,
      ...o,
    });

  return { fake, client, store, provider, deps, sessions, publishPdf, view, edit, rekey };
}

describe("R10: unified pre-send admission under lockCap", () => {
  it("viewer cache uploadInto passing makeRoom before a re-key claim rejects as quota under lockCap without uploading, so the move keeps its markup", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 2, fakeMaxDocuments: 2 });
    const w = await makeOrg(t.db, ["alice"]);
    const wc = await e.publishPdf(w.alice, "r10-view-wc");
    const cached = await e.publishPdf(w.alice, "r10-view-cache");

    const openedWc = await e.edit(w.alice, wc.item.id);
    const wcDoc = e.sessions.at(-1)?.externalId as string;
    e.fake.annotate(wcDoc, { name: "unsaved-r10-view" });

    // Gate uploadInto right after makeRoom (during blobs.get), before pre-send admission.
    const inBlobRead = deferred();
    const releaseBlobRead = deferred();
    const gatedDeps: CoreDeps = {
      ...e.deps,
      blobs: {
        ...e.deps.blobs,
        get: async (ref) => {
          inBlobRead.resolve();
          await releaseBlobRead.promise;
          return e.deps.blobs.get(ref);
        },
      },
    };
    let cacheUploads = 0;
    const cacheStore: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        cacheUploads++;
        return e.store.upload(b, m);
      },
    };

    const viewing = e
      .view(w.alice, cached.item.id, { deps: gatedDeps, store: cacheStore })
      .catch((err) => err);
    await inBlobRead.promise;

    // Now request and claim a re-key while uploadInto is paused between makeRoom and pre-send admission.
    await t.handle.sql`
      UPDATE pdf_working_copies SET rekey_requested_at = now() WHERE id = ${openedWc.workingCopy.id}`;
    const rekeyClaimed = deferred();
    const releaseRekey = deferred();
    const rekeyStore: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        rekeyClaimed.resolve();
        await releaseRekey.promise;
        return e.store.instantJson(id, o);
      },
    };
    const moving = e.rekey([openedWc.workingCopy.id], { store: rekeyStore });
    await rekeyClaimed.promise;

    // Release uploadInto: its pre-send transaction under lockCap must see the live re-key lease,
    // free its uploading row atomically, and reject as quota WITHOUT calling store.upload.
    releaseBlobRead.resolve();
    const err = await viewing;
    expect(err).toBeInstanceOf(ViewerProviderError);
    expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((err as Error).message).toContain("held for a PDF working copy being moved");
    expect(cacheUploads, "uploadInto must not call store.upload when rejected under lockCap").toBe(0);

    const [cacheRow] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE item_id = ${cached.item.id}`;
    expect(cacheRow).toEqual({ state: "deleted", delete_reason: "upload_failed" });

    // The re-key finishes with the spare slot intact and preserves unsaved markup.
    releaseRekey.resolve();
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
    const [liveWc] = await t.handle.sql<{ external_id: string }[]>`
      SELECT external_id FROM pdf_working_copies
      WHERE item_id = ${wc.item.id} AND end_requested_at IS NULL AND state = 'ready'`;
    expect(e.fake.doc(liveWc?.external_id as string).annotations.map((a) => a.name)).toEqual([
      "unsaved-r10-view",
    ]);
  });

  it("working-copy createInto passing makeRoom before a re-key claim rejects as quota under lockCap without uploading, so the move keeps its markup", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 2, fakeMaxDocuments: 2 });
    const w = await makeOrg(t.db, ["alice"]);
    const wc1 = await e.publishPdf(w.alice, "r10-create-wc1");
    const wc2 = await e.publishPdf(w.alice, "r10-create-wc2");

    const opened1 = await e.edit(w.alice, wc1.item.id);
    const wc1Doc = e.sessions.at(-1)?.externalId as string;
    e.fake.annotate(wc1Doc, { name: "unsaved-r10-create" });

    // Gate createInto for wc2 right after makeRoom (during blobs.get), before pre-send admission.
    const inBlobRead = deferred();
    const releaseBlobRead = deferred();
    const gatedDeps: CoreDeps = {
      ...e.deps,
      blobs: {
        ...e.deps.blobs,
        get: async (ref) => {
          inBlobRead.resolve();
          await releaseBlobRead.promise;
          return e.deps.blobs.get(ref);
        },
      },
    };
    let wc2Uploads = 0;
    const wc2Store: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        wc2Uploads++;
        return e.store.upload(b, m);
      },
    };

    const creating = e.edit(w.alice, wc2.item.id, { deps: gatedDeps, store: wc2Store }).catch((err) => err);
    await inBlobRead.promise;

    // Claim re-key on wc1 while wc2 is paused after makeRoom.
    await t.handle.sql`
      UPDATE pdf_working_copies SET rekey_requested_at = now() WHERE id = ${opened1.workingCopy.id}`;
    const rekeyClaimed = deferred();
    const releaseRekey = deferred();
    const rekeyStore: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        rekeyClaimed.resolve();
        await releaseRekey.promise;
        return e.store.instantJson(id, o);
      },
    };
    const moving = e.rekey([opened1.workingCopy.id], { store: rekeyStore });
    await rekeyClaimed.promise;

    releaseBlobRead.resolve();
    const err = await creating;
    expect(err).toBeInstanceOf(ViewerProviderError);
    expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((err as Error).message).toContain("held for a PDF working copy being moved");
    expect(wc2Uploads, "createInto must not call store.upload when rejected under lockCap").toBe(0);

    const [wc2Row] = await t.handle.sql<{ state: string; end_reason: string | null }[]>`
      SELECT state, end_reason FROM pdf_working_copies WHERE item_id = ${wc2.item.id}`;
    expect(wc2Row).toEqual({ state: "ended", end_reason: "create_failed" });

    releaseRekey.resolve();
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
    const [liveWc1] = await t.handle.sql<{ external_id: string }[]>`
      SELECT external_id FROM pdf_working_copies
      WHERE item_id = ${wc1.item.id} AND end_requested_at IS NULL AND state = 'ready'`;
    expect(e.fake.doc(liveWc1?.external_id as string).annotations.map((a) => a.name)).toEqual([
      "unsaved-r10-create",
    ]);
  });

  it("createInto renews its live lease before pre-send admissionState so expiry between SELECT and admissionState cannot undercount the row and exceed maxDocuments", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 2, fakeMaxDocuments: 2 });
    const w = await makeOrg(t.db, ["alice"]);
    const wc1 = await e.publishPdf(w.alice, "r10-renew-before-adm-1");
    const wc2 = await e.publishPdf(w.alice, "r10-renew-before-adm-2");

    const opened1 = await e.edit(w.alice, wc1.item.id);
    const wc1Doc = e.sessions.at(-1)?.externalId as string;
    e.fake.annotate(wc1Doc, { name: "unsaved-renew-order" });

    // Gate createInto for wc2 during blobs.get, after makeRoom and before pre-send admission.
    const inBlobRead = deferred();
    const releaseBlobRead = deferred();
    let sawPreSendSelect = false;
    let delayedBeforeAdmission = false;
    const gatedDb = interceptQueries(e.deps.db, async (text, run) => {
      if (!sawPreSendSelect && text.includes("lease_until > clock_timestamp() AS current")) {
        sawPreSendSelect = true;
        // Shrink wc2's lease right before pre-send SELECT ... FOR UPDATE so mine.current is true
        // now, yet would expire during the 250ms pause before admissionState unless renewed first.
        await t.handle.sql`
          UPDATE pdf_working_copies
          SET lease_until = clock_timestamp() + interval '150 milliseconds'
          WHERE item_id = ${wc2.item.id} AND state = 'creating'`;
      } else if (
        sawPreSendSelect &&
        !delayedBeforeAdmission &&
        text.includes("FROM viewer_unknown_documents u")
      ) {
        delayedBeforeAdmission = true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return run();
    });
    const gatedDeps: CoreDeps = {
      ...e.deps,
      db: gatedDb,
      blobs: {
        ...e.deps.blobs,
        get: async (ref) => {
          inBlobRead.resolve();
          await releaseBlobRead.promise;
          return e.deps.blobs.get(ref);
        },
      },
    };
    let wc2Uploads = 0;
    const wc2Store: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        wc2Uploads++;
        return e.store.upload(b, m);
      },
    };

    const creating = e
      .edit(w.alice, wc2.item.id, { deps: gatedDeps, store: wc2Store, leaseMs: 60_000 })
      .catch((err) => err);
    await inBlobRead.promise;

    // Claim re-key on wc1 while wc2 is paused after makeRoom (wc1 + live rekey = 2 = maxDocuments).
    await t.handle.sql`
      UPDATE pdf_working_copies SET rekey_requested_at = now() WHERE id = ${opened1.workingCopy.id}`;
    const rekeyClaimed = deferred();
    const releaseRekey = deferred();
    const rekeyStore: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        rekeyClaimed.resolve();
        await releaseRekey.promise;
        return e.store.instantJson(id, o);
      },
    };
    const moving = e.rekey([opened1.workingCopy.id], { store: rekeyStore });
    await rekeyClaimed.promise;

    releaseBlobRead.resolve();
    const err = await creating;
    expect(sawPreSendSelect).toBe(true);
    expect(delayedBeforeAdmission).toBe(true);
    expect(err).toBeInstanceOf(ViewerProviderError);
    expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((err as Error).message).toContain("held for a PDF working copy being moved");
    expect(wc2Uploads, "createInto must count its renewed row in admissionState and never upload").toBe(0);

    const [wc2Row] = await t.handle.sql<{ state: string; end_reason: string | null }[]>`
      SELECT state, end_reason FROM pdf_working_copies WHERE item_id = ${wc2.item.id}`;
    expect(wc2Row).toEqual({ state: "ended", end_reason: "create_failed" });

    releaseRekey.resolve();
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.documents.size).toBeLessThanOrEqual(2);
  });

  it("createInto whose lease expires before send ends create_abandoned and throws limit or quota without calling store.upload", async () => {
    for (const mode of ["limit", "quota"] as const) {
      const e = await env({
        maxDocuments: mode === "quota" ? 1 : 3,
        maxWorkingCopies: mode === "limit" ? 1 : 3,
      });
      const w = await makeOrg(t.db, ["alice"]);
      const first = await e.publishPdf(w.alice, `r10-exp-${mode}-1`);
      const other = await e.publishPdf(w.alice, `r10-exp-${mode}-2`);

      const inBlobRead = deferred();
      const releaseBlobRead = deferred();
      const gatedDeps: CoreDeps = {
        ...e.deps,
        blobs: {
          ...e.deps.blobs,
          get: async (ref) => {
            inBlobRead.resolve();
            await releaseBlobRead.promise;
            return e.deps.blobs.get(ref);
          },
        },
      };
      let uploads = 0;
      const store: WorkingCopyStore = {
        ...e.store,
        upload: async (b, m) => {
          uploads++;
          return e.store.upload(b, m);
        },
      };

      const creating = e.edit(w.alice, first.item.id, { deps: gatedDeps, store }).catch((err) => err);
      await inBlobRead.promise;

      // Expire the create's lease before pre-send admission and fill the target cap.
      await t.handle.sql`
        UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
        WHERE item_id = ${first.item.id} AND state = 'creating'`;
      if (mode === "limit") await e.edit(w.alice, other.item.id);
      else await e.view(w.alice, other.item.id);

      releaseBlobRead.resolve();
      const err = await creating;
      expect(uploads, `no store.upload when ${mode} cap is full after pre-send lease expiry`).toBe(0);
      if (mode === "limit") expect(err).toMatchObject({ reason: "limit" });
      else expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });

      const [row] = await t.handle.sql<{ state: string; end_reason: string | null }[]>`
        SELECT state, end_reason FROM pdf_working_copies WHERE item_id = ${first.item.id}`;
      expect(row).toEqual({ state: "ended", end_reason: "create_abandoned" });
    }
  });

  it("concurrent uploadInto and late createInto serialized on lockCap never exceed maxDocuments", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 2, protectOpenedWithinMs: SESSION_TTL_MS });
    const w = await makeOrg(t.db, ["alice"]);
    const base = await e.publishPdf(w.alice, "r10-race-base");
    const wcItem = await e.publishPdf(w.alice, "r10-race-wc");
    const viewItem = await e.publishPdf(w.alice, "r10-race-view");

    // Occupy 1 of 2 slots with a protected cached document.
    await e.view(w.alice, base.item.id);

    // Let wcItem upload its document, then pause in instantJson while its lease expires.
    const wcUploaded = deferred();
    const releaseWc = deferred();
    let wcReads = 0;
    const wcStore: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        const out = await e.store.instantJson(id, o);
        if (++wcReads === 1) {
          await t.handle.sql`
            UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
            WHERE item_id = ${wcItem.item.id} AND state = 'creating'`;
          wcUploaded.resolve();
          await releaseWc.promise;
        }
        return out;
      },
    };

    const wcOp = e.edit(w.alice, wcItem.item.id, { store: wcStore }).catch((err) => err);
    await wcUploaded.promise;

    // Let viewItem pass makeRoom (wcItem's lease is expired, so base + viewItem = 2 <= 2) and pause
    // in blobs.get right before its pre-send lockCap transaction.
    const viewInBlob = deferred();
    const releaseViewBlob = deferred();
    const viewDeps: CoreDeps = {
      ...e.deps,
      blobs: {
        ...e.deps.blobs,
        get: async (ref) => {
          viewInBlob.resolve();
          await releaseViewBlob.promise;
          return e.deps.blobs.get(ref);
        },
      },
    };
    const viewOp = e.view(w.alice, viewItem.item.id, { deps: viewDeps }).catch((err) => err);
    await viewInBlob.promise;

    // Now hold lockCap on an external connection so viewItem's pre-send admission and wcItem's
    // final recording transaction both queue directly behind lockCap and serialize back-to-back.
    const capHeld = deferred();
    const releaseCap = deferred();
    const holder = t.db.transaction(async (tx) => {
      await lockCap(tx, e.provider);
      capHeld.resolve();
      await releaseCap.promise;
    });
    await capHeld.promise;
    releaseViewBlob.resolve();
    releaseWc.resolve();

    // Wait until both competing transactions are blocked on the provider advisory lock, then release.
    try {
      await expect
        .poll(
          async () => {
            const [r] = await t.handle.sql<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
            return r?.n ?? 0;
          },
          { timeout: 3_000, interval: 10 },
        )
        .toBeGreaterThanOrEqual(2);
    } finally {
      releaseCap.resolve();
      await holder;
    }

    const [viewRes, wcRes] = await Promise.all([viewOp, wcOp]);
    const viewWon = !(viewRes instanceof Error);
    const wcWon = !(wcRes instanceof Error);
    expect(
      Number(viewWon) + Number(wcWon),
      "at most one competitor wins the single remaining slot",
    ).toBeLessThanOrEqual(1);
    expect(
      e.fake.documents.size,
      "stored documents at provider never exceed maxDocuments",
    ).toBeLessThanOrEqual(2);
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBeLessThanOrEqual(0);
  });

  it("late-finishing uploadInto after lease expiry does not promote live when another uploadInto took the slot, deletes its orphan, and rejects as quota", async () => {
    const e = await env({ maxDocuments: 1, protectOpenedWithinMs: SESSION_TTL_MS });
    const w = await makeOrg(t.db, ["alice"]);
    const lateItem = await e.publishPdf(w.alice, "r10-late-upload-loser");
    const winnerItem = await e.publishPdf(w.alice, "r10-late-upload-winner");

    const lateUploaded = deferred<string>();
    const releaseLate = deferred();
    let captured = false;
    const lateStore: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        if (!captured) {
          captured = true;
          // Expire the uploading row's lease while store.upload is still returning.
          await t.handle.sql`
            UPDATE viewer_documents SET lease_until = now() - interval '1 second'
            WHERE item_id = ${lateItem.item.id} AND state = 'uploading'`;
          lateUploaded.resolve(id);
          await releaseLate.promise;
        }
        return id;
      },
    };

    const lateOp = e.view(w.alice, lateItem.item.id, { store: lateStore }).catch((err) => err);
    const lateExternalId = await lateUploaded.promise;

    // Winner claims the sole slot legitimately while lateItem's lease is expired.
    const winner = await e.view(w.alice, winnerItem.item.id);
    expect(winner.uploaded).toBe(true);

    // Simulate reconciliation having recorded lateItem's unrecorded upload as an unknown document
    // before lateItem's post-upload recording transaction runs.
    await t.handle.sql`
      INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
      VALUES (${e.provider}, ${lateExternalId}, now())`;

    // Release lateItem: its post-upload transaction under lockCap must see !current and over > 0,
    // mark its row orphaned_upload (never live 'ready'), mark viewer_unknown_documents gone_at,
    // purge its upload at the fake provider, and reject as quota.
    releaseLate.resolve();
    const err = await lateOp;
    expect(err).toBeInstanceOf(ViewerProviderError);
    expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect(e.fake.documents.has(lateExternalId), "late upload must be deleted at the provider").toBe(false);
    expect(e.fake.documents.size, "stored documents never exceed maxDocuments").toBeLessThanOrEqual(1);
    expect(await documentsOverCap(t.db, e.provider, 1, 0)).toBeLessThanOrEqual(0);

    const lateRows = await t.handle.sql<
      { state: string; external_id: string | null; delete_reason: string | null }[]
    >`
      SELECT state, external_id, delete_reason FROM viewer_documents
      WHERE item_id = ${lateItem.item.id} ORDER BY created_at, id`;
    expect(
      lateRows.some((r) => r.state === "ready"),
      "late row must never be left live ready",
    ).toBe(false);
    expect(lateRows).toContainEqual({
      state: "deleted",
      external_id: lateExternalId,
      delete_reason: "orphaned_upload",
    });
    const [unk] = await t.handle.sql<{ gone: boolean }[]>`
      SELECT gone_at IS NOT NULL AS gone FROM viewer_unknown_documents
      WHERE provider = ${e.provider} AND external_id = ${lateExternalId}`;
    expect(unk?.gone, "knownNow marks the recorded orphan gone in viewer_unknown_documents").toBe(true);
    expect(
      e.sessions.filter((s) => s.externalId === lateExternalId),
      "no session issued for the rejected late upload",
    ).toEqual([]);
  });

  it("late-finishing uploadInto after lease expiry yields to a live rekeyWorkingCopies, deletes its orphan, and preserves re-key markup under fakeMaxDocuments", async () => {
    const e = await env({
      maxDocuments: 2,
      maxWorkingCopies: 2,
      protectOpenedWithinMs: SESSION_TTL_MS,
      fakeMaxDocuments: 2,
    });
    const w = await makeOrg(t.db, ["alice"]);
    const wc = await e.publishPdf(w.alice, "r10-late-upload-rekey-wc");
    const lateItem = await e.publishPdf(w.alice, "r10-late-upload-rekey-view");

    const openedWc = await e.edit(w.alice, wc.item.id);
    const wcDoc = e.sessions.at(-1)?.externalId as string;
    e.fake.annotate(wcDoc, { name: "unsaved-late-upload-rekey" });

    // Pause lateItem right before store.upload returns and expire its lease.
    const lateUploaded = deferred<string>();
    const releaseLate = deferred();
    let captured = false;
    const lateStore: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        if (!captured) {
          captured = true;
          await t.handle.sql`
            UPDATE viewer_documents SET lease_until = now() - interval '1 second'
            WHERE item_id = ${lateItem.item.id} AND state = 'uploading'`;
          lateUploaded.resolve(id);
          await releaseLate.promise;
        }
        return id;
      },
    };

    const lateOp = e.view(w.alice, lateItem.item.id, { store: lateStore }).catch((err) => err);
    const lateExternalId = await lateUploaded.promise;

    // Claim re-key on wc while lateItem's lease is expired; pause before re-key uploads.
    await t.handle.sql`
      UPDATE pdf_working_copies SET rekey_requested_at = now() WHERE id = ${openedWc.workingCopy.id}`;
    const rekeyClaimed = deferred();
    const releaseRekey = deferred();
    const rekeyStore: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id, o) => {
        rekeyClaimed.resolve();
        await releaseRekey.promise;
        return e.store.instantJson(id, o);
      },
    };
    const moving = e.rekey([openedWc.workingCopy.id], { store: rekeyStore });
    await rekeyClaimed.promise;

    // Release lateItem: must see live re-key holding the slot, orphan & purge its upload, and throw quota.
    releaseLate.resolve();
    const err = await lateOp;
    expect(err).toBeInstanceOf(ViewerProviderError);
    expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((err as Error).message).toContain("held for a PDF working copy being moved");
    expect(e.fake.documents.has(lateExternalId)).toBe(false);
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBeLessThanOrEqual(0);

    const lateRows = await t.handle.sql<
      { state: string; external_id: string | null; delete_reason: string | null }[]
    >`
      SELECT state, external_id, delete_reason FROM viewer_documents
      WHERE item_id = ${lateItem.item.id} ORDER BY created_at, id`;
    expect(lateRows.some((r) => r.state === "ready")).toBe(false);
    expect(lateRows).toContainEqual({
      state: "deleted",
      external_id: lateExternalId,
      delete_reason: "orphaned_upload",
    });

    // Release re-key: succeeds even with fakeMaxDocuments: 2 because lateItem purged its orphan.
    releaseRekey.resolve();
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.documents.size).toBeLessThanOrEqual(2);
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBeLessThanOrEqual(0);
    const [liveWc] = await t.handle.sql<{ external_id: string }[]>`
      SELECT external_id FROM pdf_working_copies
      WHERE item_id = ${wc.item.id} AND end_requested_at IS NULL AND state = 'ready'`;
    expect(e.fake.doc(liveWc?.external_id as string).annotations.map((a) => a.name)).toEqual([
      "unsaved-late-upload-rekey",
    ]);
  });

  it("concurrent late uploadInto and rival uploadInto serialized on lockCap never exceed maxDocuments", async () => {
    const e = await env({ maxDocuments: 2, protectOpenedWithinMs: SESSION_TTL_MS });
    const w = await makeOrg(t.db, ["alice"]);
    const base = await e.publishPdf(w.alice, "r10-u2u-base");
    const lateItem = await e.publishPdf(w.alice, "r10-u2u-late");
    const rivalItem = await e.publishPdf(w.alice, "r10-u2u-rival");

    // Occupy 1 of 2 slots with a protected cached document.
    await e.view(w.alice, base.item.id);

    // Let lateItem finish store.upload, expire its lease, and pause before its post-upload lockCap tx.
    const lateUploaded = deferred();
    const releaseLate = deferred();
    let lateUploads = 0;
    const lateStore: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        if (++lateUploads === 1) {
          await t.handle.sql`
            UPDATE viewer_documents SET lease_until = now() - interval '1 second'
            WHERE item_id = ${lateItem.item.id} AND state = 'uploading'`;
          lateUploaded.resolve();
          await releaseLate.promise;
        }
        return id;
      },
    };
    const lateOp = e.view(w.alice, lateItem.item.id, { store: lateStore }).catch((err) => err);
    await lateUploaded.promise;

    // Let rivalItem pass makeRoom (lateItem's lease is expired) and pause in blobs.get before pre-send lockCap.
    const rivalInBlob = deferred();
    const releaseRivalBlob = deferred();
    const rivalDeps: CoreDeps = {
      ...e.deps,
      blobs: {
        ...e.deps.blobs,
        get: async (ref) => {
          rivalInBlob.resolve();
          await releaseRivalBlob.promise;
          return e.deps.blobs.get(ref);
        },
      },
    };
    const rivalOp = e.view(w.alice, rivalItem.item.id, { deps: rivalDeps }).catch((err) => err);
    await rivalInBlob.promise;

    // Hold lockCap externally so lateItem's post-upload recording and rivalItem's pre-send admission
    // queue directly behind lockCap and serialize back-to-back.
    const capHeld = deferred();
    const releaseCap = deferred();
    const holder = t.db.transaction(async (tx) => {
      await lockCap(tx, e.provider);
      capHeld.resolve();
      await releaseCap.promise;
    });
    await capHeld.promise;
    releaseRivalBlob.resolve();
    releaseLate.resolve();

    try {
      await expect
        .poll(
          async () => {
            const [r] = await t.handle.sql<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
            return r?.n ?? 0;
          },
          { timeout: 3_000, interval: 10 },
        )
        .toBeGreaterThanOrEqual(2);
    } finally {
      releaseCap.resolve();
      await holder;
    }

    const [lateRes, rivalRes] = await Promise.all([lateOp, rivalOp]);
    const lateWon = !(lateRes instanceof Error);
    const rivalWon = !(rivalRes instanceof Error);
    expect(Number(lateWon) + Number(rivalWon), "exactly one competitor wins the remaining slot").toBe(1);
    const loser = lateWon ? rivalRes : lateRes;
    expect(loser).toBeInstanceOf(ViewerProviderError);
    expect(loser).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect(e.fake.documents.size, "provider documents never exceed maxDocuments").toBeLessThanOrEqual(2);
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBeLessThanOrEqual(0);
  });

  it("keepUploadLease renews a healthy slow store.upload past leaseMs so it stays counted and records cleanly", async () => {
    const e = await env({ maxDocuments: 1, protectOpenedWithinMs: SESSION_TTL_MS });
    const w = await makeOrg(t.db, ["alice"]);
    const slowItem = await e.publishPdf(w.alice, "r10-keep-upload-lease");

    // Keep the real renewal timer and wait past the original expiry. Allow
    // for a loaded runner to schedule the first renewal and its transaction.
    const leaseMs = 3_000;
    let leaseAlivePastInitialWindow = false;
    let leaseExtended = false;
    let concurrentMakeRoomRefused = false;
    const slowStore: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        const [initial] = await t.handle.sql<{ until: Date; lease_id: string }[]>`
          SELECT lease_until AS until, lease_id FROM viewer_documents
          WHERE item_id = ${slowItem.item.id} AND state = 'uploading'`;
        const initialUntil = initial?.until as Date;
        // Wait deterministically past the initial lease_until so keepUploadLease must renew it.
        await expect
          .poll(
            async () => {
              const [r] = await t.handle.sql<{ past: boolean }[]>`
                SELECT clock_timestamp() > (${initialUntil})::timestamptz + interval '80 milliseconds' AS past`;
              return r?.past === true;
            },
            { timeout: 8_000, interval: 100 },
          )
          .toBe(true);
        const [row] = await t.handle.sql<{ alive: boolean; extended: boolean }[]>`
          SELECT lease_until > clock_timestamp() AS alive,
                 lease_until > (${initialUntil})::timestamptz AS extended
          FROM viewer_documents
          WHERE item_id = ${slowItem.item.id} AND state = 'uploading' AND lease_id = ${initial?.lease_id ?? null}`;
        leaseAlivePastInitialWindow = row?.alive === true;
        leaseExtended = row?.extended === true;
        // Because the lease was renewed, makeRoom still counts this in-flight upload against maxDocuments=1.
        const capErr = await makeRoom(e.deps, {
          store: e.store,
          maxDocuments: 1,
          protectOpenedWithinMs: SESSION_TTL_MS,
          uncounted: 1,
          log: silent,
        }).catch((err) => err);
        concurrentMakeRoomRefused =
          capErr instanceof ViewerProviderError &&
          capErr.kind === "quota" &&
          capErr.operation === "upload" &&
          capErr.status === null;
        return e.store.upload(b, m);
      },
    };

    const opened = await e.view(w.alice, slowItem.item.id, { store: slowStore, leaseMs });
    expect(leaseAlivePastInitialWindow, "keepUploadLease must keep lease_until alive past leaseMs").toBe(
      true,
    );
    expect(leaseExtended, "keepUploadLease must advance lease_until beyond the initial lease").toBe(true);
    expect(
      concurrentMakeRoomRefused,
      "renewed upload must keep its slot counted in makeRoom against concurrent admissions",
    ).toBe(true);
    expect(opened.uploaded).toBe(true);
    expect(e.fake.documents.size).toBe(1);
    const [row] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${opened.viewerDocumentId}`;
    expect(row).toEqual({ state: "ready", delete_reason: null });
  });
});

describe("R23: makeRoom never returns silently on zero/partial eviction or failed purge", () => {
  it("makeRoom rejects directly (and openViewerDocument never calls blobs.get) when concurrent touch protects the sole evictable row (evicted.length === 0)", async () => {
    const e = await env({ maxDocuments: 1, protectOpenedWithinMs: SESSION_TTL_MS });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await e.publishPdf(w.alice, "r23-zero-touch-a");
    const b = await e.publishPdf(w.alice, "r23-zero-touch-b");

    const openedA = await e.view(w.alice, a.item.id);
    const makeInterceptedDb = () => {
      let touched = false;
      const db = interceptQueries(e.deps.db, async (text, run) => {
        if (!touched && text.includes("SET delete_requested_at = now(), delete_reason = 'evicted'")) {
          touched = true;
          // Concurrent open protects `a` right before the eviction UPDATE executes.
          await t.handle.sql`
            UPDATE viewer_documents SET last_opened_at = now() WHERE id = ${openedA.viewerDocumentId}`;
        }
        return run();
      });
      return { db, wasTouched: () => touched };
    };

    // 1. Direct makeRoom call: must reject on its own post-eviction check.
    await t.handle.sql`
      UPDATE viewer_documents SET last_opened_at = now() - interval '3 hours'
      WHERE id = ${openedA.viewerDocumentId}`;
    const direct = makeInterceptedDb();
    const directErr = await makeRoom(
      { ...e.deps, db: direct.db },
      { store: e.store, maxDocuments: 1, protectOpenedWithinMs: SESSION_TTL_MS, uncounted: 1, log: silent },
    ).catch((x) => x);
    expect(direct.wasTouched()).toBe(true);
    expect(directErr).toBeInstanceOf(ViewerProviderError);
    expect(directErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((directErr as Error).message).toContain("could not make room under the document cap");

    // 2. Through openViewerDocument: must reject inside makeRoom BEFORE blobs.get or store.upload.
    await t.handle.sql`
      UPDATE viewer_documents SET last_opened_at = now() - interval '3 hours'
      WHERE id = ${openedA.viewerDocumentId}`;
    const viaOpen = makeInterceptedDb();
    let blobGets = 0;
    let bUploads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytesData, m) => {
        bUploads++;
        return e.store.upload(bytesData, m);
      },
    };
    const err = await e
      .view(w.alice, b.item.id, {
        deps: {
          ...e.deps,
          db: viaOpen.db,
          blobs: {
            ...e.deps.blobs,
            get: async (ref) => {
              blobGets++;
              return e.deps.blobs.get(ref);
            },
          },
        },
        store,
      })
      .catch((x) => x);
    expect(viaOpen.wasTouched()).toBe(true);
    expect(err).toBeInstanceOf(ViewerProviderError);
    expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect(blobGets, "makeRoom must reject before uploadInto reads blobs.get").toBe(0);
    expect(bUploads, "nothing uploaded when evicted.length === 0").toBe(0);
    const [aRow] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${openedA.viewerDocumentId}`;
    expect(aRow).toEqual({ state: "ready", delete_reason: null });
    expect(e.fake.documents.size).toBe(1);
  });

  it("makeRoom rejects directly (and openViewerDocument never calls blobs.get) when FOR UPDATE SKIP LOCKED skips the sole evictable row (evicted.length === 0)", async () => {
    const e = await env({ maxDocuments: 1, protectOpenedWithinMs: 0 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await e.publishPdf(w.alice, "r23-skiplocked-a");
    const b = await e.publishPdf(w.alice, "r23-skiplocked-b");

    const openedA = await e.view(w.alice, a.item.id);

    // Hold a row-level FOR UPDATE lock on `a` so makeRoom's SELECT count(*) sees evictable = 1,
    // while its UPDATE ... FOR UPDATE SKIP LOCKED skips `a` and evicts 0 rows.
    const rowLocked = deferred();
    const releaseRowLock = deferred();
    const lockHolder = t.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM viewer_documents WHERE id = ${openedA.viewerDocumentId} FOR UPDATE`);
      rowLocked.resolve();
      await releaseRowLock.promise;
    });
    await rowLocked.promise;

    try {
      // 1. Direct makeRoom call.
      const directErr = await makeRoom(e.deps, {
        store: e.store,
        maxDocuments: 1,
        protectOpenedWithinMs: 0,
        uncounted: 1,
        log: silent,
      }).catch((x) => x);
      expect(directErr).toBeInstanceOf(ViewerProviderError);
      expect(directErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
      expect((directErr as Error).message).toContain("could not make room under the document cap");

      // 2. Through openViewerDocument: rejects before blobs.get is called.
      let blobGets = 0;
      let bUploads = 0;
      const store: WorkingCopyStore = {
        ...e.store,
        upload: async (bytesData, m) => {
          bUploads++;
          return e.store.upload(bytesData, m);
        },
      };
      const openErr = await e
        .view(w.alice, b.item.id, {
          deps: {
            ...e.deps,
            blobs: {
              ...e.deps.blobs,
              get: async (ref) => {
                blobGets++;
                return e.deps.blobs.get(ref);
              },
            },
          },
          store,
        })
        .catch((x) => x);
      expect(openErr).toBeInstanceOf(ViewerProviderError);
      expect(openErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
      expect(blobGets, "makeRoom must reject before uploadInto reads blobs.get").toBe(0);
      expect(bUploads, "nothing uploaded under SKIP LOCKED contention").toBe(0);
    } finally {
      releaseRowLock.resolve();
      await lockHolder;
    }

    const [aRow] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${openedA.viewerDocumentId}`;
    expect(aRow).toEqual({ state: "ready", delete_reason: null });
    expect(e.fake.documents.size).toBe(1);
  });

  it("makeRoom rejects directly (and openViewerDocument never calls blobs.get) on partial eviction (evicted.length < excess)", async () => {
    const setupPartial = async (prefix: string) => {
      const e = await env({ maxDocuments: 2, protectOpenedWithinMs: SESSION_TTL_MS });
      const w = await makeOrg(t.db, ["alice"]);
      const a = await e.publishPdf(w.alice, `${prefix}-a`);
      const b = await e.publishPdf(w.alice, `${prefix}-b`);
      const c = await e.publishPdf(w.alice, `${prefix}-c`);

      const openedA = await e.view(w.alice, a.item.id);
      const openedB = await e.view(w.alice, b.item.id);
      // Age both copies so evictable = 2, with `a` older than `b`.
      await t.handle.sql`
        UPDATE viewer_documents SET last_opened_at = now() - interval '4 hours'
        WHERE id = ${openedA.viewerDocumentId}`;
      await t.handle.sql`
        UPDATE viewer_documents SET last_opened_at = now() - interval '3 hours'
        WHERE id = ${openedB.viewerDocumentId}`;
      // Add 1 unknown document so adding 1 more copy needs excess = 2 (a + b + unknown + 1 = 4 > 2).
      const stray = e.fake.addExternalDocument();
      await t.handle.sql`
        INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
        VALUES (${e.provider}, ${stray}, now())`;

      let protectedB = false;
      const db = interceptQueries(e.deps.db, async (text, run) => {
        if (!protectedB && text.includes("SET delete_requested_at = now(), delete_reason = 'evicted'")) {
          protectedB = true;
          // Concurrent open protects `b` right before eviction UPDATE: only `a` is evicted (1 < 2).
          await t.handle.sql`
            UPDATE viewer_documents SET last_opened_at = now() WHERE id = ${openedB.viewerDocumentId}`;
        }
        return run();
      });
      return { e, w, c, openedA, openedB, db, wasProtectedB: () => protectedB };
    };

    // 1. Direct makeRoom call.
    const d = await setupPartial("r23-partial-direct");
    const directErr = await makeRoom(
      { ...d.e.deps, db: d.db },
      { store: d.e.store, maxDocuments: 2, protectOpenedWithinMs: SESSION_TTL_MS, uncounted: 1, log: silent },
    ).catch((x) => x);
    expect(d.wasProtectedB()).toBe(true);
    expect(directErr).toBeInstanceOf(ViewerProviderError);
    expect(directErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((directErr as Error).message).toContain("could not make room under the document cap");
    const [dA] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${d.openedA.viewerDocumentId}`;
    const [dB] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${d.openedB.viewerDocumentId}`;
    expect(dA).toEqual({ state: "deleted", delete_reason: "evicted" });
    expect(dB).toEqual({ state: "ready", delete_reason: null });

    // 2. Through openViewerDocument: rejects inside makeRoom BEFORE blobs.get or store.upload.
    const o = await setupPartial("r23-partial-open");
    let blobGets = 0;
    let cUploads = 0;
    const store: WorkingCopyStore = {
      ...o.e.store,
      upload: async (bytesData, m) => {
        cUploads++;
        return o.e.store.upload(bytesData, m);
      },
    };
    const openErr = await o.e
      .view(o.w.alice, o.c.item.id, {
        deps: {
          ...o.e.deps,
          db: o.db,
          blobs: {
            ...o.e.deps.blobs,
            get: async (ref) => {
              blobGets++;
              return o.e.deps.blobs.get(ref);
            },
          },
        },
        store,
      })
      .catch((x) => x);
    expect(o.wasProtectedB()).toBe(true);
    expect(openErr).toBeInstanceOf(ViewerProviderError);
    expect(openErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect(blobGets, "makeRoom must reject before uploadInto reads blobs.get").toBe(0);
    expect(cUploads, "nothing uploaded when only 1 of 2 needed copies was evicted").toBe(0);
    const [oA] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${o.openedA.viewerDocumentId}`;
    const [oB] = await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE id = ${o.openedB.viewerDocumentId}`;
    expect(oA).toEqual({ state: "deleted", delete_reason: "evicted" });
    expect(oB).toEqual({ state: "ready", delete_reason: null });
  });

  it("makeRoom rejects directly (and openViewerDocument never calls blobs.get) when purgeViewerDocuments fails to delete the evicted copy", async () => {
    // 1. Direct makeRoom call.
    const e1 = await env({ maxDocuments: 1, protectOpenedWithinMs: 0 });
    const w1 = await makeOrg(t.db, ["alice"]);
    const a1 = await e1.publishPdf(w1.alice, "r23-purgefail-direct-a");
    const openedA1 = await e1.view(w1.alice, a1.item.id);
    e1.fake.failNext("delete", { status: 503 });

    const directErr = await makeRoom(e1.deps, {
      store: e1.store,
      maxDocuments: 1,
      protectOpenedWithinMs: 0,
      uncounted: 1,
      log: silent,
    }).catch((x) => x);
    expect(directErr).toBeInstanceOf(ViewerProviderError);
    expect(directErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((directErr as Error).message).toContain("could not make room under the document cap");
    expect(e1.fake.documents.size).toBe(1);
    const [a1Row] = await t.handle.sql<
      { state: string; delete_reason: string | null; delete_attempts: number }[]
    >`
      SELECT state, delete_reason, delete_attempts FROM viewer_documents WHERE id = ${openedA1.viewerDocumentId}`;
    expect(a1Row).toEqual({ state: "ready", delete_reason: "evicted", delete_attempts: 1 });

    // 2. Through openViewerDocument: rejects inside makeRoom BEFORE blobs.get or store.upload.
    const e2 = await env({ maxDocuments: 1, protectOpenedWithinMs: 0 });
    const w2 = await makeOrg(t.db, ["alice"]);
    const a2 = await e2.publishPdf(w2.alice, "r23-purgefail-open-a");
    const b2 = await e2.publishPdf(w2.alice, "r23-purgefail-open-b");
    await e2.view(w2.alice, a2.item.id);
    e2.fake.failNext("delete", { status: 503 });

    let blobGets = 0;
    let bUploads = 0;
    const store: WorkingCopyStore = {
      ...e2.store,
      upload: async (bytesData, m) => {
        bUploads++;
        return e2.store.upload(bytesData, m);
      },
    };
    const openErr = await e2
      .view(w2.alice, b2.item.id, {
        deps: {
          ...e2.deps,
          blobs: {
            ...e2.deps.blobs,
            get: async (ref) => {
              blobGets++;
              return e2.deps.blobs.get(ref);
            },
          },
        },
        store,
      })
      .catch((x) => x);
    expect(openErr).toBeInstanceOf(ViewerProviderError);
    expect(openErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect(blobGets, "makeRoom must reject before uploadInto reads blobs.get").toBe(0);
    expect(bUploads, "nothing uploaded when evicted copy could not be deleted at provider").toBe(0);
    expect(e2.fake.documents.size).toBe(1);
  });
});

describe("R34 & R48: live re-key lease counted even when end_requested_at IS NOT NULL", () => {
  it("deleteItem while a re-key holds a live lease keeps counting the replacement in documentsOverCap, makeRoom, and documentsStillToGo without double-counting rekey_upload_external_id", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 2, protectOpenedWithinMs: 0 });
    const w = await makeOrg(t.db, ["alice"]);
    const wc = await e.publishPdf(w.alice, "r34-r48-wc");
    const opened = await e.edit(w.alice, wc.item.id);

    // Live re-key lease on a live item: counted in documentsOverCap (2 total), NOT in documentsStillToGo (0).
    await t.handle.sql`
      UPDATE pdf_working_copies
      SET lease_id = ${randomUUID()}, lease_until = now() + interval '3 minutes', lease_purpose = 'rekey'
      WHERE id = ${opened.workingCopy.id}`;
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBe(0);
    expect(await documentsStillToGo(t.db, e.provider)).toBe(0);

    // Delete the item while the re-key lease is live (sets end_requested_at = now(), end_reason = 'item_deleted').
    await deleteItem(e.deps, w.alice, wc.item.id);

    // Before rekey_upload_external_id is recorded: original + live re-key = 2 documents counted,
    // both in documentsOverCap and documentsStillToGo, and makeRoom still sees liveRekey = 1.
    const st1 = await admissionState(t.db, e.provider, 2, 0);
    expect(st1).toEqual({ total: 2, over: 0, unknown: 0, liveRekey: 1 });
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBe(0);
    expect(await documentsStillToGo(t.db, e.provider)).toBe(2);
    const heldErr = await makeRoom(e.deps, {
      store: e.store,
      maxDocuments: 2,
      protectOpenedWithinMs: 0,
      uncounted: 1,
      log: silent,
    }).catch((err) => err);
    expect(heldErr).toBeInstanceOf(ViewerProviderError);
    expect(heldErr).toMatchObject({ kind: "quota", operation: "upload", status: null });
    expect((heldErr as Error).message).toContain("held for a PDF working copy being moved");

    // Once rekey_upload_external_id is also populated while the re-key lease is still live,
    // neither documentsOverCap nor documentsStillToGo double-counts it (still 2, not 3).
    const repl = e.fake.addExternalDocument();
    await t.handle.sql`
      UPDATE pdf_working_copies SET rekey_upload_external_id = ${repl}
      WHERE id = ${opened.workingCopy.id}`;
    expect(await admissionState(t.db, e.provider, 2, 0)).toEqual({
      total: 2,
      over: 0,
      unknown: 0,
      liveRekey: 1,
    });
    expect(await documentsOverCap(t.db, e.provider, 2, 0)).toBe(0);
    expect(await documentsStillToGo(t.db, e.provider)).toBe(2);

    // Also verify the tombstoned-item path (items.deleted_at IS NOT NULL, end_requested_at IS NULL)
    // with a live re-key lease counts both original and replacement without double-counting.
    const wc2 = await e.publishPdf(w.alice, "r48-tombstoned-wc");
    const opened2 = await e.edit(w.alice, wc2.item.id, { maxDocuments: 4 });
    const repl2 = e.fake.addExternalDocument();
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${wc2.item.id}`;
    await t.handle.sql`
      UPDATE pdf_working_copies
      SET lease_id = ${randomUUID()}, lease_until = now() + interval '3 minutes',
          lease_purpose = 'rekey', rekey_upload_external_id = ${repl2}
      WHERE id = ${opened2.workingCopy.id}`;
    expect(await documentsStillToGo(t.db, e.provider)).toBe(4);
  });
});

describe("R35: single-statement atomic cap counters never double-count", () => {
  it("documentsOverCap runs in a single SQL statement and never double-counts across concurrent unknown <-> known/re-key transitions", async () => {
    const e = await env({ maxDocuments: 10 });
    const w = await makeOrg(t.db, ["alice"]);
    const wc = await e.publishPdf(w.alice, "r35-wc");
    const opened = await e.edit(w.alice, wc.item.id);
    const ext = e.fake.addExternalDocument();

    // Insert as unknown initially (not yet recorded on working copy).
    await t.handle.sql`
      INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
      VALUES (${e.provider}, ${ext}, now())`;

    // Verify documentsOverCap executes exactly ONE SQL statement.
    let queries = 0;
    const countingDb = interceptQueries(t.db, (text, run) => {
      if (text.includes("FROM viewer_unknown_documents u")) queries++;
      return run();
    });
    expect(await documentsOverCap(countingDb, e.provider, 2, 0)).toBe(0);
    expect(queries, "documentsOverCap computes known + unknown in a single SQL statement").toBe(1);

    // Concurrent transitions: connection A repeatedly toggles `ext` between unknown-only and
    // recorded on `rekey_upload_external_id` (leaving viewer_unknown_documents.gone_at = NULL)
    // while connection B reads admissionState concurrently. Every single snapshot must see
    // total === 2 (wc.external_id + ext), NEVER 3 (double-counted) and NEVER 1.
    let done = false;
    const writer = (async () => {
      for (let i = 0; i < 40; i++) {
        await t.handle.sql`
          UPDATE pdf_working_copies SET rekey_upload_external_id = ${ext}
          WHERE id = ${opened.workingCopy.id}`;
        await t.handle.sql`
          UPDATE pdf_working_copies SET rekey_upload_external_id = NULL
          WHERE id = ${opened.workingCopy.id}`;
      }
      done = true;
    })();
    const totals: number[] = [];
    const reader = (async () => {
      while (!done) {
        const s = await admissionState(t.db, e.provider, 10, 0);
        totals.push(s.total);
      }
    })();
    await Promise.all([writer, reader]);
    expect(totals.length).toBeGreaterThan(0);
    expect(
      totals.every((n) => n === 2),
      `every atomic snapshot must equal 2, saw: ${[...new Set(totals)].join(",")}`,
    ).toBe(true);
  });
});

describe("R36: statement_timestamp() does not count leases that expired while waiting on a lock", () => {
  it("a transaction waiting on lockCap does not count expired upload/create/rekey/delete leases in documentsOverCap, deletesInFlight, or documentsStillToGo", async () => {
    const e = await env({ maxDocuments: 10, maxWorkingCopies: 5 });
    const w = await makeOrg(t.db, ["alice"]);
    const iUpload = await e.publishPdf(w.alice, "r36-uploading");
    const iCreate = await e.publishPdf(w.alice, "r36-creating");
    const iRekey = await e.publishPdf(w.alice, "r36-rekey");
    const iDelView = await e.publishPdf(w.alice, "r36-del-view");
    const iDelEnded = await e.publishPdf(w.alice, "r36-del-ended");

    // 1. uploading viewer_documents row with short lease (250ms)
    await t.handle.sql`
      INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, state, lease_id, lease_until)
      VALUES (${newId("viewerDocument")}, ${iUpload.item.orgId}, ${iUpload.item.id}, ${iUpload.version.id},
              ${e.provider}, 'uploading', ${randomUUID()}, clock_timestamp() + interval '250 milliseconds')`;

    // 2. creating pdf_working_copies row with short lease (250ms)
    await t.handle.sql`
      INSERT INTO pdf_working_copies (id, org_id, item_id, provider, state, base_version_id,
                                      lease_id, lease_until, lease_purpose)
      VALUES (${newId("workingCopy")}, ${iCreate.item.orgId}, ${iCreate.item.id}, ${e.provider},
              'creating', ${iCreate.version.id}, ${randomUUID()}, clock_timestamp() + interval '250 milliseconds', 'create')`;

    // 3. ready pdf_working_copies row asked to end with live rekey lease (250ms)
    const docRekey = e.fake.addExternalDocument();
    await t.handle.sql`
      INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                      ready_at, end_requested_at, end_reason, lease_id, lease_until, lease_purpose)
      VALUES (${newId("workingCopy")}, ${iRekey.item.orgId}, ${iRekey.item.id}, ${e.provider},
              ${docRekey}, 'ready', ${iRekey.version.id}, now(), now(), 'item_deleted',
              ${randomUUID()}, clock_timestamp() + interval '250 milliseconds', 'rekey')`;

    // 4. ready delete-requested viewer_documents row with delete lease (250ms)
    const docDelView = e.fake.addExternalDocument();
    await t.handle.sql`
      INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, external_id, state,
                                    uploaded_at, delete_requested_at, delete_reason, lease_id, lease_until)
      VALUES (${newId("viewerDocument")}, ${iDelView.item.orgId}, ${iDelView.item.id}, ${iDelView.version.id},
              ${e.provider}, ${docDelView}, 'ready', now(), now(), 'item_deleted',
              ${randomUUID()}, clock_timestamp() + interval '250 milliseconds')`;

    // 5. ended pdf_working_copies row with remaining rekey_upload_external_id under delete lease (250ms)
    const docRepl = e.fake.addExternalDocument();
    const endedRowId = newId("workingCopy");
    await t.handle.sql`
      INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                      ready_at, end_requested_at, ended_at, end_reason,
                                      rekey_upload_external_id, lease_id, lease_until, lease_purpose)
      VALUES (${endedRowId}, ${iDelEnded.item.orgId}, ${iDelEnded.item.id}, ${e.provider},
              ${e.fake.addExternalDocument()}, 'ended', ${iDelEnded.version.id}, now(), now(), now(), 'access_revoked',
              ${docRepl}, ${randomUUID()}, clock_timestamp() + interval '250 milliseconds', 'delete')`;

    // Also verify ended row's active 'delete' lease IS counted by deletesInFlight while live.
    expect(await deletesInFlight(t.db, e.provider)).toBe(2);

    // Record the latest lease_until across all 5 rows so we wait deterministically past expiry.
    const [maxLease] = await t.handle.sql<{ until: Date }[]>`
      SELECT GREATEST(
        (SELECT max(lease_until) FROM viewer_documents WHERE provider = ${e.provider}),
        (SELECT max(lease_until) FROM pdf_working_copies WHERE provider = ${e.provider})
      ) AS until`;

    // Connection 1 acquires lockCap first.
    const capHeld = deferred();
    const releaseCap = deferred();
    const holder = t.db.transaction(async (tx) => {
      await lockCap(tx, e.provider);
      capHeld.resolve();
      await releaseCap.promise;
    });
    await capHeld.promise;

    // Connection 2 starts its transaction BEFORE the 250ms leases expire (so tx2's now() < lease_until!)
    // and blocks on lockCap.
    const waiter = t.db.transaction(async (tx) => {
      // Force transaction snapshot/start before waiting on lockCap.
      await tx.execute(sql`SELECT now()`);
      await lockCap(tx, e.provider);
      const state = await admissionState(tx, e.provider, 10, 0);
      const inFlight = await deletesInFlight(tx, e.provider);
      const stillToGo = await documentsStillToGo(tx, e.provider);
      return { state, inFlight, stillToGo };
    });

    // Wait until waiter is queued on the advisory lock AND the DB clock has passed all 5 leases.
    try {
      await expect
        .poll(
          async () => {
            const [r] = await t.handle.sql<{ blocked: number; past: boolean }[]>`
              SELECT
                (SELECT count(*)::int FROM pg_locks
                 WHERE locktype = 'advisory' AND NOT granted
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS blocked,
                (clock_timestamp() > (${maxLease?.until as Date})::timestamptz + interval '30 milliseconds') AS past`;
            return (r?.blocked ?? 0) >= 1 && r?.past === true;
          },
          { timeout: 3_000, interval: 15 },
        )
        .toBe(true);
    } finally {
      releaseCap.resolve();
      await holder;
    }
    const measured = await waiter;

    // With statement_timestamp():
    // - admissionState counts ONLY docRekey (ready) + docDelView (ready) + docRepl (recorded_rekey) = 3,
    //   and liveRekey = 0 (NOT 6 / liveRekey 1 as stale now() would produce!).
    expect(measured.state).toEqual({ total: 3, over: -7, unknown: 0, liveRekey: 0 });
    // - deletesInFlight counts 0 (both delete leases expired during the wait).
    expect(measured.inFlight).toBe(0);
    // - documentsStillToGo counts docRekey + docDelView + docRepl = 3 (expired rekey lease excluded).
    expect(measured.stillToGo).toBe(3);
  });

  it("makeRoom waiting on lockCap while an uploading lease expires sees the slot free via statement_timestamp()", async () => {
    const e = await env({ maxDocuments: 1, protectOpenedWithinMs: 0 });
    const w = await makeOrg(t.db, ["alice"]);
    const dead = await e.publishPdf(w.alice, "r36-makeroom-dead");
    const next = await e.publishPdf(w.alice, "r36-makeroom-next");

    // An uploading row whose lease expires in 250ms.
    await t.handle.sql`
      INSERT INTO viewer_documents (id, org_id, item_id, version_id, provider, state, lease_id, lease_until)
      VALUES (${newId("viewerDocument")}, ${dead.item.orgId}, ${dead.item.id}, ${dead.version.id},
              ${e.provider}, 'uploading', ${randomUUID()}, clock_timestamp() + interval '250 milliseconds')`;
    const [leaseRow] = await t.handle.sql<{ until: Date }[]>`
      SELECT lease_until AS until FROM viewer_documents WHERE item_id = ${dead.item.id}`;

    // Hold lockCap while makeRoom starts (before the uploading lease expires), then release after expiry.
    const capHeld = deferred();
    const releaseCap = deferred();
    const holder = t.db.transaction(async (tx) => {
      await lockCap(tx, e.provider);
      capHeld.resolve();
      await releaseCap.promise;
    });
    await capHeld.promise;

    const roomCheck = makeRoom(e.deps, {
      store: e.store,
      maxDocuments: 1,
      protectOpenedWithinMs: 0,
      uncounted: 1,
      log: silent,
    });

    try {
      await expect
        .poll(
          async () => {
            const [r] = await t.handle.sql<{ blocked: number; past: boolean }[]>`
              SELECT
                (SELECT count(*)::int FROM pg_locks
                 WHERE locktype = 'advisory' AND NOT granted
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS blocked,
                (clock_timestamp() > (${leaseRow?.until as Date})::timestamptz + interval '30 milliseconds') AS past`;
            return (r?.blocked ?? 0) >= 1 && r?.past === true;
          },
          { timeout: 3_000, interval: 15 },
        )
        .toBe(true);
    } finally {
      releaseCap.resolve();
      await holder;
    }
    // Must succeed without throwing quota: the expired uploading lease is not counted after the wait.
    await expect(roomCheck).resolves.toBeUndefined();
    const opened = await e.view(w.alice, next.item.id);
    expect(opened.uploaded).toBe(true);
  });
});

describe.each(VIAS)("unified document admission via %s (PgBouncer transaction mode)", (via: Via) => {
  it("enforces R10 pre-send admission under lockCap and makeRoom eviction cleanly through transaction-mode pooling", async () => {
    const dbHandle = await createTestDatabase({ via });
    try {
      const e = await env({
        db: dbHandle.db,
        maxDocuments: 2,
        maxWorkingCopies: 2,
        protectOpenedWithinMs: 0,
        fakeMaxDocuments: 2,
      });
      const w = await makeOrg(dbHandle.db, ["alice"]);
      const wc = await e.publishPdf(w.alice, `via-${via}-wc`);
      const v1 = await e.publishPdf(w.alice, `via-${via}-v1`);
      const v2 = await e.publishPdf(w.alice, `via-${via}-v2`);

      const openedWc = await e.edit(w.alice, wc.item.id);
      const wcDoc = e.sessions.at(-1)?.externalId as string;
      e.fake.annotate(wcDoc, { name: `unsaved-${via}` });

      // Normal eviction through the pooler: v1 takes slot 2, v2 evicts v1 (not wc).
      await e.view(w.alice, v1.item.id);
      await e.view(w.alice, v2.item.id);
      expect(e.fake.documents.size).toBe(2);

      // Now test R10 through the pooler: pause v1's re-open after makeRoom, claim re-key on wc,
      // and verify v1's pre-send admission under lockCap rejects as quota without uploading.
      const v3 = await e.publishPdf(w.alice, `via-${via}-v3`);
      const inBlobRead = deferred();
      const releaseBlobRead = deferred();
      const gatedDeps: CoreDeps = {
        ...e.deps,
        blobs: {
          ...e.deps.blobs,
          get: async (ref) => {
            inBlobRead.resolve();
            await releaseBlobRead.promise;
            return e.deps.blobs.get(ref);
          },
        },
      };
      let v3Uploads = 0;
      const v3Store: WorkingCopyStore = {
        ...e.store,
        upload: async (b, m) => {
          v3Uploads++;
          return e.store.upload(b, m);
        },
      };
      const viewing = e.view(w.alice, v3.item.id, { deps: gatedDeps, store: v3Store }).catch((err) => err);
      await inBlobRead.promise;

      await dbHandle.sql`
        UPDATE pdf_working_copies SET rekey_requested_at = now() WHERE id = ${openedWc.workingCopy.id}`;
      const rekeyClaimed = deferred();
      const releaseRekey = deferred();
      const rekeyStore: WorkingCopyStore = {
        ...e.store,
        instantJson: async (id, o) => {
          rekeyClaimed.resolve();
          await releaseRekey.promise;
          return e.store.instantJson(id, o);
        },
      };
      const moving = e.rekey([openedWc.workingCopy.id], { store: rekeyStore });
      await rekeyClaimed.promise;

      releaseBlobRead.resolve();
      const err = await viewing;
      expect(err).toBeInstanceOf(ViewerProviderError);
      expect(err).toMatchObject({ kind: "quota", operation: "upload", status: null });
      expect(v3Uploads).toBe(0);

      releaseRekey.resolve();
      expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
      const [liveWc] = await dbHandle.sql<{ external_id: string }[]>`
        SELECT external_id FROM pdf_working_copies
        WHERE item_id = ${wc.item.id} AND end_requested_at IS NULL AND state = 'ready'`;
      expect(e.fake.doc(liveWc?.external_id as string).annotations.map((a) => a.name)).toEqual([
        `unsaved-${via}`,
      ]);
    } finally {
      await dbHandle.drop();
    }
  });
});
